// The statement allowance budget (lib/statement-budget.mjs): mirrors the
// node's eviction so a submit never silently pushes out a statement a peer
// still needs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allowanceStorageKey, createStatementBudget, decodeAllowance, statementCapFor,
} from "../lib/statement-budget.mjs";

const HIGH = 0xffff_ffff_0000_0000n;
// Real time plus a manual offset: waits measure real time, protection windows can jump.
const clock = (start = 1_000_000) => {
  const real = Date.now(); let offset = 0;
  return { now: () => start + offset + (Date.now() - real), advance: (ms) => { offset += ms; } };
};
const payload = (n) => new Uint8Array(n);

// A budget with a fake node: `submit` plays the submit + record a caller does.
const setup = ({ maxCount = 3, maxSize = 1000, ...opts } = {}) => {
  const c = clock();
  let seq = 1n;
  const refreshed = [];
  const logs = [];
  const budget = createStatementBudget({
    now: c.now,
    log: (event, data) => logs.push({ event, ...data }),
    refresh: async (entry) => { refreshed.push(entry.channel); return { priority: (HIGH | seq++).toString() }; },
    pollMs: 5,
    ...opts,
  });
  budget.setAllowance({ maxCount, maxSize });
  const submit = async (channel, bytes, kind, peer = null) => {
    const release = await budget.admit({ channel, bytes, kind, peer, priority: () => HIGH | seq });
    budget.record({ channel, kind, peer, bytes, priority: HIGH | seq++, payload: payload(bytes), topics: [payload(32)] });
    release();
  };
  return { budget, submit, refreshed, logs, clock: c };
};

test("allowance: storage key and SCALE value", () => {
  assert.equal(allowanceStorageKey("0xAB"), `0x${Buffer.from(":statement_allowance:").toString("hex")}ab`);
  assert.deepEqual(decodeAllowance("0x0f00000000c80000"), { maxCount: 15, maxSize: 51200 });
  assert.equal(decodeAllowance(null), null);
  assert.equal(decodeAllowance("0x01"), null);
});

test("the statement cap is a little under half the allowance, never above 480 KiB", () => {
  assert.equal(statementCapFor({ maxCount: 15, maxSize: 51200 }), 23040);
  assert.equal(statementCapFor({ maxCount: 50, maxSize: 512000 }), 230400);
  assert.equal(statementCapFor({ maxCount: 1, maxSize: 4_000_000 }), 480 * 1024);
  assert.equal(statementCapFor(null), 480 * 1024);
});

test("a replacement on the same channel never evicts another statement", async () => {
  const { budget, submit } = setup();
  await submit("a", 100, "request", "p1");
  await submit("b", 100, "request", "p2");
  await submit("c", 100, "request", "p3");
  await submit("a", 300, "request", "p1"); // the lane extends its own slot
  assert.equal(budget.status().count, 3);
  assert.equal(budget.status().bytes, 500);
});

test("free statements (ACKed requests, heartbeats) go first without waiting", async () => {
  const { budget, submit, refreshed, logs } = setup();
  await submit("a", 100, "request", "p1");
  budget.markAcked("p1");
  await submit("hb", 10, "heartbeat");
  await submit("b", 100, "request", "p2");
  await submit("c", 100, "request", "p3"); // evicts "a" (oldest, ACKed)
  assert.deepEqual(refreshed, []);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").length, 0);
  assert.equal(budget.status().count, 3);
});

test("an unACKed reply at the head is refreshed, so a free statement behind it goes instead", async () => {
  const { budget, submit, refreshed, logs } = setup();
  await submit("a", 100, "request", "p1"); // p1 offline: never ACKs
  await submit("b", 100, "request", "p2");
  budget.markAcked("p2");
  await submit("c", 100, "request", "p3");
  await submit("d", 100, "request", "p4"); // would evict "a"
  assert.deepEqual(refreshed, ["a"]);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").length, 0);
  const status = budget.status();
  assert.equal(status.count, 3);
  assert.equal(status.protected, 3); // a, c, d kept; ACKed b went
});

