// Offline transport e2e: bot-core against the local sandbox
// (sandbox/daemon.mjs): its store node plays the statement store, its
// directory plays the People chain (identifier keys come through the same
// seam a deployed bot uses, lib/people-directory.mjs), its HOP node plays
// the Bulletin network, and a persona — a user on Polkadot Desktop's SDK,
// with a device whose statement account differs from its identity account,
// as a phone's does — plays the peer. No chain, no network — everything
// else is the real stack (vendored codec, sessions, dedup, persistence,
// ACKs, HOP uploads and downloads).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDaemon } from "../../sandbox/daemon.mjs";
import { poisonMessage } from "../../sandbox/lib/scenario.mjs";
import { deriveSr25519PairFromSeed } from "../vendor/lib/wallet-keys.mjs";
import {
  deriveX25519PrivateKey,
  encodeAccountEcdhKey,
  encodeOpaqueBotInfoMessage,
  encodeOpaqueButtonPressMessage,
  encodeOpaqueCapabilitiesMessage,
  encodeCompactionBatch,
  encodeOpaqueCompactedMessagesMessage,
  encodeOpaqueDeletedMessage,
  encodeOpaqueEditedMessage,
  encodeOpaqueGroupInfoMessage,
  encodeOpaqueGroupLeaveMessage,
  encodeOpaqueGroupMessage,
  encodeOpaqueSeenMessage,
  encodeOpaqueTextMessage,
  encodeOpaqueTransactionReferenceMessage,
  encodeOpaqueTypingMessage,
  x25519PublicKeyFromPrivateKey,
} from "../vendor/app-chat-codec.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT_CORE = path.join(HERE, "..");
const bytesToHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const hexToBytes = (h) => Uint8Array.from(String(h).replace(/^0x/i, "").match(/../g).map((b) => parseInt(b, 16)));

// Fixed throwaway seed for the bot; the peer is a persona minted per test.
const BOT_SEED = `0x${"22".repeat(32)}`;
const idKeyOf = (seedHex) =>
  bytesToHex(encodeAccountEcdhKey(x25519PublicKeyFromPrivateKey(deriveX25519PrivateKey(hexToBytes(seedHex)))));
const accountOf = (seedHex) => bytesToHex(deriveSr25519PairFromSeed(hexToBytes(seedHex), "//wallet").publicKey);
const BOT_ACCOUNT = accountOf(BOT_SEED);
const BOT_ID_KEY = idKeyOf(BOT_SEED);
const BOT_USERNAME = "e2etest.00";
// The bot's upload signer: registered with the identity so the sandbox's
// HOP node grants it the Bulletin allowance (what `pca create` does).
const BOT_BULLETIN_ACCOUNT = bytesToHex(deriveSr25519PairFromSeed(hexToBytes(BOT_SEED), "//allowance//bulletin//chat").publicKey);
const TEST_BRIDGE_TOKEN = "transport-e2e-bridge-token-0123456789";
// A 1×1 PNG: a real image header, so the bot's fileKind is `image`.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (probe, { timeoutMs = 20_000, everyMs = 100, label = "condition" } = {}) => {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= until) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`);
    await sleep(everyMs);
  }
};

// One sandbox per test: a store node, a HOP node and the directory, on
// random ports, with the bot registered (username, identifier key,
// statement allowance, Bulletin allowance). `url` is the store node the bot
// connects to.
async function startSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pca-e2e-sandbox-"));
  const daemon = await startDaemon({ dir, port: 0 });
  const res = await fetch(`${daemon.url}/api/accounts/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ account: `0x${BOT_ACCOUNT}`, username: BOT_USERNAME, identifierKey: `0x${BOT_ID_KEY}`, bulletinAccount: `0x${BOT_BULLETIN_ACCOUNT}` }),
  });
  if (!res.ok) throw new Error(`register ${BOT_USERNAME}: ${res.status} ${await res.text()}`);
  return {
    url: daemon.storeUrl,
    apiUrl: daemon.url,
    hopUrl: daemon.hopUrl,
    daemon,
    dir,
    async close() {
      await daemon.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// Spawn the bot and expose its JSON-line events for assertions.
async function startBot({ endpoint, apiUrl, stateDir, extraEnv = {} }) {
  const bridgeToken = extraEnv.BOT_BRIDGE_TOKEN ?? TEST_BRIDGE_TOKEN;
  const child = spawn(process.execPath, [path.join(BOT_CORE, "index.mjs")], {
    env: {
      ...process.env,
      BOT_SEED_HEX: BOT_SEED,
      BOT_NETWORK_PROFILE: "sandbox",
      BOT_SANDBOX_URL: apiUrl,
      BOT_ENDPOINT: endpoint,
      // Port 0: the OS assigns a free one (tests run concurrently, so a
      // pick-then-bind helper would race); BOT_BRIDGE_LISTENING reports it.
      BOT_BRIDGE_PORT: "0",
      BOT_BRIDGE_TOKEN: bridgeToken,
      BOT_STATE_DIR: stateDir,
      BOT_BRAIN: "echo",
      BOT_USERNAME,
      BOT_POLL_MS: "250",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const events = [];
  const listeners = new Set();
  let buffer = "";
  const onData = (d) => {
    buffer += d;
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl); buffer = buffer.slice(nl + 1);
      try {
        const ev = JSON.parse(line);
        events.push(ev);
        for (const l of listeners) l(ev);
      } catch { /* non-JSON line */ }
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  const bot = {
    child,
    events,
    bridgePort: 0, // set below once BOT_BRIDGE_LISTENING reports the bound port
    bridgeToken,
    // Resolve when an event matching pred arrives (or already arrived).
    waitFor(pred, { timeoutMs = 15_000, label = "event" } = {}) {
      const hit = events.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(l);
          reject(new Error(`timed out waiting for ${label}; recent events: ${JSON.stringify(events.slice(-12))}`));
        }, timeoutMs);
        const l = (ev) => { if (pred(ev)) { clearTimeout(timer); listeners.delete(l); resolve(ev); } };
        listeners.add(l);
      });
    },
    stop(signal = "SIGTERM") {
      return new Promise((resolve) => {
        if (child.exitCode != null) return resolve();
        child.once("exit", resolve);
        child.kill(signal);
      });
    },
  };
  await bot.waitFor((e) => e.event === "BOT_LISTENING", { label: "BOT_LISTENING" });
  const bridge = await bot.waitFor((e) => e.event === "BOT_BRIDGE_LISTENING", { label: "BOT_BRIDGE_LISTENING" });
  bot.bridgePort = bridge.port;
  return bot;
}

// A persona through the daemon's API, as `pcs` drives it: the phone's role
// on the SDK behind Polkadot Desktop. Its device signs statements with its
// own account (not the identity account) and encrypts with its own key, so
// the bot's per-device session polling is exercised for real. Every method
// returns the row the API returns; reads come from the persona's room with
// the bot.
async function startPersona(node, { name = "alice", devices = 1 } = {}) {
  const api = async (method, route, body) => {
    const res = await fetch(`${node.apiUrl}/api${route}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json();
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status} ${data.error}`);
    return data;
  };
  const persona = await api("POST", "/personas", { name, devices });
  const room = (query = "") => api("GET", `/personas/${name}/rooms/${BOT_USERNAME}${query}`);
  const messages = async () => (await room()).messages;
  const post = (body) => api("POST", `/personas/${name}/rooms/${BOT_USERNAME}/messages`, body);
  const incoming = async () => (await messages()).filter((m) => m.direction === "incoming");
  return {
    name,
    /** The identity account (0x-hex); bot-core keys peers by it. */
    account: persona.account,
    /** The same without the prefix, as the bridge's chat_id and the vault path spell it. */
    accountHex: persona.account.slice(2),
    devices: persona.devices,
    api,
    /** Open the chat with a welcome text and wait for the bot's accept. */
    async open(welcome) {
      const r = await api("POST", `/personas/${name}/requests`, { to: BOT_USERNAME, welcome });
      await waitFor(async () => (await api("GET", `/personas/${name}/requests`)).find((x) => x.requestId === r.requestId)?.status === "accepted", { label: "the bot's accept" });
      return r;
    },
    /** A text (or a reply quoting `replyTo`) on the device session; resolves with the row. */
    send: (text, { device = 1, replyTo = null } = {}) => post({ text, replyTo, device }),
    /** Raw message bytes into the batch: an undecodable message next to good ones. */
    sendRaw: (bytes, { device = 1 } = {}) => post({ raw: `0x${bytesToHex(bytes)}`, device }),
    /** A file through the sandbox's HOP node (the desktop's upload path), with an optional caption. */
    attach: (file, text = null, { device = 1 } = {}) => post({ file, text, device }),
    react: (messageId, emoji, { device = 1 } = {}) => post({ react: { messageId, emoji, add: true }, device }),
    call: ({ device = 1 } = {}) => post({ call: true, device }),
    messages,
    incoming,
    /** The first incoming row matching `pred`, as soon as it exists. */
    reply: (pred, { timeoutMs = 20_000, label = "a reply" } = {}) => waitFor(async () => (await incoming()).find(pred), { timeoutMs, label }),
    /** The bot ACKed the message: its row is `delivered`. */
    delivered: (messageId, { timeoutMs = 20_000 } = {}) => waitFor(async () => (await messages()).find((m) => m.messageId === messageId)?.status === "delivered", { timeoutMs, label: `the bot's ACK of ${messageId}` }),
    /** The row by id (any direction). */
    row: async (messageId) => (await messages()).find((m) => m.messageId === messageId) ?? null,
    /**
     * Spec 0013: the persona's device sends its capabilities (the desktop's
     * set by default), as a capable client does after the chat starts. Until
     * then the bot treats it as a baseline client (a phone). Resolves once the
     * bot stored the set.
     */
    async advertise(bot, capabilities = DESKTOP_CAPS, { device = 1 } = {}) {
      const before = bot.events.filter((e) => e.event === "BOT_RECEIVED_CAPABILITIES").length;
      await post({ raw: `0x${bytesToHex(remoteMessage(encodeOpaqueCapabilitiesMessage(capabilities)))}`, device });
      await waitFor(() => bot.events.filter((e) => e.event === "BOT_RECEIVED_CAPABILITIES").length > before, { label: "the bot stored the capabilities" });
    },
    /** The persona never ACKs the bot again: the node drops every ACK its device would send (a peer that never fetches). */
    async neverAck() {
      for (const channel of [`session ${name}#1→${BOT_USERNAME} /response`, `identity ${name}→${BOT_USERNAME} /response`]) {
        await api("POST", "/faults", { kind: "drop", from: name, channel, count: null });
      }
    },
  };
}

// The codec's opaque form is SCALE bytes (compact length + remote message);
// sendRaw takes the remote message itself, as the SDK adds the length.
const remoteMessage = (opaque) => opaque.subarray([1, 2, 4][opaque[0] & 3]);
// A capable client's set (spec 0013): every base kind, every extension kind
// 240-252, both FileVariants and dialects, both feature bits.
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const DESKTOP_CAPS = Object.freeze({
  kinds: [0, 1, 2, 3, 4, 5, ...range(7, 18), 20, 21, ...range(240, 252)],
  fileVariants: [0, 1], hopDialects: [0, 1], features: 3,
});

const tmpState = () => fs.mkdtempSync(path.join(os.tmpdir(), "pca-e2e-"));
const tmpFile = (dir, name, bytes) => { const file = path.join(dir, name); fs.writeFileSync(file, bytes); return file; };
const textOf = (m) => (typeof m.content.text === "string" ? m.content.text : "");

