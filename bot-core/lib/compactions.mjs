// Pending compaction references (chat-spec RFC 0002, open PR #4).
//
// A phone sends compactedMessages when a request would outgrow one statement:
// the real messages wait in one HOP entry. The bot journals the reference with
// the batch that carried it, ACKs that batch (the phone then marks every
// compacted message delivered and never sends them again), and expands the
// entry here, in the background. This queue is the only copy of those
// messages until they are expanded, so it is persisted with the session state.
//
// Retry policy mirrors the Android receiver (HopTransferRetryPolicy): first
// retry after 10 s, doubling, at most 1 h apart, for 24 h after the reference
// arrived. Then, or at once for an entry that can never be read, the queue
// gives up and the bot tells the peer (onGiveUp).
//
// `run(entry)` does the work and resolves to:
//   { outcome: "handled", ack }  expanded and persisted; `ack()` frees the HOP entry
//   { outcome: "deferred" }       the bot is busy (backpressure): try again soon,
//                                 without spending a retry
//   { outcome: "dropped" }        nothing to do any more (the peer is gone)
// and throws an Error with `retryable` (true = back off, false = give up).
// One entry runs at a time.

export const COMPACTION_RETRY = Object.freeze({
  firstMs: 10_000,
  maxMs: 60 * 60_000,
  windowMs: 24 * 60 * 60_000,
  deferredMs: 5_000,
});

const defaultTimers = {
  set: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clear: (t) => clearTimeout(t),
};

const HEX32 = /^[0-9a-f]{64}$/;
const validEntry = (e) => e != null
  && typeof e.key === "string" && e.key.length > 0
  && typeof e.peerHex === "string"
  && typeof e.identifierHex === "string" && HEX32.test(e.identifierHex)
  && typeof e.ticketHex === "string" && HEX32.test(e.ticketHex)
  && typeof e.wssUrl === "string"
  && Number.isFinite(e.at);

export function createCompactionQueue({
  run,
  onGiveUp = () => {},
  persist = async () => true,
  log = () => {},
  now = () => Date.now(),
  timers = defaultTimers,
  maxPending = 64,
  maxPerPeer = 16,
  retry = COMPACTION_RETRY,
}) {
  const entries = new Map(); // key -> entry (insertion order = arrival order)
  let timer = null;
  let running = false;
  let stopped = false;

  const perPeer = (peerHex) => {
    let n = 0;
    for (const e of entries.values()) if (e.peerHex === peerHex) n += 1;
    return n;
  };

  const schedule = () => {
    if (timer) { timers.clear(timer); timer = null; }
    if (stopped || running || entries.size === 0) return;
    let next = Infinity;
    for (const e of entries.values()) next = Math.min(next, e.nextAt ?? 0);
    timer = timers.set(() => { timer = null; void drain(); }, Math.max(0, next - now()));
  };

  const giveUp = async (entry, error) => {
    entries.delete(entry.key);
    await persist();
    log("BOT_COMPACTION_UNAVAILABLE", {
      from: entry.peerHex, id: entry.identifierHex.slice(0, 16), attempts: entry.attempts ?? 0,
      error: String(error?.message ?? error),
    });
    try { await onGiveUp(entry, error); } catch (e) { log("BOT_COMPACTION_GIVE_UP_FAILED", { from: entry.peerHex, error: String(e?.message ?? e) }); }
  };

  const runOne = async (entry) => {
    let result;
    try {
      result = await run(entry);
    } catch (error) {
      if (error?.retryable === false) { await giveUp(entry, error); return; }
      const attempts = (entry.attempts ?? 0) + 1;
      const delay = Math.min(retry.firstMs * 2 ** (attempts - 1), retry.maxMs);
      if (now() + delay > entry.at + retry.windowMs) { await giveUp({ ...entry, attempts }, error); return; }
      entries.set(entry.key, { ...entry, attempts, nextAt: now() + delay });
      await persist();
      log("BOT_COMPACTION_RETRY", { from: entry.peerHex, id: entry.identifierHex.slice(0, 16), attempts, inMs: delay, error: String(error?.message ?? error) });
      return;
    }
    if (result?.outcome === "deferred") {
      // Backpressure does not spend a retry, but it does not stretch the
      // window either: a bot busy for a whole day still gives up.
      if (now() + retry.deferredMs > entry.at + retry.windowMs) { await giveUp(entry, new Error("the bot stayed busy for the whole retry window")); return; }
      entries.set(entry.key, { ...entry, nextAt: now() + retry.deferredMs });
      return;
    }
    entries.delete(entry.key);
    await persist();
    if (result?.outcome === "handled") {
      const acked = await result.ack?.().catch(() => false);
      log("BOT_COMPACTION_EXPANDED", { from: entry.peerHex, id: entry.identifierHex.slice(0, 16), messages: result.messages ?? null, source: result.source ?? null, acked: acked === true });
    } else {
      log("BOT_COMPACTION_DROPPED", { from: entry.peerHex, id: entry.identifierHex.slice(0, 16), reason: result?.reason ?? null });
    }
  };

  const drain = async () => {
    if (running || stopped) return;
    running = true;
    try {
      for (;;) {
        const due = [...entries.values()].find((e) => (e.nextAt ?? 0) <= now());
        if (!due || stopped) break;
        await runOne(due);
      }
    } finally {
      running = false;
      schedule();
    }
  };

  return {
    /** Room for `count` more references from this peer? (Over the cap: leave the batch un-ACKed.) */
    canAdd: (peerHex, count = 1) => entries.size + count <= maxPending && perPeer(peerHex) + count <= maxPerPeer,
    has: (key) => entries.has(key),
    /** Journal a reference. Call before the persist that precedes the ACK; start() after the ACK. */
    add: (entry) => {
      const e = { attempts: 0, nextAt: 0, ...entry };
      if (!validEntry(e)) throw new Error("invalid compaction reference");
      if (!entries.has(e.key)) entries.set(e.key, e);
    },
    /** Undo add() when the persist before the ACK failed. */
    remove: (key) => { entries.delete(key); },
    /** Run what is due now (after an ACK, after a restore). */
    start: () => { void drain(); },
    snapshot: () => [...entries.values()].map((e) => ({ ...e })),
    restore: (list) => {
      let restored = 0;
      for (const e of Array.isArray(list) ? list.slice(-maxPending) : []) {
        const entry = { attempts: 0, nextAt: 0, ...e };
        if (!validEntry(entry) || entries.has(entry.key)) continue;
        entries.set(entry.key, entry);
        restored += 1;
      }
      return restored;
    },
    stop: () => { stopped = true; if (timer) { timers.clear(timer); timer = null; } },
    get size() { return entries.size; },
  };
}
