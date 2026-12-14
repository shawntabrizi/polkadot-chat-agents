// The bot account's statement allowance, spent with care.
//
// The statement store gives each account an allowance of `max_count`
// statements and `max_size` data bytes (chain state, key
// `":statement_allowance:" ++ account`). A submission that would go over
// either limit makes the node EVICT the account's lowest-priority statements
// first — silently, whatever they carry (substrate/client/statement-store,
// `Store::plan_insert`). The bot's 1:1 statements use timestamp priorities,
// so the victim is always the OLDEST statement: on a small allowance a reply
// to one peer can push out another peer's reply that peer has not fetched yet.
//
// Measured 2026-12-14: a Polkadot mainnet lite person has 15 statements /
// 51,200 bytes; Paseo Next grants 50 / 102,400 or 50 / 512,000; Products
// Devnet 50 / 512,000. One peer needs two statements (our request + our ACK),
// so on mainnet seven active peers fill the account.
//
// This module mirrors the node's eviction to see, BEFORE a submit, which of
// our statements it would push out. A statement a peer still needs is
// "protected":
//   - request/opener: ours, not yet ACKed (or answered), for `protectMs.request`
//   - ack: our ACK of a peer's request, until the peer ACKs a reply we sent
//     after it (it reads both from the same session topic), at most
//     `protectMs.ack` (the peer is online
//     when we ACK, so it fetches the ACK within seconds; a peer that missed it
//     resends, and a later ACK on the channel replaces it anyway)
//   - heartbeat: always. It holds one slot for good and replaces only itself,
//     so once it is on the node it never evicts anything; it only waits (and,
//     past its wait, takes a slot) when the account fills before the first one.
// Group statements and ACKed requests are free to go.
// When the next submit would evict a protected statement:
//   1. If every protected statement and the new one fit the allowance
//      together, re-submit ("refresh") the protected victims first: a refresh
//      gives a statement a new, highest priority, so the node evicts the free
//      statements behind it instead.
//   2. Otherwise wait for an ACK or for protection to lapse, up to the kind's
//      `waitMs`. Then keep what fits, by value — unACKed replies and openers
//      first (newest first), then ACKs (newest first) — refresh those, and
//      let the node evict the rest (logged).

const ALLOWANCE_PREFIX_HEX = Buffer.from(":statement_allowance:").toString("hex");
export const STATEMENT_PAYLOAD_CEILING = 480 * 1024;

export const allowanceStorageKey = (accountHex) =>
  `0x${ALLOWANCE_PREFIX_HEX}${String(accountHex).replace(/^0x/i, "").toLowerCase()}`;

/** SCALE StatementAllowance { max_count: u32, max_size: u32 }, or null. */
export const decodeAllowance = (hex) => {
  if (typeof hex !== "string") return null;
  const bytes = Buffer.from(hex.replace(/^0x/i, ""), "hex");
  if (bytes.length < 8) return null;
  return { maxCount: bytes.readUInt32LE(0), maxSize: bytes.readUInt32LE(4) };
};

/**
 * The largest statement payload a batch may grow to. A little under half the
 * allowance, so one batch never needs the whole account (on mainnet: 23,040
 * bytes, still five 4,000-byte reply parts).
 */
export const statementCapFor = (allowance, ceiling = STATEMENT_PAYLOAD_CEILING) =>
  allowance ? Math.max(1024, Math.min(ceiling, Math.floor(allowance.maxSize * 0.45))) : ceiling;

const PROTECT_MS = Object.freeze({ ack: 60_000, request: 24 * 3_600_000, opener: 24 * 3_600_000 });
const WAIT_MS = Object.freeze({ ack: 10_000, request: 30_000, opener: 30_000, group: 0, heartbeat: 10_000 });
const NEVER_EXPIRES = 0xffff_ffffn;
const expirySecs = (priority) => priority >> 32n;