// Every test is self-contained (own sandbox, own bot process, own state
// dir, OS-assigned ports), and the suite is sleep-dominated — so run them
// concurrently. 8 keeps the process count tame.
describe("transport e2e", { concurrency: 8 }, () => {

  // Phase 1 (statement budget): a Polkadot mainnet lite person's allowance.
  // Three peers never ACK (their replies must stay on the node for a day);
  // six more chat. One peer takes up to four of the bot's statements, so the
  // node must evict — and only statements no peer still needs may go.
  test("a mainnet-size allowance (15 statements, 51,200 bytes): nine peers, no reply pushed out", async () => {
    const node = await startSandbox();
    Object.assign(node.daemon.node.limits, { maxCountPerAccount: 15, maxSizePerAccount: 51_200 });
    node.daemon.node.serveAllowance = true;
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir });
    try {
      await bot.waitFor((e) => e.event === "BOT_STATEMENT_ALLOWANCE" && e.maxCount === 15 && e.maxSize === 51_200, { label: "the allowance read" });
      const unackedReplies = [];
      for (let i = 0; i < 3; i += 1) {
        const quiet = await startPersona(node, { name: `quiet${i}` });
        await quiet.open(`quiet ${i}`);
        await quiet.reply((m) => textOf(m) === `Echo: quiet ${i}`, { label: `echo of quiet ${i}` });
        await quiet.neverAck(); // from here the bot's replies stay unACKed
        const before = new Set(node.daemon.node.list({ signer: BOT_ACCOUNT }).map((x) => x.hex));
        await quiet.send(`unacked ${i}`);
        await quiet.reply((m) => textOf(m) === `Echo: unacked ${i}`, { label: `echo of unacked ${i}` });
        // The bot's new statements now: its ACK and its reply. The reply is
        // the larger; a refresh re-submits the same data.
        const added = node.daemon.node.list({ signer: BOT_ACCOUNT }).filter((x) => !before.has(x.hex));
        unackedReplies.push(added.sort((x, y) => y.data.length - x.data.length)[0].data);
      }
      const talkers = [];
      for (let i = 0; i < 6; i += 1) {
        const p = await startPersona(node, { name: `talk${i}` });
        await p.open(`hi ${i}`);
        await p.reply((m) => textOf(m) === `Echo: hi ${i}`, { label: `echo of hi ${i}` });
        talkers.push(p);
      }
      for (const [i, p] of talkers.entries()) {
        await p.send(`more ${i}`);
        await p.reply((m) => textOf(m) === `Echo: more ${i}`, { timeoutMs: 40_000, label: `echo of more ${i}` });
      }
      const own = node.daemon.node.list({ signer: BOT_ACCOUNT });
      assert.ok(own.length <= 15, `bot holds ${own.length} statements`);
      // On the node itself: every reply a quiet peer has not ACKed is still there.
      const held = new Set(own.map((x) => x.data));
      assert.deepEqual(unackedReplies.map((d) => held.has(d)), [true, true, true], "the unACKed replies are still on the node");
      const evictedOnNode = node.daemon.node.history({ signer: BOT_ACCOUNT }).filter((h) => h.reason === "evicted");
      assert.ok(evictedOnNode.length > 0, "the allowance was really under pressure");
      assert.ok(bot.events.some((e) => e.event === "BOT_STATEMENT_REFRESHED"), "protected statements were moved out of the way");
      const lost = bot.events.filter((e) => e.event === "BOT_STATEMENT_EVICTED" && e.kind !== "ack");
      assert.deepEqual(lost, [], "no unACKed reply or opener was pushed out");
      assert.equal(bot.events.filter((e) => e.event === "BOT_OUTBOUND_SUBMIT_FAILED").length, 0);
    } catch (e) {
      const interesting = /STATEMENT|OUTBOUND|ACK|ACCEPT|OPENER|REQUEST|FAILED|ERROR/;
      console.error("BOT EVENTS", JSON.stringify(bot.events.filter((x) => interesting.test(x.event)).slice(-60)));
      throw e;
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("public built-in direct brains start without an allowlist", async () => {
    const node = await startSandbox();
    const bots = [];
    const stateDirs = [];
    try {
      for (const brain of ["codex", "opencode"]) {
        const stateDir = tmpState();
        stateDirs.push(stateDir);
        const bot = await startBot({
          endpoint: node.url, apiUrl: node.apiUrl,
          stateDir,
          extraEnv: {
            BOT_SUBSCRIBE: "0",
            BOT_BRAIN: brain,
            BOT_ALLOWED_PEERS: "",
            BOT_AI_CMD: "",
            BOT_AI_ARGS: "",
            BOT_AI_ALLOWED_MODELS: "",
            BOT_AI_MODEL_SWITCHING: "locked",
            BOT_AI_TOOL_CAPABILITIES: "",
            BOT_AI_TOOL_SCOPE: "workspace",
          },
        });
        bots.push(bot);
        assert.ok(bot.bridgePort > 0, `${brain} public direct bot did not start its bridge`);
      }
    } finally {
      await Promise.all(bots.map((bot) => bot.stop()));
      await node.close();
      for (const stateDir of stateDirs) fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // The transport matrix runs the same scenarios in both ingress modes.
  for (const [mode, extraEnv] of [
    ["poll", { BOT_SUBSCRIBE: "0" }],
    ["subscribe", { BOT_SUBSCRIBE: "1" }],
  ]) {
    test(`round trip with poison batches (${mode})`, async () => {
      const node = await startSandbox();
      const stateDir = tmpState();
      const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
      try {
        // In subscribe mode the sweep only runs every 30s, so replies inside
        // the waits below can only have arrived by subscription — but assert
        // the mode explicitly too.
        if (extraEnv.BOT_SUBSCRIBE === "1") await bot.waitFor((e) => e.event === "BOT_SUBSCRIBED", { label: "BOT_SUBSCRIBED" });
        const alice = await startPersona(node);
        await alice.open("hello opener");
        await alice.reply((m) => textOf(m) === "Echo: hello opener", { label: "the opener's echo" });
        // Every follow-up rides the device session with an undecodable
        // message in front of it (the device client's poison), and must be
        // answered and ACKed despite it.
        for (const text of ["follow-one", "follow-two"]) {
          await alice.sendRaw(poisonMessage());
          const sent = await alice.send(text);
          await alice.reply((m) => textOf(m) === `Echo: ${text}`, { label: `echo of ${text}` });
        }
        assert.ok(bot.events.filter((e) => e.event === "BOT_UNDECODABLE_MESSAGES").length >= 1, "the poison was seen and skipped");
        assert.deepEqual(bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").map((e) => e.chars), ["follow-one".length, "follow-two".length]);
        if (extraEnv.BOT_SUBSCRIBE === "1") {
          // The startup heartbeat has fired by now; a malformed heartbeat would
          // show up as a submit failure and a recovery loop.
          const hbFailures = bot.events.filter((e) => e.event === "BOT_STATEMENT_INGRESS_HEARTBEAT_SUBMIT_FAILED");
          assert.deepEqual(hbFailures, [], "heartbeat submissions failed");
        }
      } finally {
        await bot.stop();
        await node.close();
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });

    test(`restart survival: session + dedup persist (${mode})`, async () => {
      const node = await startSandbox();
      const stateDir = tmpState();
      let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
      try {
        const alice = await startPersona(node);
        await alice.open("restart opener");
        const before = await alice.send("before-restart");
        await alice.reply((m) => textOf(m) === "Echo: before-restart");
        await alice.delivered(before.messageId);
        await bot.stop(); // SIGTERM: flushes state, removes pidfile

        const beforeRestart = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
        assert.equal(beforeRestart.v, 3);
        assert.match(beforeRestart.devicePrivateKeyHex, /^[0-9a-f]{64}$/);
        assert.match(beforeRestart.peers[0].identifierKeyHex, /^[0-9a-f]{64}$/);
        assert.ok(beforeRestart.peers[0].devices.every((device) => /^[0-9a-f]{64}$/.test(device.e)));
        assert.equal(beforeRestart.peers[0].devices[0].s, alice.devices[0].account.slice(2), "the roster holds the persona's DEVICE account, not its identity account");

        bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
        const restored = await bot.waitFor((e) => e.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
        assert.equal(restored.peers, 1);
        const afterRestart = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
        assert.equal(afterRestart.devicePrivateKeyHex, beforeRestart.devicePrivateKeyHex);
        // Old statements are still in the store; none may be re-answered.
        const after = await alice.send("after-restart");
        await alice.reply((m) => textOf(m) === "Echo: after-restart");
        await alice.delivered(after.messageId);
        const received = bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT");
        assert.deepEqual(received.map((e) => e.chars), ["after-restart".length], `re-answered old messages: ${JSON.stringify(received)}`);
        assert.equal((await alice.incoming()).filter((m) => textOf(m) === "Echo: before-restart").length, 1, "the old answer was not sent again");
      } finally {
        await bot.stop();
        await node.close();
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });

    test(`attachment download, reply quotes, reaction, call decline (${mode})`, async () => {
      const node = await startSandbox();
      const stateDir = tmpState();
      const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
      try {
        if (extraEnv.BOT_SUBSCRIBE === "1") await bot.waitFor((e) => e.event === "BOT_SUBSCRIBED", { label: "BOT_SUBSCRIBED" });
        const alice = await startPersona(node);
        await alice.open("rich opener");
        const opener = await alice.reply((m) => textOf(m) === "Echo: rich opener");
        // The follow-up arrives as a quote of the bot's previous message.
        const quoted = await alice.send("quoted follow", { replyTo: opener.messageId });
        await alice.reply((m) => textOf(m) === "Echo: quoted follow");
        await alice.delivered(quoted.messageId);
        const reply = bot.events.find((e) => e.event === "BOT_RECEIVED_TEXT" && e.kind === "reply");
        assert.ok(reply, "no reply-kind message observed");
        // A photo with a caption: uploaded through the sandbox's HOP node,
        // the caption came through as the message text and was echoed after
        // the download; the photo landed byte-exact in the media store.
        const photo = tmpFile(stateDir, "photo.png", PNG);
        const sent = await alice.attach(photo, "look at this");
        const [ref] = sent.content.attachments;
        await alice.reply((m) => textOf(m) === "Echo: look at this");
        const downloaded = await bot.waitFor((e) => e.event === "BOT_MEDIA_DOWNLOADED", { label: "BOT_MEDIA_DOWNLOADED" });
        assert.deepEqual([downloaded.mime, downloaded.bytes], ["image/png", PNG.length]);
        const stored = fs.readFileSync(path.join(stateDir, "media", `${ref.identifier.slice(2)}.png`));
        assert.equal(Buffer.compare(stored, PNG), 0, "stored media differs from the uploaded photo");
        const received = bot.events.find((e) => e.event === "BOT_RECEIVED_TEXT" && e.kind === "richText");
        assert.deepEqual([received.chars, received.attachments], ["look at this".length, 1]);
        // The reaction was recorded but never answered.
        const last = (await alice.incoming()).at(-1);
        await alice.react(last.messageId, "🔥");
        const reaction = await bot.waitFor((e) => e.event === "BOT_RECEIVED_REACTION", { label: "BOT_RECEIVED_REACTION" });
        assert.deepEqual([reaction.emoji, reaction.target], ["🔥", last.messageId]);
        // A call offer is ACKed and declined; the persona sees the decline under its offer.
        const offer = await alice.call();
        const declined = await bot.waitFor((e) => e.event === "BOT_CALL_DECLINED", { label: "BOT_CALL_DECLINED" });
        assert.equal(declined.offerId, offer.messageId);
        await waitFor(async () => (await alice.messages()).some((m) => m.messageId === `call-closed:${offer.messageId}`), { label: "the decline under the offer" });
        await alice.delivered(offer.messageId);
        // Exactly the three Echo replies (opener, follow-up, photo) went out.
        assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_TEXT").length, 3, "unexpected extra replies (reaction or call answered?)");
        assert.ok(!JSON.stringify(bot.events).match(/ticket/i), "the claim ticket never reaches the log");
      } finally {
        await bot.stop();
        await node.close();
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });

    test(`owed reply survives kill -9 mid-brain (${mode})`, async () => {
      const node = await startSandbox();
      const stateDir = tmpState();
      const slowBrain = {
        ...extraEnv,
        BOT_BRAIN: "claude", // engine parser; the CLI itself is the mock sh below
        BOT_AI_CMD: "sh",
        BOT_AI_ARGS: JSON.stringify(["-c", "sleep 3; printf '{\"type\":\"result\",\"result\":\"recovered-answer\"}\\n'"]),
        BOT_THINKING_TEXT: "", // keep the send log unambiguous
      };
      let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
      try {
        const alice = await startPersona(node);
        await alice.open("owed opener");
        await alice.reply((m) => textOf(m).startsWith("recovered-answer"));

        // Send a follow-up, kill the bot the moment it's ACKed but before the
        // 3s brain finishes — the reply now exists only in the owed journal.
        const crash = await alice.send("crash question");
        await bot.waitFor((e) => e.event === "BOT_RECEIVED_TEXT" && e.chars === "crash question".length, { label: "crash question received" });
        await alice.delivered(crash.messageId);
        await bot.stop("SIGKILL");

        const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
        assert.equal(state.owed?.some((o) => o.t === "crash question"), true, "owed journal missing the question");
        assert.equal((await alice.incoming()).length, 1, "the kill landed before the answer");

        bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
        const restored = await bot.waitFor((e) => e.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
        assert.equal(restored.owed >= 1, true, `expected owed >= 1, got ${restored.owed}`);
        await bot.waitFor((e) => e.event === "BOT_SENT_TEXT", { label: "owed reply sent", timeoutMs: 20_000 });
        // The reply reached the persona: the journal, not a resend, brought the question back.
        await waitFor(async () => (await alice.incoming()).filter((m) => textOf(m).startsWith("recovered-answer")).length === 2, { label: "the owed answer" });
        assert.equal(bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").length, 0, "the old statements were not re-received as new messages");
      } finally {
        await bot.stop();
        await node.close();
        fs.rmSync(stateDir, { recursive: true, force: true });
      }
    });
  }

  test("v2 P-256 session keys are reset while key-independent state survives", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const peerHex = "ab".repeat(32);
    fs.writeFileSync(path.join(stateDir, "session-state.json"), JSON.stringify({
      v: 2,
      peers: [{
        peerHex,
        identifierKeyHex: `04${"11".repeat(64)}`,
        devices: [{ s: peerHex, e: `04${"22".repeat(64)}` }],
      }],
      seen: ["keep-this-dedup-marker"],
      owed: [{ id: "old", p: peerHex, t: "cannot decrypt", r: "old-request" }],
      pendingOpenerAcks: ["old"],
      greeted: [peerHex],
    }), { mode: 0o600 });
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const reset = await bot.waitFor((event) => event.event === "BOT_STATE_KEYS_RESET", { label: "BOT_STATE_KEYS_RESET" });
      assert.equal(reset.version, 2);
      assert.equal(reset.peers, 1);
      const restored = await bot.waitFor((event) => event.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
      assert.equal(restored.peers, 0);
      assert.equal(restored.seen, 1);
      assert.equal(restored.owed, 0);
      const migrated = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(migrated.v, 3);
      assert.match(migrated.devicePrivateKeyHex, /^[0-9a-f]{64}$/);
      assert.deepEqual(migrated.peers, []);
      assert.deepEqual(migrated.seen, ["keep-this-dedup-marker"]);
      assert.deepEqual(migrated.owed, []);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Live 2026-09-24: a fresh signup's chat requests reached every bot before
  // its identifier key was visible, and every bot dropped them for good. A
  // directory proxy hides the persona's key for its first `hideFor` lookups
  // (a registration not yet visible to the bot's node).
  const hidingDirectory = async (apiUrl, account, hideFor) => {
    let lookups = 0;
    const server = http.createServer(async (req, res) => {
      if (req.url === `/api/consumers/${account}` && ++lookups <= hideFor) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "not visible yet" }));
      }
      const upstream = await fetch(`${apiUrl}${req.url}`, { method: req.method });
      res.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${server.address().port}`, lookups: () => lookups, close: () => new Promise((resolve) => server.close(resolve)) };
  };

  test("a request whose sender's key appears after two retries is accepted and answered", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const alice = await startPersona(node);
    // The first lookup and two retries (5 s, 10 s later) miss; the third finds it.
    const proxy = await hidingDirectory(node.apiUrl, alice.account, 3);
    const bot = await startBot({ endpoint: node.url, apiUrl: proxy.url, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      await alice.api("POST", `/personas/${alice.name}/requests`, { to: BOT_USERNAME, welcome: "hello late key" });
      const waiting = await bot.waitFor((e) => e.event === "BOT_OPENER_WAITING_IDENTIFIER", { label: "BOT_OPENER_WAITING_IDENTIFIER" });
      assert.equal(waiting.from, alice.accountHex);
      const found = await bot.waitFor((e) => e.event === "BOT_OPENER_IDENTIFIER_FOUND", { timeoutMs: 60_000, label: "BOT_OPENER_IDENTIFIER_FOUND" });
      assert.equal(found.attempts, 3);
      await alice.reply((m) => textOf(m) === "Echo: hello late key", { timeoutMs: 30_000, label: "the answer to the held request" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_OPENER_WAITING_IDENTIFIER").length, 1, "the wait is logged once, not on every sweep");
      assert.ok(!bot.events.some((e) => e.event === "BOT_OPENER_NO_IDENTIFIER"), "never dropped");
    } finally {
      await bot.stop();
      await proxy.close();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("a request whose sender's key never appears is dropped when the window closes", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const alice = await startPersona(node);
    const proxy = await hidingDirectory(node.apiUrl, alice.account, Infinity);
    const bot = await startBot({ endpoint: node.url, apiUrl: proxy.url, stateDir, extraEnv: { BOT_SUBSCRIBE: "0", BOT_IDENTIFIER_RETRY_MS: "6000" } });
    try {
      await alice.api("POST", `/personas/${alice.name}/requests`, { to: BOT_USERNAME, welcome: "never registered" });
      await bot.waitFor((e) => e.event === "BOT_OPENER_WAITING_IDENTIFIER", { label: "BOT_OPENER_WAITING_IDENTIFIER" });
      const dropped = await bot.waitFor((e) => e.event === "BOT_OPENER_NO_IDENTIFIER", { timeoutMs: 20_000, label: "BOT_OPENER_NO_IDENTIFIER" });
      assert.equal(dropped.from, alice.accountHex);
      assert.equal(dropped.attempts, 2, "a retry at 5 s and a last one when the 6 s window closes");
      const lookupsAtDrop = proxy.lookups();
      await sleep(2_000); // a few sweeps: the dropped request is not looked up again
      assert.equal(proxy.lookups(), lookupsAtDrop);
      assert.equal(bot.events.filter((e) => e.event === "BOT_OPENER_NO_IDENTIFIER").length, 1);
      assert.deepEqual(await alice.incoming(), [], "no reply to a sender without a key");
    } finally {
      await bot.stop();
      await proxy.close();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("legacy on-chain P-256 containers are rejected with a clear event", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const peerHex = "ab".repeat(32);
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0",
        BOT_PEER_IDENTIFIER_KEYS: `${peerHex}=04${"11".repeat(64)}`,
      },
    });
    try {
      const rejected = await bot.waitFor(
        (event) => event.event === "BOT_PEER_KEY_UNSUPPORTED",
        { label: "BOT_PEER_KEY_UNSUPPORTED" },
      );
      assert.equal(rejected.peer, peerHex);
      assert.equal(rejected.reason, "unsupported_type");
      assert.equal(rejected.type, 4);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("removing an allowlisted peer drops its restored session", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const alice = await startPersona(node);
    let bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: { BOT_SUBSCRIBE: "0", BOT_ALLOWED_PEERS: alice.accountHex },
    });
    try {
      await alice.open("allowlisted opener");
      const before = await alice.send("before removal");
      await alice.reply((m) => textOf(m) === "Echo: before removal");
      await alice.delivered(before.messageId);
      await bot.stop();

      bot = await startBot({
        endpoint: node.url, apiUrl: node.apiUrl,
        stateDir,
        extraEnv: { BOT_SUBSCRIBE: "0", BOT_ALLOWED_PEERS: "ff".repeat(32) },
      });
      const restored = await bot.waitFor((e) => e.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
      assert.equal(restored.peers, 0);
      assert.equal(restored.unauthorized, 1);
      assert.ok(bot.events.some((e) => e.event === "BOT_STATE_PEER_UNAUTHORIZED"));
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("graceful shutdown preserves an in-flight direct-agent turn", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const slowBrain = {
      BOT_SUBSCRIBE: "0",
      BOT_BRAIN: "claude",
      BOT_AI_CMD: "sh",
      BOT_AI_ARGS: JSON.stringify(["-c", "sleep 3; printf '{\"type\":\"result\",\"result\":\"graceful-recovered\"}\\n'"]),
      BOT_THINKING_TEXT: "",
    };
    let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
    try {
      const alice = await startPersona(node);
      await alice.open("graceful opener");
      await alice.reply((m) => textOf(m).startsWith("graceful-recovered"));

      const question = await alice.send("graceful question");
      await bot.waitFor(
        (event) => event.event === "BOT_RECEIVED_TEXT" && event.chars === "graceful question".length,
        { label: "graceful question received" },
      );
      await alice.delivered(question.messageId);
      await bot.stop("SIGTERM");

      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(state.owed?.some((owed) => owed.t === "graceful question"), true, "graceful shutdown lost owed work");

      bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
      const restored = await bot.waitFor((event) => event.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
      assert.equal(restored.owed >= 1, true, `expected owed >= 1, got ${restored.owed}`);
      await bot.waitFor((event) => event.event === "BOT_SENT_TEXT", { label: "recovered direct reply", timeoutMs: 20_000 });
      await waitFor(async () => (await alice.incoming()).filter((m) => textOf(m).startsWith("graceful-recovered")).length === 2, { label: "the recovered answer" });
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("bridge surface: /inbound shape, /media, reply/edit/react, events", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      // Thinking placeholder disabled: this test exercises the raw bridge
      // contract; the live-reply lifecycle has its own dedicated test.
      extraEnv: { BOT_SUBSCRIBE: "0", BOT_BRAIN: "bridge", BOT_THINKING_TEXT: "" },
    });
    const base = `http://127.0.0.1:${bot.bridgePort}`;
    const authHeaders = { authorization: `Bearer ${bot.bridgeToken}` };
    const post = (route, body) => fetch(`${base}${route}`, {
      method: "POST", headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify(body),
    }).then((r) => r.json());
    // Lease /inbound into one shared list, acknowledging each item after this
    // test harness has accepted it so sibling predicates never lose work.
    const received = [];
    const pump = async (pred, { events = false, timeoutMs = 30_000, label = "inbound item" } = {}) => {
      const until = Date.now() + timeoutMs;
      while (Date.now() < until) {
        const hit = received.find(pred);
        if (hit) return hit;
        const items = await fetch(`${base}/inbound?wait=2${events ? "&events=1" : ""}`, { headers: authHeaders }).then((r) => r.json());
        for (const item of items) {
          if (!item.delivery_id) continue;
          const ack = await post("/inbound/ack", { delivery_id: item.delivery_id, lease_id: item.lease_id });
          assert.equal(ack.success, true, JSON.stringify(ack));
        }
        received.push(...items);
      }
      throw new Error(`timed out waiting for ${label}; got ${JSON.stringify(received)}`);
    };
    try {
      const unauthorized = await fetch(`${base}/health`);
      assert.equal(unauthorized.status, 401, "bridge must reject unauthenticated local clients");
      const alice = await startPersona(node);
      await alice.open("bridge opener");
      // Opener arrives over the bridge; answer it as a quote.
      const opener = await pump((i) => i.text === "bridge opener", { label: "opener" });
      assert.match(opener.delivery_id, /^[0-9A-F-]{36}$/);
      assert.match(opener.lease_id, /^[0-9A-F-]{36}$/);
      assert.equal(opener.chat_id, alice.accountHex, "chat_id is the peer's identity account");
      assert.match(opener.context, /You are `e2etest\.00`/);
      assert.match(opener.context, /transport: polkadot-app/);
      assert.match(opener.context, /Chat commands: \/help—list these commands/);
      const sent = await post("/send", { chat_id: opener.chat_id, text: "seen it", reply_to: opener.message_id });
      assert.equal(sent.success, true, JSON.stringify(sent));
      assert.match(sent.message_id, /^[0-9A-F-]{36}$/, "expected a real envelope UUID");
      const seen = await alice.reply((m) => textOf(m) === "seen it");
      assert.deepEqual([seen.content.type, seen.content.messageId], ["reply", opener.message_id], "the quote names the opener");

      // The caption-less photo: synthesized text, attachment metadata without the
      // claim ticket, bytes served at /media.
      const photo = tmpFile(stateDir, "photo.png", PNG);
      const attached = await alice.attach(photo);
      const photoItem = await pump((i) => i.attachments?.length > 0, { label: "photo item" });
      assert.equal(photoItem.kind, "richText");
      assert.match(photoItem.text, /\[photo, image\/png/);
      const [att] = photoItem.attachments;
      assert.equal(att.downloaded, true, JSON.stringify(att));
      assert.equal(att.url, `/media/${attached.content.attachments[0].identifier.slice(2)}`);
      assert.equal(att.mime, "image/png");
      assert.deepEqual([att.width, att.height, att.kind], [1, 1, "image"]);
      assert.equal(Object.keys(att).some((k) => /ticket|ct/i.test(k)), false, "claim ticket leaked across the bridge");
      const served = Buffer.from(await fetch(`${base}${att.url}`, { headers: authHeaders }).then((r) => r.arrayBuffer()));
      assert.equal(Buffer.compare(served, PNG), 0, "served media differs from the uploaded photo");

      // Edit the earlier reply in place, then check the send path recorded it
      // and the persona applied it. (edit_of is throttled/coalesced through
      // the live outbox, so the actual submit is asynchronous.)
      const edited = await post("/send", { chat_id: opener.chat_id, text: "seen it (edited)", edit_of: sent.message_id });
      assert.equal(edited.success, true, JSON.stringify(edited));
      await bot.waitFor((e) => e.event === "BOT_SENT_TEXT" && e.editOf === sent.message_id, { label: "edit submitted" });
      await waitFor(async () => (await alice.row(sent.message_id))?.editedAt != null, { label: "the edit applied on the persona" });
      assert.equal(textOf(await alice.row(sent.message_id)), "seen it (edited)");
      const both = await post("/send", { chat_id: opener.chat_id, text: "x", reply_to: "a", edit_of: "b" });
      assert.equal(both.success, false, "reply_to+edit_of must be rejected");

      // Second round: the bot answers "ping", the persona reacts to that
      // reply, and the reaction surfaces only on the events=1 poller.
      await alice.send("ping");
      const ping = await pump((i) => i.text === "ping", { label: "ping" });
      const pong = await post("/send", { chat_id: ping.chat_id, text: "pong" });
      assert.equal(pong.success, true);
      await alice.reply((m) => m.messageId === pong.message_id, { label: "pong on the persona" });
      await alice.react(pong.message_id, "💯");
      const reactionEvent = await pump((i) => i.kind === "reaction", { events: true, label: "reaction event" });
      assert.equal(reactionEvent.emoji, "💯");
      assert.equal(reactionEvent.target_message_id, pong.message_id, "reaction targets the bot's pong");
      // Outbound reaction route.
      const reacted = await post("/react", { chat_id: ping.chat_id, message_id: ping.message_id, emoji: "👀" });
      assert.equal(reacted.success, true, JSON.stringify(reacted));
      await bot.waitFor((e) => e.event === "BOT_SENT_REACTION", { label: "BOT_SENT_REACTION" });
      await waitFor(async () => (await alice.row(ping.message_id))?.reactions.some((r) => r.emoji === "👀" && r.by === "peer"), { label: "the bot's reaction on the persona's row" });
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("/file put saves a same-message attachment in the durable peer vault", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bytes = Buffer.from("durable client attachment\n");
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: { BOT_SUBSCRIBE: "0" },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("file vault opener");
      const spec = tmpFile(stateDir, "spec.txt", bytes);
      const put = await alice.attach(spec, "/file put incoming/spec.txt");
      const confirm = await alice.reply((m) => textOf(m).startsWith("Saved incoming/spec.txt"), { label: "the file command's reply" });
      assert.match(textOf(confirm), /Saved incoming\/spec\.txt/);
      await alice.delivered(put.messageId);
      assert.ok((await alice.incoming()).every((m) => !textOf(m).startsWith("Echo: /file put")), "file commands must not be passed to the brain");

      const saved = await bot.waitFor(
        (event) => event.event === "BOT_FILE_SAVED" && event.path === "incoming/spec.txt",
        { label: "BOT_FILE_SAVED" },
      );
      assert.equal(saved.peer, alice.accountHex);
      assert.equal(saved.bytes, bytes.length);
      const vaultPath = path.join(stateDir, "files", "peers", alice.accountHex, "incoming", "spec.txt");
      assert.equal(Buffer.compare(fs.readFileSync(vaultPath), bytes), 0, "durable vault bytes differ from the attachment");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("bridge /files uploads, lists, retrieves, and sends a vault file", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0",
        BOT_HOP_UPLOAD_NODE: node.hopUrl,
      },
    });
    const base = `http://127.0.0.1:${bot.bridgePort}`;
    const authHeaders = { authorization: `Bearer ${bot.bridgeToken}` };
    const vaultPath = "exports/bridge-note.txt";
    const payload = Buffer.from("bridge durable payload\n");
    try {
      // Establish the encrypted device session before bridge-driven file delivery.
      const alice = await startPersona(node);
      await alice.open("bridge file opener");
      const warm = await alice.send("bridge file warmup");
      await alice.reply((m) => textOf(m) === "Echo: bridge file warmup");
      await alice.delivered(warm.messageId);

      const putResponse = await fetch(`${base}/files/${alice.accountHex}/${vaultPath}`, {
        method: "PUT",
        headers: { ...authHeaders, "content-type": "text/plain; charset=utf-8" },
        body: payload,
      });
      assert.equal(putResponse.status, 201);
      const put = await putResponse.json();
      assert.deepEqual(put, {
        success: true,
        path: vaultPath,
        mime: "text/plain",
        size: payload.length,
      });

      const listResponse = await fetch(`${base}/files/${alice.accountHex}?prefix=exports`, { headers: authHeaders });
      assert.equal(listResponse.status, 200);
      const listed = await listResponse.json();
      assert.equal(listed.success, true);
      assert.equal(listed.files.length, 1);
      assert.equal(listed.files[0].path, vaultPath);
      assert.equal(listed.files[0].mime, "text/plain");
      assert.equal(listed.files[0].size, payload.length);
      assert.equal(Object.hasOwn(listed.files[0], "peer"), false, "bridge listing must not expose a peer namespace field");

      const getResponse = await fetch(`${base}/files/${alice.accountHex}/${vaultPath}`, { headers: authHeaders });
      assert.equal(getResponse.status, 200);
      assert.match(getResponse.headers.get("content-type") ?? "", /^text\/plain/);
      const fetched = Buffer.from(await getResponse.arrayBuffer());
      assert.equal(Buffer.compare(fetched, payload), 0, "bridge GET returned different durable-file bytes");

      const sendResponse = await fetch(`${base}/send`, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: alice.accountHex,
          text: "Bridge file delivery",
          file_path: vaultPath,
        }),
      });
      assert.equal(sendResponse.status, 200);
      const sent = await sendResponse.json();
      assert.equal(sent.success, true, JSON.stringify(sent));
      assert.match(sent.message_id, /^[0-9A-F-]{36}$/);
      await bot.waitFor((event) => event.event === "BOT_SENT_FILE", { label: "BOT_SENT_FILE" });
      const hop = node.daemon.hop;
      // A baseline peer (a phone): HOP in the phones' dialect, where a small
      // file sits inline in the root entry.
      assert.equal(hop.submissions.length, 1, "a small file is one entry: the phones' envelope holds it inline");
      assert.ok(hop.submissions.every((submission) => submission.signer === `0x${BOT_BULLETIN_ACCOUNT}`), "outbound HOP upload used the wrong signer");

      // The persona receives the rich text with the caption, claims the
      // one-shot entries and holds the bytes.
      const delivered = await alice.reply((m) => m.messageId === sent.message_id, { label: "the file message on the persona" });
      assert.deepEqual([delivered.content.type, delivered.content.text], ["richText", "Bridge file delivery"]);
      const claimed = await waitFor(async () => { const m = await alice.row(sent.message_id); return m?.content.attachments[0].status === "claimed" ? m : null; }, { label: "the persona's claim" });
      const [a] = claimed.content.attachments;
      assert.deepEqual([a.kind, a.mimeType, a.fileSize, a.claimedBy], ["general", "text/plain", payload.length, 1]);
      const held = Buffer.from(await fetch(`${node.apiUrl}/api/personas/alice/media/${a.mediaId}`).then((r) => r.arrayBuffer()));
      assert.equal(Buffer.compare(held, payload), 0, "the persona holds the vault file byte-exact");
      assert.ok(hop.list().every((e) => e.claims === 1 && e.acked), "each pool entry claimed once and acked");
      const sentFile = bot.events.find((e) => e.event === "BOT_SENT_FILE");
      assert.equal(sentFile.rail, "hop");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("bridge leases renew long work and reject stale acknowledgements", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: { BOT_SUBSCRIBE: "0", BOT_BRAIN: "bridge", BOT_THINKING_TEXT: "", BOT_BRIDGE_LEASE_MS: "1000" },
    });
    const base = `http://127.0.0.1:${bot.bridgePort}`;
    const headers = { authorization: `Bearer ${bot.bridgeToken}`, "content-type": "application/json" };
    const post = async (route, body) => {
      const response = await fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    };
    const inbound = async () => {
      const response = await fetch(`${base}/inbound?wait=2&limit=1`, { headers: { authorization: `Bearer ${bot.bridgeToken}` } });
      return response.json();
    };
    try {
      const alice = await startPersona(node);
      await alice.open("lease question");
      let first = null;
      for (let attempt = 0; attempt < 10 && !first; attempt += 1) {
        const items = await inbound();
        first = items.find((item) => item.text === "lease question") ?? null;
      }
      assert.ok(first, "expected bridge delivery");
      assert.equal(first.lease_ms, 1000);
      const renewed = await post("/inbound/renew", { delivery_id: first.delivery_id, lease_id: first.lease_id });
      assert.equal(renewed.status, 200);
      assert.equal(renewed.body.renewed, 1);

      await sleep(1_100);
      let second = null;
      for (let attempt = 0; attempt < 10 && !second; attempt += 1) {
        const items = await inbound();
        second = items.find((item) => item.delivery_id === first.delivery_id) ?? null;
      }
      assert.ok(second, "expired delivery should be re-leased");
      assert.notEqual(second.lease_id, first.lease_id);

      const stale = await post("/inbound/ack", { delivery_id: first.delivery_id, lease_id: first.lease_id });
      assert.equal(stale.status, 200);
      assert.equal(stale.body.acknowledged, 0, "stale lease must not settle the delivery");
      const secondRenew = await post("/inbound/renew", { delivery_id: second.delivery_id, lease_id: second.lease_id });
      assert.equal(secondRenew.status, 200);
      const sent = await post("/send", { chat_id: second.chat_id, text: "lease answer" });
      assert.equal(sent.status, 200);
      const settled = await post("/inbound/ack", { delivery_id: second.delivery_id, lease_id: second.lease_id });
      assert.equal(settled.status, 200);
      assert.equal(settled.body.acknowledged, 1);
      await alice.reply((m) => textOf(m) === "lease answer");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Shared env for the live-replies tests: a mock "agent CLI" that emits
  // claude-style stream-json (one tool event, then the result) slowly enough
  // for the placeholder + progress machinery to engage.
  const liveBrainEnv = {
    BOT_SUBSCRIBE: "0",
    BOT_BRAIN: "claude",
    BOT_AI_CMD: "sh",
    BOT_AI_ARGS: JSON.stringify(["-c",
      "sleep 3; printf '{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"name\":\"Bash\",\"input\":{\"command\":\"npm test\"}}]}}\\n'; sleep 4; printf '{\"type\":\"result\",\"result\":\"live final answer\"}\\n'"]),
    BOT_AI_STREAM: "1",
    BOT_THINKING_TEXT: "⏳ thinking…",
    BOT_THINKING_AFTER_MS: "1000",
    BOT_LIVE_EDIT_MIN_MS: "300",
    BOT_LIVE_HEARTBEAT_MS: "1500",
    BOT_LIVE_FINAL_ACK_WAIT_MS: "4000",
    // The no-ACK scenarios must not wait the production-length outbound grace
    // before the placeholder/final can take the channel slot.
    BOT_OUTBOUND_ACK_GRACE_MS: "2000",
    // These tests cover the placeholder path, which starts after 1 s only when
    // typing (spec 0005) is off; with typing on it waits 20 s.
    BOT_PROTOCOL_EXTENSIONS: "none",
  };
  // Every text a row ever showed, oldest first: the persona keeps the edit
  // history of a row, so progress frames that a later edit replaced are
  // still readable.
  const versions = (row) => [...(row.editHistory ?? []).map((e) => e.text), textOf(row)];

  test("live reply: placeholder becomes progress frames, then a status line; the answer is a new message", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: liveBrainEnv });
    try {
      // Two texts: the follow-up rides the device channel; both turns are
      // slow enough to get a placeholder.
      const alice = await startPersona(node);
      await alice.open("live question");
      // (The first answer carries the /help tip; the answer text is its first line.)
      const isAnswer = (m) => textOf(m).startsWith("live final answer");
      await alice.reply(isAnswer, { label: "the first answer", timeoutMs: 30_000 });
      const again = await alice.send("again please");
      await waitFor(async () => (await alice.incoming()).filter(isAnswer).length === 2, { label: "the second answer", timeoutMs: 30_000 });
      await alice.delivered(again.messageId);
      const placeholders = bot.events.filter((e) => e.event === "BOT_LIVE_PLACEHOLDER").map((e) => e.messageId);
      assert.ok(placeholders.length >= 1, "no live placeholder was posted");
      // The placeholder bubble was seen with its id, then edited in place:
      // the same row, its history holding the progress frames.
      const bubble = await alice.row(placeholders[0]);
      assert.ok(bubble, "the placeholder row exists on the persona");
      const frames = versions(bubble);
      assert.equal(frames[0], "⏳ thinking…", `placeholder not seen first: ${JSON.stringify(frames)}`);
      assert.ok(frames.length >= 3, `expected progress + final edits, got ${JSON.stringify(frames)}`);
      // A progress frame carried the tool action line; the terminal edit is a
      // one-line status summary of what the turn cost, NOT the answer.
      assert.ok(frames.some((f) => /▸ \$ npm test/.test(f)), `no tool action frame: ${JSON.stringify(frames)}`);
      assert.match(frames.at(-1), /✓ Answered in \d+s/, "terminal status line missing");
      // The answer must arrive as a NEW bubble: an edit raises no phone
      // notification, so a user who locked their phone mid-turn would never
      // learn the answer landed.
      const answers = (await alice.incoming()).filter(isAnswer);
      assert.ok(answers.every((m) => m.editedAt == null && !placeholders.includes(m.messageId)), "the answer must be a new message, not an edit of the placeholder");
      // Two plain sends per turn: the placeholder, then the answer.
      const plainSends = bot.events.filter((e) => e.event === "BOT_SENT_TEXT" && !e.editOf);
      assert.equal(plainSends.length, placeholders.length * 2, `unexpected plain sends: ${JSON.stringify(plainSends)}`);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("live reply: a peer that never ACKs gets a plain final message", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: liveBrainEnv });
    try {
      // The persona opens the chat normally, then stops ACKing for good: the
      // node drops every ACK its device would send (a peer that never fetches).
      const alice = await startPersona(node);
      await alice.open("silent question");
      await alice.neverAck();
      await alice.send("still here");
      await bot.waitFor((e) => e.event === "BOT_LIVE_FALLBACK", { label: "BOT_LIVE_FALLBACK", timeoutMs: 40_000 });
      await waitFor(async () => (await alice.incoming()).some((m) => textOf(m).startsWith("live final answer")), { label: "a plain final", timeoutMs: 30_000 });
      const rows = await alice.incoming();
      assert.ok(rows.every((m) => m.editedAt == null), `no edits may reach a non-ACKing peer: ${JSON.stringify(rows.map(versions))}`);
      assert.ok(rows.filter((m) => textOf(m).startsWith("live final answer")).length >= 1, "plain final missing");
      // RFC-0003: the `deleted` extension is off here, so no deletion goes out.
      const fallback = bot.events.find((e) => e.event === "BOT_LIVE_FALLBACK");
      await bot.waitFor((e) => e.event === "BOT_DELETE_SKIPPED" && e.target === fallback.placeholder, { label: "the retraction skipped" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_DELETED").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("live reply: with the deleted extension on, the unfetched placeholder is retracted", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { ...liveBrainEnv, BOT_PROTOCOL_EXTENSIONS: "deleted" } });
    try {
      const alice = await startPersona(node);
      await alice.open("silent question");
      // Spec 0013: a deletion goes only to a peer that listed kind 21.
      await alice.advertise(bot);
      await alice.neverAck();
      await alice.send("still here");
      const fallback = await bot.waitFor((e) => e.event === "BOT_LIVE_FALLBACK", { label: "BOT_LIVE_FALLBACK", timeoutMs: 40_000 });
      await bot.waitFor((e) => e.event === "BOT_SENT_DELETED" && e.target === fallback.placeholder, { label: "the retraction", timeoutMs: 20_000 });
      assert.equal(bot.events.filter((e) => e.event === "BOT_DELETE_SKIPPED").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("live reply: a bridge plain send retires the placeholder to a status line", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0",
        BOT_BRAIN: "bridge",
        BOT_THINKING_TEXT: "⏳ thinking…",
        BOT_THINKING_AFTER_MS: "1000",
        BOT_LIVE_EDIT_MIN_MS: "300",
        BOT_LIVE_FINAL_ACK_WAIT_MS: "4000",
        BOT_PROTOCOL_EXTENSIONS: "none", // the placeholder path (typing off)
      },
    });
    const base = `http://127.0.0.1:${bot.bridgePort}`;
    const authHeaders = { authorization: `Bearer ${bot.bridgeToken}` };
    const post = (route, body) => fetch(`${base}${route}`, {
      method: "POST", headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify(body),
    }).then((r) => r.json());
    try {
      const alice = await startPersona(node);
      await alice.open("bridge live question");
      const item = await (async () => {
        const until = Date.now() + 20_000;
        while (Date.now() < until) {
          try {
            const items = await fetch(`${base}/inbound?wait=2`, { headers: authHeaders }).then((r) => r.json());
            const hit = items.find((i) => i.text === "bridge live question");
            if (hit) {
              const ack = await post("/inbound/ack", { delivery_id: hit.delivery_id, lease_id: hit.lease_id });
              assert.equal(ack.success, true, JSON.stringify(ack));
              return hit;
            }
          } catch { await sleep(250); }
        }
        throw new Error("inbound item never arrived");
      })();
      // Wait for the placeholder, then answer with a PLAIN send: the placeholder
      // retires to a status line and the answer becomes its own message, so the
      // harness gets back a NEW id rather than the placeholder's.
      const placeholder = await bot.waitFor((e) => e.event === "BOT_LIVE_PLACEHOLDER", { label: "BOT_LIVE_PLACEHOLDER" });
      const sent = await post("/send", { chat_id: item.chat_id, text: "answer from harness" });
      assert.equal(sent.success, true, JSON.stringify(sent));
      assert.notEqual(sent.message_id, placeholder.messageId, "the answer must not reuse the placeholder message");
      const status = await bot.waitFor((e) => e.event === "BOT_LIVE_STATUS", { label: "BOT_LIVE_STATUS" });
      assert.equal(status.messageId, placeholder.messageId, "the status line must land on the placeholder");
      // Follow-up streaming edit from the harness flows through the throttled lane.
      const revised = await post("/send", { chat_id: item.chat_id, text: "answer from harness (revised)", edit_of: sent.message_id });
      assert.equal(revised.success, true, JSON.stringify(revised));
      await bot.waitFor((e) => e.event === "BOT_SENT_TEXT" && e.editOf === sent.message_id && e.chars > 20, { label: "revised edit submitted", timeoutMs: 10_000 });
      // The placeholder carries the status line; the answer is its own bubble,
      // and the harness's follow-up edit lands on the answer, not the placeholder.
      await waitFor(async () => /^✓ /.test(textOf((await alice.row(placeholder.messageId)) ?? { content: {} })), { label: "the status line on the placeholder" });
      await waitFor(async () => textOf((await alice.row(sent.message_id)) ?? { content: {} }) === "answer from harness (revised)", { label: "the revised answer" });
      const answer = await alice.row(sent.message_id);
      assert.deepEqual(versions(answer), ["answer from harness", "answer from harness (revised)"], "the answer bubble, then its edit");
      assert.equal(versions(await alice.row(placeholder.messageId))[0], "⏳ thinking…");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("live reply: an unanswered placeholder resolves to a timeout note", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    // Bridge brain with NO harness attached: the answer never comes; the
    // placeholder must finalize itself instead of ticking forever.
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0",
        BOT_BRAIN: "bridge",
        BOT_THINKING_TEXT: "⏳ thinking…",
        BOT_THINKING_AFTER_MS: "1000",
        BOT_LIVE_EDIT_MIN_MS: "300",
        BOT_LIVE_TTL_MS: "4000",
        BOT_LIVE_TIMEOUT_TEXT: "timed out, resend please",
        BOT_PROTOCOL_EXTENSIONS: "none", // the placeholder path (typing off)
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("never answered");
      const placeholder = await bot.waitFor((e) => e.event === "BOT_LIVE_PLACEHOLDER", { label: "BOT_LIVE_PLACEHOLDER" });
      await bot.waitFor((e) => e.event === "BOT_LIVE_TTL_EXPIRED", { label: "BOT_LIVE_TTL_EXPIRED" });
      await waitFor(async () => textOf((await alice.row(placeholder.messageId)) ?? { content: {} }) === "timed out, resend please", { label: "the timeout note on the placeholder" });
      assert.equal(versions(await alice.row(placeholder.messageId))[0], "⏳ thinking…", "the note is an edit of the placeholder");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: session token is captured from the stream and persisted per peer", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh", BOT_THINKING_TEXT: "",
        // Emit a claude-style init (carries session_id) then the answer.
        BOT_AI_ARGS: JSON.stringify(["-c",
          "printf '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"SES-XYZ\"}\\n'; printf '{\"type\":\"result\",\"result\":\"hi\"}\\n'"]),
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("capture opener");
      await alice.reply((m) => textOf(m).startsWith("hi"));
      const again = await alice.send("again");
      await waitFor(async () => (await alice.incoming()).filter((m) => textOf(m).startsWith("hi")).length === 2, { label: "the second answer" });
      await alice.delivered(again.messageId);
      // The captured session id is persisted so the next turn resumes it.
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(state.agent?.engine, "custom");
      assert.ok(state.peers.some((p) => p.rs === "SES-XYZ"), `no peer carries the session token: ${JSON.stringify(state.peers)}`);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: /stop cancels a running turn and finalizes the placeholder", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        // A turn that never finishes on its own (until killed).
        BOT_AI_ARGS: JSON.stringify(["-c", "printf '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"S1\"}\\n'; sleep 120"]),
        BOT_THINKING_TEXT: "⏳ thinking…", BOT_THINKING_AFTER_MS: "1000", BOT_LIVE_EDIT_MIN_MS: "300",
        BOT_PROTOCOL_EXTENSIONS: "none", // the placeholder path (typing off)
      },
    });
    try {
      // First message starts the long turn; "/stop" arrives as a device follow-up
      // while it runs and must cancel it (bypassing the per-peer queue).
      const alice = await startPersona(node);
      await alice.open("do something slow");
      const placeholder = await bot.waitFor((e) => e.event === "BOT_LIVE_PLACEHOLDER", { label: "BOT_LIVE_PLACEHOLDER" });
      await alice.send("/stop");
      const stop = await bot.waitFor((e) => e.event === "BOT_STOP", { label: "BOT_STOP" });
      assert.equal(stop.stopped, true, "a running turn should have been stopped");
      await waitFor(async () => textOf((await alice.row(placeholder.messageId)) ?? { content: {} }) === "⏹ Stopped.", { label: "the stop edit on the placeholder" });
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // chat-spec RFC-0007: a cancel that comes first leaves a tombstone, so the
  // copy found later is never accepted; a cancel after the accept is ignored.
  test("request cancel: tombstone before the copy, ignored after the accept", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir });
    try {
      const alice = await startPersona(node);
      const cancelled = crypto.randomUUID();
      await alice.api("POST", `/personas/alice/requests/${cancelled}/cancel`, { to: BOT_USERNAME });
      const tomb = await bot.waitFor((e) => e.event === "BOT_REQUEST_CANCELLED", { label: "BOT_REQUEST_CANCELLED" });
      assert.deepEqual([tomb.requestId, tomb.state], [cancelled, "unknown"]);
      await alice.api("POST", "/personas/alice/requests", { to: BOT_USERNAME, welcome: "cancelled hello", requestId: cancelled });
      // A live request on the same sweep path is accepted: the bot did look.
      const live = await alice.open("live hello");
      assert.ok(bot.events.some((e) => e.event === "BOT_RECEIVED_OPENER" && e.requestId === live.requestId));
      await new Promise((r) => setTimeout(r, 3000)); // more than one sweep
      assert.equal(bot.events.filter((e) => e.event === "BOT_RECEIVED_OPENER" && e.requestId === cancelled).length, 0, "the cancelled id is never accepted");
      const row = (await alice.api("GET", "/personas/alice/requests")).find((r) => r.requestId === cancelled);
      assert.equal(row.status, "pending", "no accept reached the sender");
      // After the accept: the chat holds the welcome and the reply, so ignored.
      await alice.api("POST", `/personas/alice/requests/${live.requestId}/cancel`, { to: BOT_USERNAME, force: true });
      const ignored = await bot.waitFor((e) => e.event === "BOT_REQUEST_CANCEL_IGNORED", { label: "BOT_REQUEST_CANCEL_IGNORED" });
      assert.deepEqual([ignored.requestId, ignored.reason], [live.requestId, "accepted"]);
      assert.equal(bot.events.filter((e) => e.event === "BOT_OPENER_DECODE_FAILED").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Spec 0005 (revision 2026-09-23) with the default extensions: no typing
  // (a 1:1 message must cost one submission), the seen rides in the answer's
  // statement, the client's own "working" state (botInfo) replaces the early
  // placeholder, and the peer's own typing/seen are never answered or stored.
  test("typing and seen: no typing, the seen rides the answer, no early placeholder, received ones ignored", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        // The opener is answered at once (the persona is still baseline
        // then); every later turn takes 2 s.
        BOT_AI_ARGS: JSON.stringify(["-c", "case \"$1\" in *typing\\ opener*) ;; *) sleep 2;; esac; printf '{\"type\":\"result\",\"result\":\"typed answer\"}\\n'", "sh", "__PROMPT__"]),
        // Without botinfo (and typing) this would post a placeholder after 1 s.
        BOT_THINKING_TEXT: "⏳ thinking…", BOT_THINKING_AFTER_MS: "1000",
        BOT_LOG_LEVEL: "debug",
      },
    });
    try {
      const isAnswer = (m) => textOf(m).startsWith("typed answer");
      const alice = await startPersona(node);
      const opened = await alice.open("typing opener");
      await alice.reply(isAnswer, { label: "the first answer" });
      // A baseline peer (a phone) gets the RFC-0006 seen (kind 22) of its
      // request, with the answer; spec 0013 holds back the rest (241, botInfo)
      // until the peer lists them.
      const phoneSeen = bot.events.filter((e) => e.event === "BOT_SENT_SEEN");
      assert.equal(phoneSeen.length, 1, "one seen to a baseline peer");
      assert.deepEqual([phoneSeen[0].form, phoneSeen[0].upTo, phoneSeen[0].withMessage], ["rfc0006", opened.requestId, true]);
      await alice.advertise(bot);
      const second = await alice.send("second question");
      const seen = await bot.waitFor((e) => e.event === "BOT_SENT_SEEN" && e.upTo === second.messageId, { label: "the seen for the second question" });
      assert.equal(seen.to, alice.accountHex);
      assert.equal(seen.form, "spec0005", "a peer that lists 241 gets the desktop form");
      assert.equal(seen.withMessage, true, "a 2 s turn: the seen waited for the answer and rode with it");
      await waitFor(async () => (await alice.incoming()).filter(isAnswer).length === 2, { label: "the second answer" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_TYPING").length, 0, "a bot sends no typing by default");
      assert.equal(bot.events.filter((e) => e.event === "BOT_LIVE_PLACEHOLDER").length, 0, "a 2 s turn: the client's working state, not a placeholder");

      // The peer's own typing and seen: logged at debug level, nothing else.
      const typingId = crypto.randomUUID().toUpperCase();
      await alice.sendRaw(remoteMessage(encodeOpaqueTypingMessage({ messageId: typingId, until: Date.now() + 6000, kind: 0 })));
      await alice.sendRaw(remoteMessage(encodeOpaqueSeenMessage({ upTo: (await alice.incoming()).at(-1).messageId, at: Date.now() })));
      const got = await bot.waitFor((e) => e.event === "BOT_RECEIVED_TYPING", { label: "BOT_RECEIVED_TYPING" });
      assert.deepEqual([got.level, got.kind], ["debug", 0]);
      await bot.waitFor((e) => e.event === "BOT_RECEIVED_SEEN", { label: "BOT_RECEIVED_SEEN" });
      await alice.send("still here");
      await waitFor(async () => (await alice.incoming()).filter(isAnswer).length === 3, { label: "the third answer" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").length, 2, "typing and seen never run a turn");
      assert.equal(bot.events.filter((e) => e.event === "BOT_UNSUPPORTED_CONTENT").length, 0);

      await bot.stop();
      const state = fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8");
      assert.equal(state.includes(typingId), false, "a received typing is not stored, not even for dedup");
      assert.deepEqual(JSON.parse(state).owed ?? [], [], "nothing owed: typing and seen are never journaled");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // With the default extensions (botinfo on: the client shows its own
  // "working" state), a turn past 20 s still gets progress frames, and the
  // first frame is the status line, not a "thinking" text next to it.
  test("default extensions: a turn past 20 s gets a placeholder whose first frame is the status", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        // Only the question with "slow" takes 23 s; the opener is answered at once.
        BOT_AI_ARGS: JSON.stringify(["-c", "case \"$1\" in *slow*) sleep 23;; esac; printf '{\"type\":\"result\",\"result\":\"slow typed answer\"}\\n'", "sh", "__PROMPT__"]),
        BOT_THINKING_TEXT: "⏳ thinking…", BOT_THINKING_AFTER_MS: "1000",
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("hello");
      await alice.reply((m) => textOf(m).startsWith("slow typed answer"), { label: "the opener's answer" });
      // Spec 0013: the client knows the bot (botInfo) only after it listed botInfo.
      await alice.advertise(bot);
      const started = Date.now();
      await alice.send("slow typing question");
      const placeholder = await bot.waitFor((e) => e.event === "BOT_LIVE_PLACEHOLDER", { label: "BOT_LIVE_PLACEHOLDER", timeoutMs: 40_000 });
      assert.ok(Date.now() - started >= 19_000, "the placeholder waited for the 20 s mark");
      await waitFor(async () => (await alice.incoming()).filter((m) => textOf(m).startsWith("slow typed answer")).length === 2, { label: "the answer", timeoutMs: 40_000 });
      const frames = versions(await alice.row(placeholder.messageId));
      assert.match(frames[0], /^⏳ working · 2\ds/, `the first frame is the status: ${JSON.stringify(frames)}`);
      assert.ok(!frames.includes("⏳ thinking…"), "no thinking text while the client's working state shows");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: idle-silence backstop kills a wedged turn and apologizes", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        // Emit once (resets the idle timer), then go silent forever.
        BOT_AI_ARGS: JSON.stringify(["-c", "printf '{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"S2\"}\\n'; sleep 120"]),
        BOT_THINKING_TEXT: "", BOT_AI_IDLE_TIMEOUT_MS: "2500",
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("wedge me");
      await bot.waitFor((e) => e.event === "BOT_AI_IDLE_TIMEOUT", { label: "BOT_AI_IDLE_TIMEOUT" });
      await alice.reply((m) => /couldn't reach my agent/.test(textOf(m)), { label: "the apology after the idle kill" });
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: a long answer is chunked into ordered parts, none lost", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    // Three ~300-byte paragraphs against a 400-byte chunk cap -> 3+ parts. The
    // paragraphs use only sh-quote-safe characters.
    const paras = ["alpha " + "a".repeat(300), "bravo " + "b".repeat(300), "charlie " + "c".repeat(300)];
    const resultLine = JSON.stringify({ type: "result", result: paras.join("\n\n") });
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        BOT_AI_ARGS: JSON.stringify(["-c", `printf '%s\n' '${resultLine}'`]),
        BOT_THINKING_TEXT: "", BOT_REPLY_CHUNK_BYTES: "400",
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("give me a long answer");
      const chunked = await bot.waitFor((e) => e.event === "BOT_REPLY_CHUNKED", { label: "BOT_REPLY_CHUNKED" });
      assert.ok(chunked.parts >= 3, `expected >=3 parts, got ${chunked.parts}`);
      // Every paragraph reached the peer, in order, torn nowhere: the room
      // lists the parts as separate messages in the order they were sent.
      await waitFor(async () => (await alice.incoming()).map(textOf).join("\n").includes(paras[2]), { label: "the last part" });
      const joined = (await alice.incoming()).map(textOf).join("\n");
      const positions = paras.map((p) => joined.indexOf(p));
      assert.ok(positions.every((p) => p >= 0), `missing answer parts:\n${joined.slice(0, 2000)}`);
      assert.deepEqual([...positions].sort((a, b) => a - b), positions, "parts arrived out of order");
      const again = await alice.send("and again");
      await alice.delivered(again.messageId);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: a sent file is privately staged for the turn then cleaned up", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bytes = Buffer.from("spec-content-123");
    // The mock CLI answers with the prompt it was given, which carries the
    // attachment's staged path. JSON.stringify keeps generated context
    // newlines valid in the mock result event.
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: process.execPath,
        BOT_AI_ARGS: JSON.stringify([
          "-e",
          "process.stdout.write(JSON.stringify({ type: 'result', result: `PROMPT ${process.argv[1]}` }) + '\\n')",
          "__PROMPT__",
        ]),
        BOT_THINKING_TEXT: "",
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("hello first");
      await alice.reply((m) => textOf(m).startsWith("PROMPT"));
      const spec = tmpFile(stateDir, "spec.txt", bytes);
      const sent = await alice.attach(spec, "here is the spec");
      const answer = await alice.reply((m) => textOf(m).includes("here is the spec"), { label: "the prompt echoed back" });
      // The prompt references a private per-turn copy, not the media store;
      // that copy is removed once the engine has completed.
      const m = /saved at (\S+)/.exec(textOf(answer));
      assert.ok(m, `no staged path in the engine prompt:\n${textOf(answer)}`);
      // <staging root>/<peer>/<turn>/<file>, never inside the workspace.
      assert.match(m[1], /\/pca-staged-[^/]+\/[0-9a-z]+\/turn-[^/]+\/[^/]+$/, `not staged into a private per-peer turn directory: ${m[1]}`);
      assert.equal(fs.existsSync(path.dirname(m[1])), false, "the turn directory must be removed after the turn");
      assert.equal(fs.existsSync(m[1]), false, "staged attachment must be cleaned up after the turn");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("engine: /project switches the turn cwd to the registered project", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const projDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pca-proj-")));
    // The mock CLI answers with its own cwd, so the reply proves where it ran.
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl,
      stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0", BOT_BRAIN: "claude", BOT_AI_CMD: "sh",
        BOT_AI_ARGS: JSON.stringify(["-c", "printf '{\"type\":\"result\",\"result\":\"cwd:%s\"}\\n' \"$(pwd)\""]),
        BOT_THINKING_TEXT: "",
        BOT_AI_PROJECTS: JSON.stringify({ proj: projDir }),
      },
    });
    try {
      const alice = await startPersona(node);
      await alice.open("where are you");
      // Turn 1: shared workspace. Command: switch confirmation. Turn 2: project dir.
      const first = await alice.reply((m) => textOf(m).startsWith("cwd:"), { label: "the first cwd" });
      assert.match(textOf(first), /cwd:.*workspace/, "first turn not in the shared workspace");
      await alice.send("/project proj");
      await alice.reply((m) => /Working in proj/.test(textOf(m)), { label: "the switch confirmation" });
      const now = await alice.send("where now");
      await alice.reply((m) => textOf(m) === `cwd:${projDir}`, { label: "the second turn in the project dir" });
      await alice.delivered(now.messageId);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  });

  // RFC-0003 recipient rules through the real receive path. The persona's
  // SDK has no `deleted` kind yet, so deletions go in as raw bytes.
  test("message deletion: applied, duplicate, pending-then-arrival, edit ignored, tombstones persisted", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const alice = await startPersona(node);
      await alice.open("deletion opener");
      const echo = await alice.reply((m) => textOf(m) === "Echo: deletion opener");
      const kept = await alice.send("delete me later");
      await alice.reply((m) => textOf(m) === "Echo: delete me later");
      const deletedEvents = () => bot.events.filter((e) => e.event === "BOT_RECEIVED_DELETED");

      // A known target: applied, and the peer's first deletion is logged (a log only).
      await alice.sendRaw(remoteMessage(encodeOpaqueDeletedMessage({ targetMessageId: kept.messageId })));
      await bot.waitFor((e) => e.event === "BOT_RECEIVED_DELETED" && e.messageId === kept.messageId, { label: "the deletion" });
      assert.equal(deletedEvents()[0].applied, true);
      const observed = await bot.waitFor((e) => e.event === "BOT_PROTOCOL_EXTENSION_OBSERVED", { label: "the extension logged" });
      assert.deepEqual([observed.peer, observed.kind], [alice.accountHex, "deleted"]);

      // A second deletion of the same target (new envelope id): a no-op.
      await alice.sendRaw(remoteMessage(encodeOpaqueDeletedMessage({ targetMessageId: kept.messageId })));
      await waitFor(() => deletedEvents().length === 2, { label: "the duplicate deletion" });
      assert.deepEqual([deletedEvents()[1].applied, deletedEvents()[1].duplicate], [false, true]);

      // An edit of the deleted message must not revive it (no brain run, no echo).
      await alice.sendRaw(remoteMessage(encodeOpaqueEditedMessage({ targetMessageId: kept.messageId, text: "revived?" })));
      await bot.waitFor((e) => e.event === "BOT_DELETED_MESSAGE_DROPPED" && e.stage === "edit", { label: "the edit dropped" });

      // Deletion first, target later: pending, then the target is dropped unanswered.
      const lateId = crypto.randomUUID().toUpperCase();
      await alice.sendRaw(remoteMessage(encodeOpaqueDeletedMessage({ targetMessageId: lateId })));
      await waitFor(() => deletedEvents().length === 3, { label: "the early deletion" });
      assert.equal(deletedEvents()[2].applied, "pending");
      await alice.sendRaw(remoteMessage(encodeOpaqueTextMessage({ messageId: lateId, text: "never answer me" })));
      await bot.waitFor((e) => e.event === "BOT_DELETED_MESSAGE_DROPPED" && e.messageId === lateId && e.stage === "arrival", { label: "the late target dropped" });

      // The bot's own message is not the peer's to delete: never applied.
      await alice.sendRaw(remoteMessage(encodeOpaqueDeletedMessage({ targetMessageId: echo.messageId })));
      await waitFor(() => deletedEvents().length === 4, { label: "the foreign deletion" });
      assert.equal(deletedEvents()[3].applied, "pending");

      // A normal message still round-trips, so the bot is not wedged; and
      // nothing above was answered.
      await alice.send("still alive");
      await alice.reply((m) => textOf(m) === "Echo: still alive");
      const echoes = (await alice.incoming()).map(textOf).filter((t) => t.startsWith("Echo:"));
      assert.deepEqual(echoes, ["Echo: deletion opener", "Echo: delete me later", "Echo: still alive"]);
      assert.equal(bot.events.filter((e) => e.event === "BOT_UNSUPPORTED_CONTENT").length, 0);

      await bot.stop();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(state.peers[0].x, undefined, "no evidence is kept: it gates nothing");
      assert.ok(state.peers[0].dl.d.includes(kept.messageId) && state.peers[0].dl.d.includes(lateId));
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Spec 0006 through the real receive and send paths. The echo brain echoes
  // the persona's ```buttons block, so the bot's reply ends with one. The
  // persona's SDK has no buttonPress kind yet, so presses go in as raw bytes.
  const buttonsBlock = "Pick one\n```buttons\n" + JSON.stringify({ rows: [[
    { label: "Echo", action: { command: "echo hi" } },
    { label: "Colour", action: { callback: "base64:AQI=" } },
  ]] }) + "\n```";

  // Spec 0013: the bot's own set rides the accept (zero extra submissions)
  // and goes once per chat; a file goes on the rail every device of the peer
  // reads (0014 "Sending"), and a peer with no common rail is refused.
  test("capabilities: sent once with the accept, never again; the file rail follows the peer's set", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0", BOT_HOP_UPLOAD_NODE: node.hopUrl } });
    const base = `http://127.0.0.1:${bot.bridgePort}`;
    const authHeaders = { authorization: `Bearer ${bot.bridgeToken}` };
    try {
      const alice = await startPersona(node);
      await alice.open("caps opener");
      await alice.reply((m) => textOf(m) === "Echo: caps opener");
      const sentCaps = await bot.waitFor((e) => e.event === "BOT_SENT_CAPABILITIES", { label: "the bot's capabilities" });
      assert.equal(sentCaps.to, alice.accountHex);
      const firstBatch = bot.events.find((e) => e.event === "BOT_OUTBOUND_SUBMITTED" && e.to === alice.accountHex);
      assert.equal(firstBatch.messages, 2, "the accept and the capabilities in one statement");
      for (const text of ["one", "two"]) {
        await alice.send(text);
        await alice.reply((m) => textOf(m) === `Echo: ${text}`);
      }
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_CAPABILITIES").length, 1, "once per chat");

      const sendFile = async (name) => {
        const put = await fetch(`${base}/files/${alice.accountHex}/${name}`, { method: "PUT", headers: { ...authHeaders, "content-type": "text/plain" }, body: Buffer.from(`${name}\n`) });
        assert.equal(put.status, 201);
        const res = await fetch(`${base}/send`, { method: "POST", headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify({ chat_id: alice.accountHex, file_path: name }) });
        return res.json();
      };
      // A capable peer that lists Bulletin, to a bot without Bulletin: HOP.
      await alice.advertise(bot);
      assert.equal((await sendFile("capable.txt")).success, true);
      const hop = await bot.waitFor((e) => e.event === "BOT_SENT_FILE", { label: "the HOP file" });
      assert.equal(hop.rail, "hop");
      // A peer whose device reads only Bulletin: no common rail, refused.
      await alice.advertise(bot, { ...DESKTOP_CAPS, fileVariants: [1], hopDialects: [] });
      const refused = await sendFile("bulletin-only.txt");
      assert.equal(refused.success, false);
      await bot.waitFor((e) => e.event === "BOT_FILE_REFUSED" && /cannot receive files from this app/.test(e.reason), { label: "the refusal" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_FILE").length, 1);

      await bot.stop();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      const peer = state.peers.find((p) => p.peerHex === alice.accountHex);
      assert.ok(peer.cs, "the set sent to the peer persists (cs)");
      assert.deepEqual(peer.pc.map((d) => d.c.fileVariants), [[1]], "the device's latest set persists (pc)");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("buttons: with the extension off, the reply is the fallback text", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0", BOT_PROTOCOL_EXTENSIONS: "none" } });
    try {
      const alice = await startPersona(node);
      await alice.open("buttons opener");
      await alice.reply((m) => textOf(m) === "Echo: buttons opener");
      await alice.send(buttonsBlock);
      await alice.reply((m) => textOf(m) === "Echo: Pick one\n\n1. Echo\n2. Colour", { label: "the fallback list" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_BUTTONS").length, 0);
      // "none" makes the bot a baseline client itself: it sends no capabilities.
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_CAPABILITIES").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("buttons: kind 242 to a peer that listed it, press runs a turn, foreign press ignored", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const block = buttonsBlock;
      const alice = await startPersona(node);
      await alice.open("buttons opener");
      await alice.reply((m) => textOf(m) === "Echo: buttons opener");

      // A press for a message the bot never sent: ignored, and logged as the
      // peer's extension (a log only).
      await alice.sendRaw(remoteMessage(encodeOpaqueButtonPressMessage({ targetMessageId: "NOT-OURS", row: 0, index: 0 })));
      await bot.waitFor((e) => e.event === "BOT_BUTTON_PRESS_IGNORED" && e.messageId === "NOT-OURS", { label: "the unknown press ignored" });
      const observed = await bot.waitFor((e) => e.event === "BOT_PROTOCOL_EXTENSION_OBSERVED", { label: "the extension logged" });
      assert.deepEqual([observed.peer, observed.kind], [alice.accountHex, "buttonPress"]);

      // Spec 0013: after the peer listed kind 242, ONE kind-242 message
      // carries the text and the rows.
      await alice.advertise(bot);
      await alice.send(block);
      const sent = await bot.waitFor((e) => e.event === "BOT_SENT_BUTTONS", { label: "the buttons message" });
      assert.deepEqual([sent.buttons, sent.oneShot], [2, false]);

      // A press on it runs a brain turn with the label and the payload.
      await alice.sendRaw(remoteMessage(encodeOpaqueButtonPressMessage({ targetMessageId: sent.messageId, row: 0, index: 1, payload: Uint8Array.of(1, 2) })));
      const press = await bot.waitFor((e) => e.event === "BOT_RECEIVED_BUTTON_PRESS", { label: "the press" });
      assert.deepEqual([press.messageId, press.row, press.index], [sent.messageId, 0, 1]);
      await alice.reply((m) => textOf(m) === "Echo: [button] Colour (payload: 0102)", { label: "the press answered" });

      // The same message id pressed by another peer is foreign: no turn.
      const bob = await startPersona(node, { name: "bob" });
      await bob.open("bob opener");
      await bob.reply((m) => textOf(m) === "Echo: bob opener");
      await bob.sendRaw(remoteMessage(encodeOpaqueButtonPressMessage({ targetMessageId: sent.messageId, row: 0, index: 1 })));
      await bot.waitFor((e) => e.event === "BOT_BUTTON_PRESS_IGNORED" && e.from === bob.accountHex, { label: "the foreign press ignored" });
      await bob.send("bob still here");
      await bob.reply((m) => textOf(m) === "Echo: bob still here");
      assert.deepEqual((await bob.incoming()).map(textOf).filter((t) => t.startsWith("Echo:")), ["Echo: bob opener", "Echo: bob still here"]);
      // Bob never listed buttons: he gets the menu as numbered text, and a
      // reply of a number is that button's press.
      await bob.send(block);
      await bob.reply((m) => textOf(m) === "Echo: Pick one\n\n1. Echo\n2. Colour", { label: "bob's fallback menu" });
      await bob.send("2");
      await bob.reply((m) => textOf(m) === "Echo: [button] Colour (payload: 0102)", { label: "bob's press by number" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_BUTTONS").length, 1, "only alice got kind 242");

      await bot.stop();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      const alicePeer = state.peers.find((p) => p.peerHex === alice.accountHex);
      assert.equal(alicePeer.bp[0][0], sent.messageId, "the sent buttons survive a restart");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Spec 0008: botInfo goes out on /start (then the greeting as a text) and
  // with the first reply after the peer listed it (spec 0013: never to a
  // baseline peer, so not with the accept of a new chat); an edit of
  // botinfo.json raises the version; a peer's botInfo is stored and never
  // answered (two bots must not loop).
  test("bot info: sent after the peer listed it and on /start, a peer's botInfo stored and never answered", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pca-e2e-ws-"));
    const botInfoFile = path.join(workspace, "botinfo.json");
    fs.writeFileSync(botInfoFile, JSON.stringify({ name: "Guide", greeting: "Hi! Ask me about Polkadot." }));
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0", BOT_AI_WORKSPACE: workspace } });
    try {
      const startup = await bot.waitFor((e) => e.event === "BOT_BOTINFO", { label: "the startup botInfo log" });
      assert.deepEqual([startup.kind, startup.version, startup.commands], [0, 1, 0], "echo brain: kind 0, no commands");
      const alice = await startPersona(node);
      await alice.open("info opener");
      await alice.reply((m) => textOf(m) === "Echo: info opener");
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_BOTINFO").length, 0, "a baseline peer gets no botInfo");
      await alice.send("/start");
      await alice.reply((m) => textOf(m) === "Echo: /start", { label: "/start is plain input for a baseline peer" });
      await alice.advertise(bot);
      await alice.send("listed");
      await alice.reply((m) => textOf(m) === "Echo: listed");
      const onReply = await bot.waitFor((e) => e.event === "BOT_SENT_BOTINFO", { label: "botInfo with the first reply after the capabilities" });
      assert.deepEqual([onReply.to, onReply.version, onReply.on], [alice.accountHex, 1, "catch-up"]);

      // The operator edits the file: the next send carries version 2.
      fs.writeFileSync(botInfoFile, JSON.stringify({ name: "Guide", greeting: "Hi again!" }));
      await alice.send("/start");
      const onStart = await bot.waitFor((e) => e.event === "BOT_SENT_BOTINFO" && e.on === "start", { label: "botInfo on /start" });
      assert.deepEqual([onStart.to, onStart.version], [alice.accountHex, 2]);
      await alice.reply((m) => textOf(m) === "Hi again!", { label: "the greeting" });
      assert.equal((await alice.incoming()).filter((m) => textOf(m) === "Echo: /start").length, 1, "/start after the capabilities is not brain input");

      // Another bot's botInfo: stored and logged, never answered.
      await alice.sendRaw(remoteMessage(encodeOpaqueBotInfoMessage({ kind: 1, name: "Peer bot", commands: [{ name: "help", description: "list commands" }], version: 3 })));
      const got = await bot.waitFor((e) => e.event === "BOT_RECEIVED_BOTINFO", { label: "the peer's botInfo" });
      assert.deepEqual([got.from, got.kind, got.name, got.version, got.commands], [alice.accountHex, 1, "Peer bot", 3, 1]);
      await alice.sendRaw(remoteMessage(encodeOpaqueBotInfoMessage({ kind: 1, name: "Older", version: 2 })));
      await bot.waitFor((e) => e.event === "BOT_RECEIVED_BOTINFO" && e.stale === true, { label: "the older botInfo is stale" });
      await alice.send("after info");
      await alice.reply((m) => textOf(m) === "Echo: after info");
      assert.equal(
        bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").length, 4,
        "two /start, two texts (the opener logs BOT_RECEIVED_OPENER); a botInfo never runs a turn",
      );
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_BOTINFO").length, 2, "a received botInfo is not answered with ours");
      assert.equal(bot.events.filter((e) => e.event === "BOT_UNSUPPORTED_CONTENT").length, 0);

      await bot.stop();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      const stored = state.peers.find((p) => p.peerHex === alice.accountHex).bi;
      assert.deepEqual(stored, { kind: 1, name: "Peer bot", description: "", greeting: "", commands: [{ name: "help", description: "list commands" }], version: 3 });
      assert.equal(JSON.parse(fs.readFileSync(path.join(workspace, "botinfo.state.json"), "utf8")).version, 2);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  // Spec 0007: a peer's transactionReference is a claim about the chain.
  // The bot logs it and never answers it (two bots must not loop, and a
  // reference alone is not proof of payment).
  test("transaction reference: a peer's reference is logged and never answered", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const alice = await startPersona(node);
      await alice.open("tx opener");
      await alice.reply((m) => textOf(m) === "Echo: tx opener");
      await alice.sendRaw(remoteMessage(encodeOpaqueTransactionReferenceMessage({ chainId: `0x${"00".repeat(32)}`, hash: `0x${"22".repeat(32)}`, status: 1, block: 123, note: "Top-up of 1 PAS", intentMessageId: "TX-1" })));
      const got = await bot.waitFor((e) => e.event === "BOT_RECEIVED_TX_REFERENCE", { label: "the peer's reference" });
      assert.deepEqual([got.from, got.status, got.block, got.hash, got.note, got.intentMessageId], [alice.accountHex, 1, 123, `0x${"22".repeat(32)}`, "Top-up of 1 PAS", "TX-1"]);
      await alice.send("after ref");
      await alice.reply((m) => textOf(m) === "Echo: after ref");
      assert.equal(bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").length, 1, "a reference never runs a turn");
      assert.equal(bot.events.filter((e) => e.event === "BOT_UNSUPPORTED_CONTENT").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Chat-spec RFC 0002 as the phones ship it: a request too big for one
  // statement arrives as a compactedMessages reference to one HOP entry. The
  // bot ACKs the reference, expands the entry, answers every message in it
  // once (a resend of the reference changes nothing), acks the HOP entry,
  // and tells the peer when an entry can never be read.
  test("compacted messages: expanded and answered once; a lost entry is reported to the peer", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const hop = node.daemon.hop;
      const alice = await startPersona(node);
      await alice.open("compaction opener");
      await alice.reply((m) => textOf(m) === "Echo: compaction opener");

      const ref = hop.putCompaction(encodeCompactionBatch([
        encodeOpaqueTextMessage({ messageId: "CMP-1", timestamp: Date.now(), text: "compacted one" }),
        encodeOpaqueTextMessage({ messageId: "CMP-2", timestamp: Date.now() + 1, text: "compacted two" }),
      ]));
      const commit = remoteMessage(encodeOpaqueCompactedMessagesMessage({ messageId: "CMP-REF-1", ...ref }));
      await alice.sendRaw(commit);
      await alice.reply((m) => textOf(m) === "Echo: compacted one", { label: "the first compacted message answered" });
      await alice.reply((m) => textOf(m) === "Echo: compacted two", { label: "the second compacted message answered" });
      const expanded = await bot.waitFor((e) => e.event === "BOT_COMPACTION_EXPANDED", { label: "the expansion" });
      assert.deepEqual([expanded.messages, expanded.source, expanded.acked], [2, "claim", true]);
      assert.ok(hop.acked.has(`0x${bytesToHex(ref.identifier)}`), "the HOP entry is acked after the expansion");

      // The same reference again (a phone resend): deduped, nothing re-runs.
      await alice.sendRaw(commit);
      await alice.send("after the resend");
      await alice.reply((m) => textOf(m) === "Echo: after the resend");
      assert.equal(bot.events.filter((e) => e.event === "BOT_COMPACTION_RECEIVED").length, 1, "the resend is deduped");
      assert.equal(bot.events.filter((e) => e.event === "BOT_RECEIVED_TEXT").length, 3, "two compacted and one after (the opener is BOT_RECEIVED_OPENER)");

      // An entry gone from the pool and never promoted: final, reported once.
      const lost = hop.putCompaction(encodeCompactionBatch([encodeOpaqueTextMessage({ messageId: "CMP-3", timestamp: Date.now(), text: "never seen" })]));
      hop.expire(lost.identifier);
      await alice.sendRaw(remoteMessage(encodeOpaqueCompactedMessagesMessage({ messageId: "CMP-REF-2", ...lost })));
      await bot.waitFor((e) => e.event === "BOT_COMPACTION_UNAVAILABLE", { label: "the give-up" });
      await alice.reply((m) => /could not load/.test(textOf(m) ?? ""), { label: "the peer is told" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_UNSUPPORTED_CONTENT").length, 0);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Review fix 4: the ACK of the carrying request fails after the reference
  // was journaled. The peer's resend dedups to nothing, so the expansion must
  // start anyway, not wait for an unrelated compaction or a restart.
  test("compacted messages: expanded even when the ACK of the carrying request fails", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0", BOT_QUERY_TIMEOUT_MS: "1500" } });
    try {
      const hop = node.daemon.hop;
      const alice = await startPersona(node);
      await alice.open("ack-fail opener");
      await alice.reply((m) => textOf(m) === "Echo: ack-fail opener");
      const ref = hop.putCompaction(encodeCompactionBatch([
        encodeOpaqueTextMessage({ messageId: "ACKFAIL-1", timestamp: Date.now(), text: "after a failed ack" }),
      ]));
      // The bot's next submit is that ACK: the node keeps it, but answers too late.
      node.daemon.node.faults.delaySubmitReply({ signer: BOT_ACCOUNT, ms: 4000, count: 1 });
      await alice.sendRaw(remoteMessage(encodeOpaqueCompactedMessagesMessage({ messageId: "ACKFAIL-REF", ...ref })));
      await bot.waitFor((e) => e.event === "BOT_SESSION_ACK_FAILED", { label: "the failed ACK" });
      await alice.reply((m) => textOf(m) === "Echo: after a failed ack", { timeoutMs: 15_000, label: "the compacted message answered" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_COMPACTION_EXPANDED").length, 1);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // The reference is the only copy of the compacted messages once the
  // carrying request is ACKed: it must survive a crash before the expansion.
  test("compacted messages: a reference journaled before kill -9 is expanded after the restart", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const hop = node.daemon.hop;
      const alice = await startPersona(node);
      await alice.open("crash opener");
      await alice.reply((m) => textOf(m) === "Echo: crash opener");

      const ref = hop.putCompaction(encodeCompactionBatch([
        encodeOpaqueTextMessage({ messageId: "CRASH-1", timestamp: Date.now(), text: "survives the crash" }),
      ]));
      // Hold the claim so the kill lands after the ACK and before the expansion.
      hop.faults.delay({ ms: 60_000, hash: `0x${bytesToHex(ref.identifier)}` });
      const claimsBefore = hop.rpcCalls.filter((c) => c.method === "hop_claim").length;
      await alice.sendRaw(remoteMessage(encodeOpaqueCompactedMessagesMessage({ messageId: "CRASH-REF", ...ref })));
      await bot.waitFor((e) => e.event === "BOT_COMPACTION_RECEIVED", { label: "the reference journaled and ACKed" }); // logged after the ACK
      await waitFor(() => hop.rpcCalls.filter((c) => c.method === "hop_claim").length > claimsBefore, { label: "the claim in flight" });
      await bot.stop("SIGKILL");

      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(state.compactions?.length, 1, "the reference is journaled");
      assert.equal((await alice.incoming()).filter((m) => textOf(m) === "Echo: survives the crash").length, 0, "the kill landed before the answer");

      bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
      const restored = await bot.waitFor((e) => e.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
      assert.equal(restored.compactions, 1);
      await alice.reply((m) => textOf(m) === "Echo: survives the crash", { label: "the compacted message answered after the restart" });
      await bot.waitFor((e) => e.event === "BOT_COMPACTION_EXPANDED", { label: "the expansion" });
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Spec 0008 catch-up: a peer from before the bot had a document (no `bs`)
  // gets botInfo with the bot's next reply, without asking, and only once
  // per version; an edit of botinfo.json triggers exactly one more.
  test("bot info: catch-up with the next reply, once per version", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pca-e2e-ws-"));
    const botInfoFile = path.join(workspace, "botinfo.json");
    fs.writeFileSync(botInfoFile, JSON.stringify({ name: "Guide" }));
    const env = { BOT_SUBSCRIBE: "0", BOT_AI_WORKSPACE: workspace };
    // The peer's chat starts while the bot sends no botInfo at all.
    let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { ...env, BOT_PROTOCOL_EXTENSIONS: "deleted,buttons,typing,seen" } });
    try {
      const alice = await startPersona(node);
      await alice.open("old chat");
      await alice.reply((m) => textOf(m) === "Echo: old chat");
      await bot.stop();
      const before = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(before.peers.find((p) => p.peerHex === alice.accountHex).bs, undefined, "no botInfo sent yet");

      bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: env });
      const catchUps = () => bot.events.filter((e) => e.event === "BOT_SENT_BOTINFO");
      await alice.advertise(bot);
      await alice.send("first");
      await alice.reply((m) => textOf(m) === "Echo: first");
      const first = await bot.waitFor((e) => e.event === "BOT_SENT_BOTINFO", { label: "the catch-up botInfo" });
      assert.deepEqual([first.to, first.version, first.on], [alice.accountHex, 1, "catch-up"]);
      await alice.send("second");
      await alice.reply((m) => textOf(m) === "Echo: second");
      assert.equal(catchUps().length, 1, "the same version is never sent twice to the same peer");

      // The operator edits the file: version 2 goes out once, with the next reply.
      fs.writeFileSync(botInfoFile, JSON.stringify({ name: "Guide", greeting: "Hi again!" }));
      await alice.send("third");
      await alice.reply((m) => textOf(m) === "Echo: third");
      const bumped = await bot.waitFor((e) => e.event === "BOT_SENT_BOTINFO" && e.version === 2, { label: "the version 2 catch-up" });
      assert.equal(bumped.on, "catch-up");
      await alice.send("fourth");
      await alice.reply((m) => textOf(m) === "Echo: fourth");
      assert.equal(catchUps().length, 2);

      await bot.stop();
      const after = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.equal(after.peers.find((p) => p.peerHex === alice.accountHex).bs, 2, "bs persists the version sent");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
      fs.rmSync(workspace, { recursive: true, force: true });
    }
  });

  test("owed attachment survives kill -9 and re-processes after restart", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const slowBrain = {
      BOT_SUBSCRIBE: "0",
      BOT_BRAIN: "claude",
      BOT_AI_CMD: "sh",
      BOT_AI_ARGS: JSON.stringify(["-c", "sleep 3; printf '{\"type\":\"result\",\"result\":\"recovered-answer\"}\\n'"]),
      BOT_THINKING_TEXT: "",
    };
    let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
    try {
      const alice = await startPersona(node);
      await alice.open("owed opener");
      await alice.reply((m) => textOf(m).startsWith("recovered-answer"));

      // Photo arrives, gets ACKed and downloaded, then the bot dies mid-brain:
      // the owed journal is the only way the message comes back.
      const photo = tmpFile(stateDir, "photo.png", PNG);
      const sent = await alice.attach(photo, "crash photo");
      const id = sent.content.attachments[0].identifier.slice(2);
      await bot.waitFor((e) => e.event === "BOT_RECEIVED_TEXT" && e.chars === "crash photo".length, { label: "crash photo received" });
      await bot.waitFor((e) => e.event === "BOT_MEDIA_DOWNLOADED", { label: "BOT_MEDIA_DOWNLOADED" });
      await bot.stop("SIGKILL");

      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      const owed = state.owed?.find((o) => o.c === "crash photo");
      assert.ok(owed, `owed journal missing the photo message: ${JSON.stringify(state.owed)}`);
      assert.equal(owed.a?.[0]?.i, id, "journal lost the attachment identifier");
      assert.ok(owed.a?.[0]?.ct, "journal lost the claim ticket (restart couldn't re-download)");

      bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: slowBrain });
      const restored = await bot.waitFor((e) => e.event === "BOT_STATE_RESTORED", { label: "BOT_STATE_RESTORED" });
      assert.equal(restored.owed >= 1, true, `expected owed >= 1, got ${restored.owed}`);
      await bot.waitFor((e) => e.event === "BOT_SENT_TEXT", { label: "owed reply sent", timeoutMs: 20_000 });
      await waitFor(async () => (await alice.incoming()).filter((m) => textOf(m).startsWith("recovered-answer")).length === 2, { label: "the owed answer" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_MEDIA_DOWNLOADED").length, 0, "the cached photo was not downloaded again (the pool entry is gone anyway)");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // Spec 0009 through the real bot process: the admin's roster arrives on its
  // session, the bot opens a chat with the member it has never talked to,
  // answers "hello all" with ONE envelope to both members, rejects a
  // non-member, and stops sending once a roster drops it.
  test("groups: join, fan-out to two members with one envelope id, non-member, removal (spec 0009)", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_SUBSCRIBE: "0" } });
    try {
      const alice = await startPersona(node, { name: "alice" });
      const bob = await startPersona(node, { name: "bob" });
      const carol = await startPersona(node, { name: "carol" });
      // One opener at a time, each answered before the next (as the buttons test does).
      for (const who of [alice, carol]) {
        await who.open(`hi from ${who.name}`);
        await who.reply((m) => textOf(m) === `Echo: hi from ${who.name}`, { label: `${who.name}'s opener echo` });
      }
      const groupId = "5E4B1C2D-0000-4000-8000-00000000A11C";
      const info = (version, members) => remoteMessage(encodeOpaqueGroupInfoMessage({
        groupId, name: "Test group", admin: alice.account, version, createdAt: Date.now(),
        members: members.map(([account, username]) => ({ account, username, joinedAt: Date.now() })),
      }));
      const groupMessage = (seq, text, version = 1) => remoteMessage(encodeOpaqueGroupMessage({
        groupId, infoVersion: version, seq, content: encodeOpaqueTextMessage({ messageId: "inner", timestamp: 0, text }),
      }));
      const say = (who, seq, text, version = 1) => who.sendRaw(groupMessage(seq, text, version));
      await alice.sendRaw(info(1, [[alice.account, "alice"], [bob.account, "bob"], [`0x${BOT_ACCOUNT}`, BOT_USERNAME]]));
      const joined = await bot.waitFor((e) => e.event === "BOT_GROUP_JOINED", { label: "BOT_GROUP_JOINED" });
      assert.deepEqual([joined.group, joined.members, joined.version], [groupId, 3, 1]);
      // bob never talked to the bot: the bot opens the chat to reach him.
      await bot.waitFor((e) => e.event === "BOT_GROUP_REQUEST_OPENED" && e.to === bob.accountHex, { label: "request to bob" });
      const request = await waitFor(async () => (await bob.api("GET", "/personas/bob/requests")).find((r) => r.direction === "incoming"), { label: "bob's incoming request" });
      await bob.api("POST", `/personas/bob/requests/${request.requestId}/accept`, {});
      await bot.waitFor((e) => e.event === "BOT_PEER_DEVICE_ADDED" && e.from === bob.accountHex, { label: "bob's accept" });

      const hello = groupMessage(1, "hello all");
      await alice.sendRaw(hello);
      await bot.waitFor((e) => e.event === "BOT_GROUP_RECEIVED" && e.kind === "text", { label: "BOT_GROUP_RECEIVED" });
      const reply = await bot.waitFor((e) => e.event === "BOT_GROUP_SENT" && e.kind === "text", { label: "the group reply" });
      assert.deepEqual(reply.to.sort(), [alice.accountHex, bob.accountHex].sort(), "one reply to both members");
      assert.equal(typeof reply.messageId, "string");
      assert.equal(reply.seq, 2, "seq 1 was the botInfo sent on join");
      // The same envelope again (a resend): answered once.
      await alice.sendRaw(hello);
      // A non-member's group message is dropped.
      await say(carol, 1, "let me in");
      const rejected = await bot.waitFor((e) => e.event === "BOT_GROUP_MESSAGE_REJECTED" && e.from === carol.accountHex, { label: "carol rejected" });
      assert.equal(rejected.reason, "non-member");
      // bob leaves: the fan-out stops reaching him.
      await bob.sendRaw(remoteMessage(encodeOpaqueGroupLeaveMessage({ groupId })));
      await bot.waitFor((e) => e.event === "BOT_GROUP_MEMBER_LEFT" && e.from === bob.accountHex, { label: "bob left" });
      await say(alice, 2, "just us");
      const second = await bot.waitFor((e) => e.event === "BOT_GROUP_SENT" && e.kind === "text" && e.seq === 3, { label: "the reply after the leave" });
      assert.deepEqual(second.to, [alice.accountHex]);
      // Roster v2 without the bot: it stops answering the group.
      await alice.sendRaw(info(2, [[alice.account, "alice"]]));
      await bot.waitFor((e) => e.event === "BOT_GROUP_REMOVED", { label: "BOT_GROUP_REMOVED" });
      await say(alice, 3, "anyone?", 2);
      const dropped = await bot.waitFor((e) => e.event === "BOT_GROUP_MESSAGE_REJECTED" && e.from === alice.accountHex, { label: "dropped after removal" });
      assert.equal(dropped.reason, "removed");
      assert.equal(bot.events.filter((e) => e.event === "BOT_GROUP_SENT" && e.kind === "text").length, 2, "no reply to the resend, the non-member or after removal");
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_TEXT" && e.to === bob.accountHex).length, 0, "nothing went to bob 1:1");
      await bot.stop();
      const state = JSON.parse(fs.readFileSync(path.join(stateDir, "session-state.json"), "utf8"));
      assert.deepEqual([state.groups[0].id, state.groups[0].st, state.groups[0].q], [groupId, "removed", 3], "the roster and seq persist");
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  // The direct-engine path (what a claude bot runs): the prompt carries the
  // group context, typing (opted in here; off by default) fans out while the
  // turn runs, the answer reaches both members as one envelope.
  test("groups: a direct-engine turn sees the group context and fans typing and the answer out (spec 0009)", async () => {
    const node = await startSandbox();
    const stateDir = tmpState();
    const bot = await startBot({
      endpoint: node.url, apiUrl: node.apiUrl, stateDir,
      extraEnv: {
        BOT_SUBSCRIBE: "0",
        BOT_PROTOCOL_EXTENSIONS: "deleted,buttons,typing,seen,botinfo,txref,groups",
        BOT_LOG_LEVEL: "debug",
        BOT_BRAIN: "claude",
        BOT_AI_CMD: process.execPath,
        // The mock CLI records each prompt, then answers after a second.
        BOT_AI_ARGS: JSON.stringify(["-e", `require("fs").appendFileSync(${JSON.stringify(path.join(stateDir, "prompts.log"))}, process.argv[1] + "\\n"); setTimeout(() => console.log(JSON.stringify({ type: "result", result: "ok" })), 1000);`, "__PROMPT__"]),
        BOT_THINKING_TEXT: "",
      },
    });
    try {
      const alice = await startPersona(node, { name: "alice" });
      const bob = await startPersona(node, { name: "bob" });
      await alice.open("hi");
      await alice.reply((m) => textOf(m).startsWith("ok"), { label: "the opener answer" });
      const groupId = "7A7A7A7A-0000-4000-8000-00000000A11C";
      await alice.sendRaw(remoteMessage(encodeOpaqueGroupInfoMessage({
        groupId, name: "Tea club", admin: alice.account, version: 1, createdAt: Date.now(),
        members: [[alice.account, "alice"], [bob.account, "bob"], [`0x${BOT_ACCOUNT}`, BOT_USERNAME]].map(([account, username]) => ({ account, username, joinedAt: 1 })),
      })));
      await bot.waitFor((e) => e.event === "BOT_GROUP_JOINED", { label: "BOT_GROUP_JOINED" });
      await alice.sendRaw(remoteMessage(encodeOpaqueGroupMessage({ groupId, infoVersion: 1, seq: 1, content: encodeOpaqueTextMessage({ messageId: "i", timestamp: 0, text: "who is here?" }) })));
      const typing = await bot.waitFor((e) => e.event === "BOT_GROUP_SENT" && e.kind === "typing", { label: "group typing" });
      assert.equal(typing.seq, 1, "typing does not advance seq (the botInfo on join was seq 1)");
      const reply = await bot.waitFor((e) => e.event === "BOT_GROUP_SENT" && e.kind === "text", { label: "the group answer" });
      assert.deepEqual(reply.to.sort(), [alice.accountHex, bob.accountHex].sort());
      assert.equal(reply.seq, 2);
      const prompts = fs.readFileSync(path.join(stateDir, "prompts.log"), "utf8");
      assert.match(prompts, /\[group Tea club\] alice: who is here\?/, "the brain sees the group and the sender");
      assert.match(prompts, /You are in the group Tea club with 3 people; address the sender by name\. Do not send tx \(transaction\) buttons in a group\./, "the persona hint rides the group turn");
      assert.equal(prompts.split("You are in the group").length - 1, 1, "and only the group turn");
      // The answer went to the group, not to alice 1:1 (only her opener's answer did).
      assert.equal(bot.events.filter((e) => e.event === "BOT_SENT_TEXT" && e.to === alice.accountHex).length, 1);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe("greet <who>", { concurrency: 2 }, () => {
  // BOT_GREET_TO: the bot opens a chat with a named peer on start, once ever,
  // and stays open to everyone else.
  test("an open bot greets the named peer once and stays open to others", async () => {
    const node = await startSandbox();
    const alice = await startPersona(node, { name: "alice" });
    const bob = await startPersona(node, { name: "bob" });
    const stateDir = tmpState();
    const extraEnv = { BOT_GREET_TO: alice.accountHex, BOT_GREET_TEXT: "hello alice" };
    let bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
    try {
      await bot.waitFor((e) => e.event === "BOT_GREETED" && e.to === alice.accountHex, { label: "BOT_GREETED alice" });
      const request = await waitFor(async () => (await alice.api("GET", "/personas/alice/requests?direction=incoming")).find((r) => r.welcomeMessage === "hello alice"), { label: "alice's incoming request" });
      assert.equal(request.peer.replace(/^0x/, ""), BOT_ACCOUNT.replace(/^0x/, ""));
      assert.deepEqual(await bob.api("GET", "/personas/bob/requests?direction=incoming"), [], "only alice is greeted");
      // Access is unchanged: bob, not named, still chats with the open bot.
      await bob.open("hi from bob");
      await bob.reply((m) => textOf(m) === "Echo: hi from bob", { label: "the echo to bob" });
      // Once ever: a restart does not greet alice again.
      await bot.stop();
      bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv });
      await bot.waitFor((e) => e.event === "BOT_SUBSCRIBED", { label: "BOT_SUBSCRIBED after restart" });
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(bot.events.filter((e) => e.event === "BOT_GREETED").length, 0, "no second greeting");
      assert.equal((await alice.api("GET", "/personas/alice/requests?direction=incoming")).length, 1);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("an allowlisted bot does not greet a peer outside its allowlist", async () => {
    const node = await startSandbox();
    const alice = await startPersona(node, { name: "alice" });
    const bob = await startPersona(node, { name: "bob" });
    const stateDir = tmpState();
    const bot = await startBot({ endpoint: node.url, apiUrl: node.apiUrl, stateDir, extraEnv: { BOT_ALLOWED_PEERS: bob.accountHex, BOT_GREET_TO: alice.accountHex } });
    try {
      await bot.waitFor((e) => e.event === "BOT_GREET_NOT_ALLOWED" && e.to === alice.accountHex, { label: "BOT_GREET_NOT_ALLOWED" });
      assert.equal(bot.events.filter((e) => e.event === "BOT_GREETED").length, 0);
      assert.deepEqual(await alice.api("GET", "/personas/alice/requests?direction=incoming"), []);
    } finally {
      await bot.stop();
      await node.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
