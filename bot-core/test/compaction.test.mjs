import { test } from "node:test";
import assert from "node:assert/strict";
import {
  COMPACTED_MESSAGES_CONTENT_KIND,
  COMPACTION_BATCH_MAX_BYTES,
  decodeCompactionBatch,
  decodeOpaqueMessageAt,
  encodeCompactionBatch,
  encodeOpaqueCompactedMessagesMessage,
  encodeOpaqueTextMessage,
} from "../vendor/app-chat-codec.mjs";

const decodeOne = (opaque) => decodeOpaqueMessageAt(opaque, 0).value;
const bytes = (n, fill) => new Uint8Array(n).fill(fill);
const te = new TextEncoder();

// Wire bytes built by hand from Android's SCALE layout
// (ChatMessageStatementContent.CompactionCommit, EnumIndex 19): id String,
// timestamp u64 LE, version 0, content 19, Vec<u8> identifier, Vec<u8> ticket,
// NodeEndpoint::WssUrl(0) String. Independent of the bot's own encoder.
test("compactedMessages: decodes the phones' wire layout", () => {
  const id = te.encode("m-1");
  const url = te.encode("wss://paseo-hop-next-0.polkadot.io");
  const remote = Uint8Array.from([
    id.length << 2, ...id,
    0x39, 0x30, 0, 0, 0, 0, 0, 0, // 12345
    0x00, COMPACTED_MESSAGES_CONTENT_KIND,
    32 << 2, ...bytes(32, 0xaa),
    32 << 2, ...bytes(32, 0xbb),
    0x00, url.length << 2, ...url,
  ]);
  const opaque = Uint8Array.from([(remote.length << 2) | 0x01, remote.length >> 6, ...remote]);
  const m = decodeOne(opaque);
  assert.equal(m.kind, "compactedMessages");
  assert.equal(m.messageId, "m-1");
  assert.equal(m.timestamp, 12345);
  assert.deepEqual(m.identifier, bytes(32, 0xaa));
  assert.equal(m.identifierHex, "aa".repeat(32));
  assert.deepEqual(m.claimTicket, bytes(32, 0xbb));
  assert.equal(m.wssUrl, "wss://paseo-hop-next-0.polkadot.io");
});

test("compactedMessages: the encoder matches the decoder", () => {
  const opaque = encodeOpaqueCompactedMessagesMessage({
    messageId: "c-1", timestamp: 7, identifier: bytes(32, 1), claimTicket: bytes(32, 2), wssUrl: "wss://hop.example",
  });
  const m = decodeOne(opaque);
  assert.equal(m.kind, "compactedMessages");
  assert.deepEqual([m.messageId, m.timestamp, m.wssUrl], ["c-1", 7, "wss://hop.example"]);
});

test("compactedMessages: a short identifier makes only that message undecodable", () => {
  const good = encodeOpaqueCompactedMessagesMessage({
    messageId: "c-2", timestamp: 1, identifier: bytes(32, 1), claimTicket: bytes(32, 2), wssUrl: "wss://hop.example",
  });
  // Shrink the identifier's length prefix from 32 to 31 bytes.
  const broken = good.slice();
  const at = broken.indexOf(32 << 2, 1 + 1 + 3 + 8 + 2);
  broken[at] = 31 << 2;
  assert.equal(decodeOne(broken).kind, "undecodable");
});

test("decodeCompactionBatch: whole messages in send order", () => {
  const batch = encodeCompactionBatch([
    encodeOpaqueTextMessage({ messageId: "a", timestamp: 1, text: "first" }),
    encodeOpaqueTextMessage({ messageId: "b", timestamp: 2, text: "second" }),
  ]);
  const messages = decodeCompactionBatch(batch);
  assert.deepEqual(messages.map((m) => [m.kind, m.messageId, m.text]), [["text", "a", "first"], ["text", "b", "second"]]);
});

test("decodeCompactionBatch: a message larger than a request allows still decodes", () => {
  // 60 KiB: over the 50 KiB statement limit (the reason a phone compacts it
  // alone), under the 64 KiB text cap.
  const text = "x".repeat(60 * 1024);
  const messages = decodeCompactionBatch(encodeCompactionBatch([encodeOpaqueTextMessage({ messageId: "big", timestamp: 1, text })]));
  assert.equal(messages[0].text.length, text.length);
});

test("decodeCompactionBatch: more than a request's 256 messages", () => {
  const opaques = Array.from({ length: 300 }, (_, i) => encodeOpaqueTextMessage({ messageId: `m${i}`, timestamp: i, text: `t${i}` }));
  const messages = decodeCompactionBatch(encodeCompactionBatch(opaques));
  assert.equal(messages.length, 300);
  assert.equal(messages[299].text, "t299");
});

test("decodeCompactionBatch: one bad message does not hurt the rest", () => {
  const bad = Uint8Array.from([3 << 2, 1, 2, 3]); // 3 bytes: not a message
  const messages = decodeCompactionBatch(encodeCompactionBatch([bad, encodeOpaqueTextMessage({ messageId: "ok", timestamp: 1, text: "fine" })]));
  assert.equal(messages[0].kind, "undecodable");
  assert.equal(messages[1].text, "fine");
});