test("bytes bind too: a big statement evicts several free ones, never a protected one", async () => {
  const { budget, submit, refreshed, logs } = setup({ maxCount: 10, maxSize: 1000 });
  await submit("a", 200, "request", "p1");
  await submit("b", 300, "request", "p2");
  budget.markAcked("p2");
  await submit("c", 200, "ack", "p3");
  await submit("x", 200, "request", "px");
  budget.markAcked("px");
  // Needs 400 bytes freed. Oldest first: a (protected) is refreshed, then c
  // (a fresh ACK) is the next in the way; b and x go.
  await submit("d", 500, "request", "p4");
  assert.deepEqual(refreshed, ["a", "c"]);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").length, 0);
  const status = budget.status();
  assert.ok(status.bytes <= 1000, String(status.bytes));
  assert.equal(status.protected, status.count);
});

test("when protected statements alone fill the allowance, the submit waits for an ACK", async () => {
  const { budget, submit } = setup({ waitMs: { request: 10_000 } });
  await submit("a", 100, "request", "p1");
  await submit("b", 100, "request", "p2");
  await submit("c", 100, "request", "p3");
  let done = false;
  const pending = submit("d", 100, "request", "p4").then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(done, false, "no room: waits");
  budget.markAcked("p2");
  await pending;
  assert.equal(done, true);
  assert.equal(budget.status().count, 3);
});

