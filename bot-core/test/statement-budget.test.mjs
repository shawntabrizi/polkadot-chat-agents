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
  await submit("x", 200, "heartbeat");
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