test("decodeCompactionBatch: a nested reference is returned for the caller to expand", () => {
  const inner = encodeOpaqueCompactedMessagesMessage({
    messageId: "n", timestamp: 1, identifier: bytes(32, 3), claimTicket: bytes(32, 4), wssUrl: "wss://hop.example",
  });
  assert.equal(decodeCompactionBatch(encodeCompactionBatch([inner]))[0].kind, "compactedMessages");
});

test("decodeCompactionBatch: refuses trailing bytes and oversize input", () => {
  const batch = encodeCompactionBatch([encodeOpaqueTextMessage({ messageId: "a", timestamp: 1, text: "x" })]);
  assert.throws(() => decodeCompactionBatch(Uint8Array.from([...batch, 0])), /trailing/);
  assert.throws(() => decodeCompactionBatch(new Uint8Array(COMPACTION_BATCH_MAX_BYTES + 1)), /exceeds/);
});

// ── HOP fetch ────────────────────────────────────────────────────────────────
import { after } from "node:test";
import { fetchCompactionEntry } from "../lib/hop-client.mjs";
import { startHopNode } from "../../sandbox/lib/hop-node.mjs";

const nodes = [];
const hop = async () => { const n = await startHopNode(); nodes.push(n); return n; };
after(() => Promise.all(nodes.map((n) => n.close())));
const sampleBatch = () => encodeCompactionBatch([
  encodeOpaqueTextMessage({ messageId: "h1", timestamp: 1, text: "hello" }),
  encodeOpaqueTextMessage({ messageId: "h2", timestamp: 2, text: "world" }),
]);
const fetchOpts = (ref, extra = {}) => ({ ...ref, allowInsecure: true, rpcTimeoutMs: 5_000, connectTimeoutMs: 2_000, ...extra });

test("fetchCompactionEntry: claims the inline batch and acks only when asked", async () => {
  const node = await hop();
  const batch = sampleBatch();
  const ref = node.putCompaction(batch);
  const got = await fetchCompactionEntry(fetchOpts(ref));
  assert.equal(got.source, "claim");
  assert.deepEqual(got.batch, batch);
  assert.deepEqual(decodeCompactionBatch(got.batch).map((m) => m.text), ["hello", "world"]);
  const hash = `0x${Buffer.from(ref.identifier).toString("hex")}`;
  assert.equal(node.acked.has(hash), false, "no ack before the caller persists");
  assert.equal(await got.ack(), true);
  assert.equal(node.acked.has(hash), true);
});

test("fetchCompactionEntry: falls back to bitswap when the pool dropped the entry", async () => {
  const node = await hop();
  const batch = sampleBatch();
  const ref = node.putCompaction(batch);
  node.promote(ref.identifier);
  node.expire(ref.identifier);
  const got = await fetchCompactionEntry(fetchOpts(ref));
  assert.equal(got.source, "bitswap");
  assert.deepEqual(got.batch, batch);
  assert.equal(await got.ack(), false, "nothing to ack on Bulletin");
});

test("fetchCompactionEntry: tries the trusted fallback nodes for bitswap", async () => {
  const sender = await hop();
  const other = await hop();
  const batch = sampleBatch();
  const ref = sender.putCompaction(batch);
  other.promoteBlob(sender.blobOf(ref.identifier)); // promoted, seen from the other node
  sender.expire(ref.identifier); // and gone from the sender's pool
  await assert.rejects(fetchCompactionEntry(fetchOpts(ref)), (e) => e.retryable === false, "no fallback: gone");
  const got = await fetchCompactionEntry(fetchOpts(ref, { fallbackNodes: [other.url] }));
  assert.equal(got.source, "bitswap");
  assert.deepEqual(got.batch, batch);
});

test("fetchCompactionEntry: gone everywhere is final, a refused claim is retryable", async () => {
  const node = await hop();
  const ref = node.putCompaction(sampleBatch());
  node.faults.refuse();
  await assert.rejects(fetchCompactionEntry(fetchOpts(ref)), (e) => e.retryable === true);
  node.expire(ref.identifier);
  await assert.rejects(fetchCompactionEntry(fetchOpts(ref)), (e) => e.retryable === false && /gone/.test(e.message));
});

test("fetchCompactionEntry: a cut connection is retryable", async () => {
  const node = await hop();
  const ref = node.putCompaction(sampleBatch());
  node.faults.cut();
  await assert.rejects(fetchCompactionEntry(fetchOpts(ref)), (e) => e.retryable === true);
});

test("fetchCompactionEntry: refuses a chunked root and a corrupted entry", async () => {
  const node = await hop();
  const chunked = node.putCompaction(sampleBatch(), { chunked: true });
  await assert.rejects(fetchCompactionEntry(fetchOpts(chunked)), (e) => e.retryable === false && /not an inline batch/.test(e.message));
  const ref = node.putCompaction(sampleBatch());
  node.faults.corrupt();
  await assert.rejects(fetchCompactionEntry(fetchOpts(ref)), (e) => e.retryable === true && /hash mismatch/.test(e.message));
});