test("past its wait, the submit goes ahead and the eviction is logged", async () => {
  const { budget, submit, logs } = setup({ waitMs: { request: 20 } });
  await submit("a", 100, "request", "p1");
  await submit("b", 100, "request", "p2");
  await submit("c", 100, "request", "p3");
  const start = Date.now();
  await submit("d", 100, "request", "p4");
  assert.ok(Date.now() - start >= 15);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_BUDGET_EVICTS").length, 1);
  assert.deepEqual(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").map((l) => l.peer), ["p1"]);
  assert.equal(budget.status().count, 3);
});

test("protection lapses: an ACK after its window and a reply after a day are free", async () => {
  const { budget, submit, clock: c, refreshed } = setup();
  await submit("ack1", 50, "ack", "p1");
  await submit("r2", 50, "request", "p2");
  await submit("r3", 50, "request", "p3");
  c.advance(61_000);
  assert.equal(budget.status().protected, 2, "the ACK is free after a minute");
  c.advance(24 * 3_600_000);
  assert.equal(budget.status().protected, 0, "unACKed replies are free after a day");
  await submit("r4", 50, "request", "p4");
  assert.deepEqual(refreshed, []);
});

test("an opener is protected until the peer answers on the session", async () => {
  const { budget, submit } = setup();
  await submit("o1", 100, "opener", "p1");
  assert.equal(budget.status().protected, 1);
  budget.markAcked("p1", ["opener"]);
  assert.equal(budget.status().protected, 0);
});

test("a group statement cannot outrank 1:1 statements: refused at once, not queued", async () => {
  const { budget, submit } = setup();
  await submit("a", 100, "request", "p1");
  await submit("b", 100, "request", "p2");
  await submit("c", 100, "request", "p3");
  const groupPriority = (BigInt(1_800_000_000) << 32n) | 5n; // a real expiry: below every 1:1 priority
  await assert.rejects(budget.admit({ channel: "g", bytes: 10, kind: "group", priority: groupPriority }), /higher-priority/);
});

test("a statement larger than the whole allowance is refused before the node sees it", async () => {
  const { budget } = setup({ maxSize: 1000 });
  await assert.rejects(budget.admit({ channel: "a", bytes: 1001, kind: "request", priority: HIGH }), (e) => e.statementBudget === "tooLarge");
});

test("expired group statements leave the count", async () => {
  const { budget, clock: c } = setup();
  const secs = BigInt(Math.floor(c.now() / 1000));
  budget.record({ channel: "g", kind: "group", bytes: 10, priority: ((secs + 60n) << 32n) | 1n });
  assert.equal(budget.status().count, 1);
  c.advance(61_000);
  assert.equal(budget.status().count, 0);
});

test("concurrent submits reserve their room: two at once never both take the last slot", async () => {
  const { budget } = setup({ maxCount: 2, waitMs: { request: 40 } });
  budget.record({ channel: "a", kind: "request", peer: "p1", bytes: 10, priority: HIGH | 1n, payload: payload(10), topics: [payload(32)] });
  const r1 = await budget.admit({ channel: "b", bytes: 10, kind: "request", peer: "p2", priority: HIGH | 2n });
  // The second sees a, the reservation for b, and would push out protected a.
  let second = false;
  const p = budget.admit({ channel: "c", bytes: 10, kind: "request", peer: "p3", priority: HIGH | 3n }).then((r) => { second = true; return r; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(second, false);
  budget.record({ channel: "b", kind: "request", peer: "p2", bytes: 10, priority: HIGH | 2n, payload: payload(10), topics: [payload(32)] });
  r1();
  budget.markAcked("p1");
  (await p)();
  assert.equal(second, true);
});

test("snapshot and restore keep the statements, their priorities and refresh payloads", () => {
  const { budget, submit } = setup();
  return (async () => {
    await submit("a", 100, "request", "p1");
    await submit("b", 50, "ack", "p2");
    const snap = JSON.parse(JSON.stringify(budget.snapshot()));
    const again = createStatementBudget({ now: () => 1_000_000 });
    again.setAllowance({ maxCount: 3, maxSize: 1000 });
    again.restore(snap);
    assert.deepEqual(again.status(), budget.status());
    assert.deepEqual(again.snapshot(), budget.snapshot());
  })();
});

test("without a known allowance the budget is out of the way", async () => {
  const budget = createStatementBudget();
  const release = await budget.admit({ channel: "a", bytes: 10_000_000, kind: "request", priority: HIGH });
  release();
  assert.equal(budget.cap(), 480 * 1024);
});

test("when not everything fits, replies outrank ACKs: the oldest ACK goes, the old reply stays", async () => {
  const { budget, submit, refreshed, logs } = setup({ maxCount: 3, waitMs: { ack: 20 } });
  await submit("r1", 100, "request", "p1"); // never ACKed
  await submit("a2", 50, "ack", "p2");
  await submit("a3", 50, "ack", "p3");
  await submit("a4", 50, "ack", "p4"); // 4 protected for 3 slots
  assert.deepEqual(refreshed, ["r1"], "the reply is refreshed past the ACKs");
  const evicted = logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").map((l) => l.peer);
  assert.deepEqual(evicted, ["p2"]);
  assert.equal(budget.status().count, 3);
});

test("many protected statements spread among free ones move in one refresh round", async () => {
  const { budget, submit, refreshed, logs } = setup({ maxCount: 12, maxSize: 100_000, maxRefreshRounds: 1 });
  // p0..p5 never ACK; f0..f5 were ACKed — interleaved, oldest first.
  for (let i = 0; i < 6; i += 1) {
    await submit(`p${i}`, 100, "request", `quiet${i}`);
    await submit(`f${i}`, 100, "request", `talk${i}`);
    budget.markAcked(`talk${i}`);
  }
  for (let i = 0; i < 6; i += 1) await submit(`n${i}`, 100, "request", `new${i}`);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").length, 0);
  assert.equal(logs.filter((l) => l.event === "BOT_STATEMENT_BUDGET_WAIT").length, 0);
  assert.ok(refreshed.length > 0);
  assert.equal(budget.status().protected, 12);
});

// ---- review fixes (2026-12-14) ----

test("fix 1: a refresh never re-sends old bytes over a submit in flight on that channel", async () => {
  const c = clock();
  let seq = 10n;
  const sent = []; // what reaches the "node", in order, per channel
  let releaseRefresh;
  const budget = createStatementBudget({
    now: c.now, pollMs: 5,
    refresh: async (entry) => {
      sent.push(`refresh:${entry.channel}`);
      if (entry.channel === "x") await new Promise((r) => { releaseRefresh = r; });
      return { priority: (HIGH | seq++).toString() };
    },
  });
  budget.setAllowance({ maxCount: 4, maxSize: 10_000 });
  const rec = (channel, peer) => budget.record({ channel, kind: "request", peer, bytes: 10, priority: HIGH | seq++, payload: payload(10), topics: [payload(32)] });
  rec("x", "px"); rec("a", "pa"); rec("f", "pf"); rec("b", "pb"); // x oldest; f is free
  budget.markAcked("pf");
  // A new peer needs a slot: x and a are in the way, both get refreshed.
  const pNew = budget.admit({ channel: "n", bytes: 10, kind: "request", peer: "pn", priority: () => HIGH | seq });
  await new Promise((r) => setTimeout(r, 5)); // refresh of x is in progress
  // Meanwhile lane a extends its own slot: it is admitted (no eviction needed)
  // and its submit is in flight when the refresh loop reaches a.
  const relA = await budget.admit({ channel: "a", bytes: 10, kind: "request", peer: "pa", priority: () => HIGH | seq });
  releaseRefresh();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(!sent.includes("refresh:a"), `a has a newer submit in flight: ${sent}`);
  budget.record({ channel: "a", kind: "request", peer: "pa", bytes: 10, priority: HIGH | seq++, payload: payload(10), topics: [payload(32)] });
  relA();
  (await pNew)();
});

test("fix 1: a submit to a channel being refreshed waits for the refresh", async () => {
  const c = clock();
  let seq = 10n;
  let releaseRefresh;
  const order = [];
  const budget = createStatementBudget({
    now: c.now, pollMs: 5,
    refresh: async () => { order.push("refresh-start"); await new Promise((r) => { releaseRefresh = r; }); order.push("refresh-done"); return { priority: (HIGH | seq++).toString() }; },
  });
  budget.setAllowance({ maxCount: 2, maxSize: 10_000 });
  budget.record({ channel: "x", kind: "request", peer: "px", bytes: 10, priority: HIGH | seq++, payload: payload(10), topics: [payload(32)] });
  budget.record({ channel: "f", kind: "request", peer: "pf", bytes: 10, priority: HIGH | seq++ });
  budget.markAcked("pf");
  const pNew = budget.admit({ channel: "n", bytes: 10, kind: "request", peer: "pn", priority: () => HIGH | seq });
  await new Promise((r) => setTimeout(r, 5));
  const pX = budget.admit({ channel: "x", bytes: 10, kind: "request", peer: "px", priority: () => HIGH | seq }).then((r) => { order.push("x-admitted"); return r; });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(order, ["refresh-start"]);
  releaseRefresh();
  (await pX)(); (await pNew)();
  assert.deepEqual(order, ["refresh-start", "refresh-done", "x-admitted"]);
});

test("fix 2: an ACK by requestId frees a reply recorded before a restart", async () => {
  const before = createStatementBudget({ now: () => 1_000_000 });
  before.setAllowance({ maxCount: 15, maxSize: 51_200 });
  before.record({ channel: "r1", kind: "request", peer: "p1", requestId: "RID-1", bytes: 23_000, priority: HIGH | 1n, payload: payload(10), topics: [payload(32)] });
  before.record({ channel: "k1", kind: "ack", peer: "p1", bytes: 100, priority: HIGH | 0n, payload: payload(10), topics: [payload(32)] });
  const after = createStatementBudget({ now: () => 1_000_500 });
  after.restore(JSON.parse(JSON.stringify(before.snapshot())));
  after.setAllowance({ maxCount: 15, maxSize: 51_200 });
  assert.equal(after.status().protected, 2);
  assert.equal(after.ackRequest("p1", "RID-0"), false, "an older id frees nothing");
  assert.equal(after.ackRequest("p1", "RID-1"), true);
  assert.equal(after.status().protected, 0, "the reply and the earlier ACK are free");
});

test("fix 3: the heartbeat holds its slot and replaces only itself; it never evicts a reply", async () => {
  const { budget, submit, logs } = setup({ maxCount: 4, waitMs: { heartbeat: 20, request: 20 } });
  await submit("hb", 10, "heartbeat");
  await submit("r1", 10, "request", "p1");
  await submit("r2", 10, "request", "p2");
  await submit("r3", 10, "request", "p3");
  for (let i = 0; i < 3; i += 1) await submit("hb", 10, "heartbeat");
  assert.equal(logs.filter((l) => /EVICT|WAIT/.test(l.event)).length, 0);
  // A new reply on a full account may push out an old reply, never the heartbeat.
  await submit("r4", 10, "request", "p4");
  assert.deepEqual(logs.filter((l) => l.event === "BOT_STATEMENT_EVICTED").map((l) => l.kind), ["request"]);
  assert.equal(budget.status().count, 4);
});

test("fix 7: the snapshot drops the bytes of statements that no longer need a refresh", async () => {
  const { budget, submit, clock: c } = setup();
  await submit("k1", 10, "ack", "p1");
  assert.ok(budget.snapshot()[0].d);
  c.advance(61_000);
  assert.equal(budget.snapshot()[0].d, undefined);
});