export const createStatementBudget = ({
  now = () => Date.now(),
  log = () => {},
  refresh = async () => { throw new Error("no refresh"); }, // (entry) -> submit result { priority }
  protectMs = PROTECT_MS,
  waitMs = WAIT_MS,
  pollMs = 2_000,
  maxRefreshRounds = 4,
} = {}) => {
  let allowance = null;
  const entries = new Map(); // channelHex -> entry
  // entry: { channel, kind, peer, bytes, priority (BigInt), at, acked, payload?, topics? }
  const reservations = new Map(); // id -> { channel, bytes } — submits in flight
  let nextReservation = 1;
  let nextSeq = 1; // record order: the tie-break for equal timestamps
  let refreshing = null;
  const waiters = new Set();
  const wake = () => { for (const w of [...waiters]) w(); };

  const pruneExpired = () => {
    const secs = BigInt(Math.floor(now() / 1000));
    for (const [channel, e] of entries) {
      const exp = expirySecs(e.priority);
      if (exp !== NEVER_EXPIRES && exp <= secs) entries.delete(channel);
    }
  };

  const isProtected = (e) => {
    if (e.kind === "heartbeat") return true;
    const age = now() - e.at;
    if (e.kind === "ack") return !e.acked && age < (protectMs.ack ?? PROTECT_MS.ack);
    if (e.kind === "request" || e.kind === "opener") {
      return !e.acked && age < (protectMs[e.kind] ?? PROTECT_MS[e.kind]);
    }
    return false;
  };

  // What the node would do with a new statement of `bytes` on `channel` at
  // `priority`: { rejected, evicts }. Same order as Store::plan_insert: the
  // same-channel statement is replaced, then the lowest priorities go first,
  // and a statement the newcomer does not outrank stops the walk.
  const simulate = (channel, bytes, priority, { excludeReservation = null } = {}) => {
    pruneExpired();
    const inflight = [...reservations.entries()]
      .filter(([id, r]) => id !== excludeReservation && r.channel !== channel);
    let size = inflight.reduce((n, [, r]) => n + r.bytes, 0);
    let count = inflight.length;
    const list = [...entries.values()]
      .filter((e) => e.channel !== channel && !inflight.some(([, r]) => r.channel === e.channel))
      .sort((a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0));
    for (const e of list) { size += e.bytes; count += 1; }
    const evicts = [];
    for (const e of list) {
      if (size + bytes <= allowance.maxSize && count + 1 <= allowance.maxCount) break;
      if (e.priority >= priority) return { rejected: true, evicts };
      evicts.push(e);
      size -= e.bytes;
      count -= 1;
    }
    const fits = size + bytes <= allowance.maxSize && count + 1 <= allowance.maxCount;
    return { rejected: !fits, evicts };
  };

  // The protected statements that can stay beside this one, by value:
  // replies and openers before ACKs, newer before older. `all` says whether
  // every protected statement fits.
  const keepable = (channel, bytes) => {
    const inflight = [...reservations.values()].filter((r) => r.channel !== channel);
    let size = inflight.reduce((n, r) => n + r.bytes, 0) + bytes;
    let count = inflight.length + 1;
    const rank = (e) => (e.kind === "heartbeat" ? -1 : e.kind === "ack" ? 1 : 0);
    const candidates = [...entries.values()]
      .filter((e) => e.channel !== channel && isProtected(e) && e.payload && e.topics)
      .sort((a, b) => rank(a) - rank(b) || b.at - a.at || b.seq - a.seq);
    const keep = new Set();
    for (const e of candidates) {
      if (size + e.bytes > allowance.maxSize || count + 1 > allowance.maxCount) continue;
      keep.add(e.channel);
      size += e.bytes;
      count += 1;
    }
    const all = [...entries.values()].filter((e) => e.channel !== channel && isProtected(e)).every((e) => keep.has(e.channel));
    return { keep, all };
  };

  // The kept statements to refresh so the node evicts only the others: the
  // walk skips kept statements and evicts the rest, lowest priority first;
  // every kept one below the last evicted one would go first, so it moves up.
  // null when the rest cannot make room.
  const refreshPlan = (channel, bytes, keep) => {
    const inflight = [...reservations.values()].filter((r) => r.channel !== channel);
    const list = [...entries.values()]
      .filter((e) => e.channel !== channel && !inflight.some((r) => r.channel === e.channel))
      .sort((a, b) => (a.priority < b.priority ? -1 : a.priority > b.priority ? 1 : 0));
    let size = inflight.reduce((n, r) => n + r.bytes, 0) + list.reduce((n, e) => n + e.bytes, 0);
    let count = inflight.length + list.length;
    const fits = () => size + bytes <= allowance.maxSize && count + 1 <= allowance.maxCount;
    let last = -1;
    for (const [i, e] of list.entries()) {
      if (fits()) break;
      if (keep.has(e.channel)) continue;
      size -= e.bytes;
      count -= 1;
      last = i;
    }
    if (!fits()) return null;
    return list.slice(0, Math.max(0, last)).filter((e) => keep.has(e.channel));
  };

  const waitForChange = (ms) => new Promise((resolve) => {
    const done = () => { clearTimeout(timer); waiters.delete(done); resolve(); };
    // Not unref'd: a submit waiting here is pending work (at most its waitMs),
    // and with only unref'd timers Node 22's test runner cancels the wait.
    const timer = setTimeout(done, ms);
    waiters.add(done);
  });

  // A refresh re-sends OLD bytes. It must never cross a newer submit on the
  // same channel, or the node would end up holding the old batch: skip a
  // channel with a submit in flight, and make a submit to a channel being
  // refreshed wait for the refresh (`refreshingChannels`, in admit).
  const refreshingChannels = new Set();
  const inFlight = (channel) => [...reservations.values()].some((r) => r.channel === channel);
  const refreshAll = async (blockers) => {
    for (const b of blockers) {
      if (entries.get(b.channel) !== b || inFlight(b.channel)) continue; // replaced, acked, or being replaced
      refreshingChannels.add(b.channel);
      try {
        const result = await refresh(b);
        const priority = result?.priority != null ? BigInt(result.priority) : null;
        if (priority != null && entries.get(b.channel) === b) {
          entries.set(b.channel, { ...b, priority });
        }
        log("BOT_STATEMENT_REFRESHED", { kind: b.kind, peer: b.peer ?? null });
      } finally { refreshingChannels.delete(b.channel); }
    }
  };

  return {
    setAllowance(next) {
      const changed = JSON.stringify(next) !== JSON.stringify(allowance);
      allowance = next ? { maxCount: next.maxCount, maxSize: next.maxSize } : null;
      if (changed) wake();
      return changed;
    },
    allowance: () => allowance,
    cap: () => statementCapFor(allowance),

    /**
     * Wait until a statement of `bytes` on `channel` may go without pushing
     * out a protected one. Resolves to a release function; call it once the
     * submit has settled (after `record` on success).
     */
    async admit({ channel, bytes, kind, peer = null, priority }) {
      if (!allowance) return () => {};
      if (bytes > allowance.maxSize) {
        const error = new Error(`statement of ${bytes} bytes exceeds the account allowance (${allowance.maxSize} bytes)`);
        error.statementBudget = "tooLarge";
        throw error;
      }
      const started = now();
      const limit = waitMs[kind] ?? 0;
      let rounds = 0;
      let warned = false;
      for (;;) {
        // A refresh of this very channel is on its way: let it land first.
        if (refreshingChannels.has(channel) && refreshing) { await refreshing; continue; }
        if (!allowance) return () => {};
        // A function is read each round: a refresh raises the priorities in play.
        const plan = simulate(channel, bytes, typeof priority === "function" ? priority() : priority);
        const blockers = plan.evicts.filter(isProtected);
        if (plan.rejected && kind === "group") {
          const error = new Error("statement allowance is full of higher-priority statements");
          error.statementBudget = "full";
          throw error;
        }
        if (!plan.rejected && blockers.length === 0) break;
        if (refreshing) { await refreshing; continue; }
        const { keep, all } = keepable(channel, bytes);
        const timedOut = now() - started >= limit;
        // Refresh the protected victims that can stay: all of them when they
        // all fit, else (once the wait is over) the most valuable ones.
        const toRefresh = all || timedOut ? (refreshPlan(channel, bytes, keep) ?? []) : [];
        if (rounds < maxRefreshRounds && toRefresh.length) {
          rounds += 1;
          refreshing = refreshAll(toRefresh).catch((e) => {
            log("BOT_STATEMENT_REFRESH_FAILED", { error: String(e?.message ?? e) });
          }).finally(() => { refreshing = null; });
          await refreshing;
          continue;
        }
        if (timedOut) {
          log("BOT_STATEMENT_BUDGET_EVICTS", {
            kind, peer, waitedMs: now() - started,
            evicts: blockers.map((b) => ({ kind: b.kind, peer: b.peer ?? null, ageMs: now() - b.at })),
          });
          break;
        }
        if (!warned) {
          warned = true;
          log("BOT_STATEMENT_BUDGET_WAIT", {
            kind, peer, protectedVictims: blockers.length, maxWaitMs: limit, rejected: plan.rejected,
            held: [...entries.values()].map((e) => `${e.kind}:${(e.peer ?? "-").slice(0, 6)}:${isProtected(e) ? "P" : "f"}:${e.bytes}${keep.has(e.channel) ? ":keep" : ""}`),
            inflight: reservations.size,
          });
        }
        await waitForChange(Math.min(pollMs, Math.max(1, limit - (now() - started))));
      }
      const id = nextReservation++;
      reservations.set(id, { channel, bytes });
      return () => { if (reservations.delete(id)) wake(); };
    },

    /** A submit succeeded: apply the node's eviction, then hold the new statement. */
    record({ channel, kind, peer = null, bytes, priority, payload = null, topics = null, requestId = null }) {
      const p = BigInt(priority);
      if (allowance) {
        const plan = simulate(channel, bytes, p);
        for (const e of plan.evicts) {
          entries.delete(e.channel);
          if (isProtected(e)) log("BOT_STATEMENT_EVICTED", { kind: e.kind, peer: e.peer ?? null, ageMs: now() - e.at });
        }
      }
      const keep = (kind === "request" || kind === "opener" || kind === "ack" || kind === "heartbeat") && payload && topics;
      entries.set(channel, {
        channel, kind, peer, bytes, priority: p, at: now(), seq: nextSeq++, acked: false,
        ...(requestId ? { requestId: String(requestId) } : {}),
        ...(keep ? { payload, topics } : {}),
      });
      wake();
    },

    /**
     * The peer fetched our statement(s) of these kinds: they are free to go.
     * `before`: only those recorded at or before this time.
     */
    markAcked(peer, kinds = ["request"], { before = Infinity } = {}) {
      let changed = false;
      for (const [channel, e] of entries) {
        if (e.peer === peer && kinds.includes(e.kind) && !e.acked && e.at <= before) {
          entries.set(channel, { ...e, acked: true, payload: undefined, topics: undefined });
          changed = true;
        }
      }
      if (changed) wake();
      return changed;
    },

    /**
     * The peer ACKed one of our request statements by its requestId. Frees
     * that statement and our ACKs to the peer sent before it (the peer read
     * them from the same session topic). Works after a restart, unlike the
     * lane's in-memory slot. Returns whether a statement matched.
     */
    ackRequest(peer, requestId) {
      for (const e of entries.values()) {
        if (e.peer === peer && e.kind === "request" && e.requestId === String(requestId)) {
          const before = e.at;
          this.markAcked(peer, ["request"], { before });
          this.markAcked(peer, ["ack"], { before });
          return true;
        }
      }
      return false;
    },

    status() {
      pruneExpired();
      const list = [...entries.values()];
      return {
        allowance,
        count: list.length,
        bytes: list.reduce((n, e) => n + e.bytes, 0),
        protected: list.filter(isProtected).length,
      };
    },

    snapshot() {
      return [...entries.values()].map((e) => ({
        c: e.channel, k: e.kind, p: e.peer, b: e.bytes, pr: e.priority.toString(), at: e.at, a: e.acked ? 1 : 0,
        ...(e.requestId ? { r: e.requestId } : {}),
        // Only a statement that may still need a refresh keeps its bytes.
        ...(e.payload && isProtected(e) ? { d: Buffer.from(e.payload).toString("hex"), t: e.topics.map((t) => Buffer.from(t).toString("hex")) } : {}),
      }));
    },

    restore(list) {
      if (!Array.isArray(list)) return;
      for (const r of list.slice(0, 1024)) {
        if (typeof r?.c !== "string" || typeof r.k !== "string" || !Number.isSafeInteger(r.b)) continue;
        let priority;
        try { priority = BigInt(r.pr); } catch { continue; }
        entries.set(r.c, {
          channel: r.c, kind: r.k, peer: typeof r.p === "string" ? r.p : null, bytes: r.b, priority,
          at: Number.isFinite(r.at) ? r.at : now(), seq: nextSeq++, acked: r.a === 1,
          ...(typeof r.r === "string" ? { requestId: r.r } : {}),
          ...(typeof r.d === "string" && Array.isArray(r.t)
            ? { payload: new Uint8Array(Buffer.from(r.d, "hex")), topics: r.t.map((t) => new Uint8Array(Buffer.from(String(t), "hex"))) }
            : {}),
        });
      }
    },
  };
};