test("fetchCompactionEntry: an untrusted node is refused before any connection", async () => {
  const node = await hop();
  const ref = node.putCompaction(sampleBatch());
  await assert.rejects(
    fetchCompactionEntry({ ...ref, allowedNodes: ["polkadot.io"] }),
    (e) => e.retryable === false,
  );
});

// ── Pending-reference queue ──────────────────────────────────────────────────
import { COMPACTION_RETRY, createCompactionQueue } from "../lib/compactions.mjs";

const fakeClock = () => {
  let t = 1_000_000;
  const pending = [];
  return {
    now: () => t,
    timers: { set: (fn, ms) => { const h = { fn, at: t + ms }; pending.push(h); return h; }, clear: (h) => { const i = pending.indexOf(h); if (i >= 0) pending.splice(i, 1); } },
    // Advance to the next timer and fire it.
    async next() {
      pending.sort((a, b) => a.at - b.at);
      const h = pending.shift();
      if (!h) return false;
      t = Math.max(t, h.at);
      h.fn();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      await new Promise((r) => setImmediate(r));
      return true;
    },
    advance(ms) { t += ms; },
  };
};
const ref = (key, peerHex = "p1") => ({ key, peerHex, identifierHex: "11".repeat(32), ticketHex: "22".repeat(32), wssUrl: "wss://hop.example", messageId: key, at: 1_000_000 });
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

test("compaction queue: expands, persists, then acks", async () => {
  const clock = fakeClock();
  const order = [];
  const q = createCompactionQueue({
    now: clock.now, timers: clock.timers,
    persist: async () => { order.push("persist"); return true; },
    run: async () => { order.push("run"); return { outcome: "handled", ack: async () => { order.push("ack"); return true; } }; },
  });
  q.add(ref("a"));
  q.start();
  await settle();
  assert.deepEqual(order, ["run", "persist", "ack"]);
  assert.equal(q.size, 0);
});

test("compaction queue: backs off 10 s, 20 s, 40 s … and gives up after 24 h", async () => {
  const clock = fakeClock();
  const delays = [];
  let gaveUp = null;
  const q = createCompactionQueue({
    now: clock.now, timers: clock.timers,
    log: (event, x) => { if (event === "BOT_COMPACTION_RETRY") delays.push(x.inMs); },
    run: async () => { throw Object.assign(new Error("node busy"), { retryable: true }); },
    onGiveUp: (entry) => { gaveUp = entry; },
  });
  q.add(ref("a"));
  q.start();
  await settle();
  while (await clock.next()) { /* run every retry */ }
  assert.deepEqual(delays.slice(0, 4), [10_000, 20_000, 40_000, 80_000]);
  assert.ok(delays.every((d) => d <= COMPACTION_RETRY.maxMs));
  assert.ok(gaveUp, "gave up");
  assert.ok(clock.now() <= 1_000_000 + COMPACTION_RETRY.windowMs);
  assert.equal(q.size, 0);
});

test("compaction queue: a final error gives up at once", async () => {
  let gaveUp = 0;
  const q = createCompactionQueue({
    run: async () => { throw Object.assign(new Error("gone"), { retryable: false }); },
    onGiveUp: () => { gaveUp += 1; },
  });
  q.add(ref("a"));
  q.start();
  await settle();
  assert.equal(gaveUp, 1);
  assert.equal(q.size, 0);
});

test("compaction queue: deferred does not spend a retry", async () => {
  const clock = fakeClock();
  let calls = 0;
  const q = createCompactionQueue({
    now: clock.now, timers: clock.timers,
    run: async () => { calls += 1; return calls < 3 ? { outcome: "deferred" } : { outcome: "handled", ack: async () => true }; },
  });
  q.add(ref("a"));
  q.start();
  await settle();
  while (q.size && await clock.next()) { /* wait out the busy bot */ }
  assert.equal(calls, 3);
  assert.equal(q.snapshot().length, 0);
});

test("compaction queue: caps per peer and overall; snapshot and restore round-trip", () => {
  const q = createCompactionQueue({ run: async () => ({ outcome: "dropped" }), maxPending: 3, maxPerPeer: 2 });
  q.add(ref("a", "p1"));
  q.add(ref("b", "p1"));
  assert.equal(q.canAdd("p1"), false);
  assert.equal(q.canAdd("p2"), true);
  q.add(ref("c", "p2"));
  assert.equal(q.canAdd("p3"), false);
  const copy = createCompactionQueue({ run: async () => ({ outcome: "dropped" }) });
  assert.equal(copy.restore([...q.snapshot(), { key: "bad" }]), 3);
  assert.deepEqual(copy.snapshot().map((e) => e.key), ["a", "b", "c"]);
  assert.throws(() => q.add({ key: "x" }), /invalid/);
});
