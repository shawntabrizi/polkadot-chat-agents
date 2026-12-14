// The People-chain read seam against a fake typed api: the `Consumers`
// value shape of the 2026-09 runtimes (identifier_key, lite_username,
// credibility) in every form papi hands it back, the sandbox directory's
// HTTP form, and the registration check both `pca info` and `pca status`
// make — the chain, not the genesis, says whether a bot is registered.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Binary } from "polkadot-api";
import { ss58Address } from "@polkadot-labs/hdkd-helpers";
import { createChainDirectory, createDotnsLabelReader, createDotnsNameReader, createSandboxDirectory, decodeConsumer, registrationOnChain, withDotns } from "../lib/people-directory.mjs";

const ACCOUNT = `0x${"ab".repeat(32)}`;
const CONTAINER = `0x00${"cd".repeat(32)}${"00".repeat(32)}`;
const address = ss58Address(Uint8Array.from(Buffer.from(ACCOUNT.slice(2), "hex")), 42);
const fakeApi = (consumers, owners = new Map()) => ({
  query: {
    Resources: {
      Consumers: { getValue: async (addr) => consumers.get(addr) },
      UsernameOwnerOf: { getValue: async (name) => owners.get(typeof name.asText === "function" ? name.asText() : new TextDecoder().decode(name)) },
    },
  },
});

test("decodeConsumer reads the 2026-09 Consumers shape in every form papi returns it", () => {
  // The typed api: hex for a fixed-size key, Binary for a bounded Vec<u8>, an enum object.
  assert.deepEqual(decodeConsumer(ACCOUNT, { identifier_key: CONTAINER, full_username: undefined, lite_username: Binary.fromText("macbot.19"), credibility: { type: "Lite", value: undefined } }),
    { account: ACCOUNT, username: "macbot.19", identifierKey: CONTAINER, credibility: "Lite" });
  // The unsafe api / older descriptors: Binary for the key, bytes for the name; a full username wins.
  assert.deepEqual(decodeConsumer(ACCOUNT.toUpperCase(), { identifier_key: Binary.fromHex(CONTAINER), full_username: new TextEncoder().encode("gav"), lite_username: new TextEncoder().encode("gav.01"), credibility: { type: "Person", value: { demoted: false } } }),
    { account: ACCOUNT, username: "gav", identifierKey: CONTAINER, credibility: "Person" });
  // A value without credibility (a chain before the field) still yields the key.
  assert.deepEqual(decodeConsumer(ACCOUNT, { identifier_key: CONTAINER, lite_username: Binary.fromText("old.02") }).credibility, null);
  assert.equal(decodeConsumer(ACCOUNT, undefined), null);
});

test("the chain directory answers consumerOf, identifierKeyFor and usernameOwner from Resources", async () => {
  const directory = createChainDirectory(fakeApi(new Map([[address, { identifier_key: CONTAINER, lite_username: Binary.fromText("macbot.19"), credibility: { type: "Lite" } }]]), new Map([["macbot.19", address]])));
  assert.deepEqual(await directory.consumerOf(ACCOUNT), { account: ACCOUNT, username: "macbot.19", identifierKey: CONTAINER, credibility: "Lite" });
  assert.equal(await directory.identifierKeyFor(ACCOUNT), CONTAINER);
  assert.equal(await directory.identifierKeyFor(`0x${"11".repeat(32)}`), null);
  assert.equal(await directory.usernameOwner("macbot.19"), ACCOUNT);
  assert.equal(await directory.usernameOwner("nobody.99"), null);
  assert.throws(() => createChainDirectory({}), /needs a People typed api/);
});

test("the chain directory reads at the best block, not the finalized one", async () => {
  // papi reads the finalized block unless told otherwise; a fresh signup's
  // identifier key is on the best block seconds before it is final, and its
  // chat requests arrive in that gap.
  const ats = [];
  const directory = createChainDirectory({
    query: {
      Resources: {
        Consumers: { getValue: async (_addr, options) => { ats.push(options?.at); return undefined; } },
        UsernameOwnerOf: { getValue: async (_name, options) => { ats.push(options?.at); return undefined; } },
      },
    },
  });
  await directory.identifierKeyFor(ACCOUNT);
  await directory.consumerOf(ACCOUNT);
  await directory.usernameOwner("macbot.19");
  assert.deepEqual(ats, ["best", "best", "best"]);
});

test("the sandbox directory reads the same contract over HTTP, credibility included", async (t) => {
  const server = http.createServer((req, res) => {
    const reply = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === `/api/consumers/${ACCOUNT}`) return reply(200, { account: ACCOUNT, username: "sandboxbot", identifierKey: CONTAINER, credibility: "Lite" });
    if (req.url === "/api/usernames/sandboxbot") return reply(200, { username: "sandboxbot", account: ACCOUNT });
    return reply(404, { error: "no" });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const directory = createSandboxDirectory(`http://127.0.0.1:${server.address().port}`);
  assert.deepEqual(await directory.consumerOf(ACCOUNT), { account: ACCOUNT, username: "sandboxbot", identifierKey: CONTAINER, credibility: "Lite" });
  assert.equal(await directory.identifierKeyFor(ACCOUNT), CONTAINER);
  assert.equal(await directory.consumerOf(`0x${"11".repeat(32)}`), null);
  assert.equal(await directory.usernameOwner("sandboxbot"), ACCOUNT);
  assert.equal(await directory.usernameOwner("other"), null);
  assert.equal(await directory.signingContext(), null, "the sandbox checks no signatures");
});

// The constant is read through the static api: papi decodes it from the
// runtime's metadata, as hex for a [u8; 32]. A pallet or constant the
// runtime lacks throws on access there (Products Devnet has no
// SigningContext); the runtime failing to load rejects the promise.
test("the chain directory reads PeopleLite.SigningContext, null where the runtime has none, and fails when the runtime does not load", async () => {
  const CONTEXT = "0x50a0143eac8dc44969947d41ad201c0717c0456425b2631fefdcfbd7b2b23d62";
  const withConstants = (constants) => ({ ...fakeApi(new Map()), getStaticApis: async () => ({ constants }) });
  const absent = (what) => new Proxy({}, { get: () => { throw new Error(`Runtime entry Constant(${what}) not found`); } });
  const paseo = createChainDirectory(withConstants({ PeopleLite: { SigningContext: CONTEXT } }));
  assert.deepEqual(await paseo.signingContext(), Uint8Array.from(Buffer.from(CONTEXT.slice(2), "hex")));
  const asBinary = createChainDirectory(withConstants({ PeopleLite: { SigningContext: Binary.fromHex(CONTEXT) } }));
  assert.equal(Buffer.from(await asBinary.signingContext()).toString("hex"), CONTEXT.slice(2), "the bytes form too");
  assert.equal(await createChainDirectory(withConstants({ PeopleLite: absent("PeopleLite.SigningContext") })).signingContext(), null);
  assert.equal(await createChainDirectory(withConstants({ get PeopleLite() { throw new TypeError("Cannot read properties of undefined (reading 'const')"); } })).signingContext(), null);
  assert.equal(await createChainDirectory(withConstants({ PeopleLite: { SigningContext: "0x1234" } })).signingContext(), null, "not a 32-byte context");
  const unloaded = createChainDirectory({ ...fakeApi(new Map()), getStaticApis: async () => { throw new Error("chain connect timed out"); } });
  await assert.rejects(unloaded.signingContext(), /chain connect timed out/, "an unreachable chain is not a plain one");
});

test("registrationOnChain: on the chain, gone, renamed elsewhere, and unreachable", async () => {
  const holding = (consumer) => ({ consumerOf: async () => consumer });
  assert.deepEqual(await registrationOnChain(holding(null), { account: ACCOUNT, username: "macbot.19" }), { onChain: false }, "a wiped registration: the genesis says nothing, the chain does");
  const live = await registrationOnChain(holding({ account: ACCOUNT, username: "macbot.19", identifierKey: CONTAINER, credibility: "Lite" }), { account: ACCOUNT, username: "macbot.19" });
  assert.deepEqual([live.onChain, live.username, live.renamed, live.credibility], [true, "macbot.19", false, "Lite"]);
  const renamed = await registrationOnChain(holding({ account: ACCOUNT, username: "macbot.42", identifierKey: CONTAINER, credibility: "Lite" }), { account: ACCOUNT, username: "macbot.19" });
  assert.deepEqual([renamed.onChain, renamed.username, renamed.renamed], [true, "macbot.42", true]);
  assert.equal((await registrationOnChain(holding({ account: ACCOUNT, username: "macbot.19", identifierKey: CONTAINER, credibility: null }), { account: ACCOUNT })).renamed, false, "no local username: nothing to compare");
  await assert.rejects(registrationOnChain({ consumerOf: async () => { throw new Error("socket closed"); } }, { account: ACCOUNT }), /socket closed/, "a transport failure is not 'gone'");
});

// The app finds a peer only through DotnsGateway.AccountNames on Asset Hub.
// Shape as papi's unsafe api returns it on Paseo Next (2026-12-14): the key
// is an SS58 address, labels are bytes, chat keys are Binary.
test("the DotNS reader: full label first, lite otherwise, null without a chat key or an entry", async () => {
  const account = `0x${"ab".repeat(32)}`;
  const chat = `0x00${"cd".repeat(32)}${"00".repeat(32)}`;
  const records = new Map();
  const api = { query: { DotnsGateway: { AccountNames: { getValue: async (address) => records.get(address) } } } };
  const read = createDotnsNameReader(api);
  const key = ss58Address(Uint8Array.from(Buffer.from("ab".repeat(32), "hex")), 42);
  assert.equal(await read(account), null, "no entry");
  records.set(key, { lite: { label: new TextEncoder().encode("mybot.70"), chat: Binary.fromHex(chat) } });
  assert.deepEqual(await read(account), { label: "mybot.70", chatKey: chat });
  records.set(key, { lite: { label: new TextEncoder().encode("mybot.70"), chat: Binary.fromHex(chat) }, full: { label: new TextEncoder().encode("mybot"), chat: undefined } });
  assert.deepEqual(await read(account), { label: "mybot", chatKey: chat }, "the full label, the lite chat key");
  records.set(key, { lite: { label: new TextEncoder().encode("mybot.70"), chat: undefined } });
  assert.equal(await read(account), null, "a name without a chat key cannot be messaged");
  assert.throws(() => createDotnsNameReader({ query: {} }), /DotnsGateway/);
});

test("registrationOnChain reports whether DotNS lists the bot, and null where the network has no DotNS", async () => {
  const consumer = { account: "0x01", username: "mybot.70", identifierKey: "0x00", credibility: null };
  const base = { consumerOf: async () => consumer };
  assert.equal((await registrationOnChain(base, { account: "0x01" })).findable, null);
  const hidden = await registrationOnChain({ ...base, dotnsName: async () => null }, { account: "0x01" });
  assert.equal(hidden.findable, false);
  const listed = await registrationOnChain({ ...base, dotnsName: async () => ({ label: "mybot.70", chatKey: "0x00" }) }, { account: "0x01" });
  assert.deepEqual([listed.findable, listed.dotnsLabel], [true, "mybot.70"]);
});

// ---- DotNS name -> account (phase 4) ----
const ALICE_HEX = `0x${"11".repeat(32)}`;
const BOB_HEX = `0x${"22".repeat(32)}`;
const fakeAssetHub = (owners, { fail = false } = {}) => ({
  query: { DotnsGateway: {
    LiteLabelOwner: { getValue: async (label) => { if (fail) throw new Error("socket closed"); const o = owners[typeof label.asText === "function" ? label.asText() : new TextDecoder().decode(label)]; return o ? ss58Address(Uint8Array.from(Buffer.from(o.slice(2), "hex")), 0) : undefined; } },
    AccountNames: { getValue: async () => undefined },
  } },
});
const fakeChainDirectory = (owners, { gone = false } = {}) => ({
  async usernameOwner(name) { if (gone) throw new Error("Runtime entry Storage(Resources.UsernameOwnerOf) not found"); return owners[name] ?? null; },
});

test("createDotnsLabelReader: LiteLabelOwner by the full lite label, any SS58 prefix, to 0x-hex", async () => {
  const read = createDotnsLabelReader(fakeAssetHub({ "alice.42": ALICE_HEX }));
  assert.equal(await read("alice.42"), ALICE_HEX);
  assert.equal(await read("nobody.01"), null);
  assert.throws(() => createDotnsLabelReader({ query: {} }), /DotnsGateway/);
});

test("withDotns: DotNS first, the People chain for names DotNS does not list", async () => {
  const dir = withDotns(fakeChainDirectory({ "alice.42": BOB_HEX, "old.07": BOB_HEX, realname: ALICE_HEX }), async () => fakeAssetHub({ "alice.42": ALICE_HEX }));
  assert.equal(await dir.usernameOwner("alice.42"), ALICE_HEX, "DotNS wins");
  assert.equal(await dir.usernameOwner("old.07"), BOB_HEX, "a pre-DotNS lite name");
  assert.equal(await dir.usernameOwner("realname"), ALICE_HEX, "a full name never asks DotNS");
  assert.equal(await dir.usernameOwner("ghost.11"), null);
});

test("withDotns: Asset Hub down falls back; a People chain without usernames is 'not found'", async () => {
  let opens = 0;
  const down = withDotns(fakeChainDirectory({ "alice.42": ALICE_HEX }), async () => { opens += 1; return fakeAssetHub({}, { fail: true }); });
  assert.equal(await down.usernameOwner("alice.42"), ALICE_HEX);
  const gone = withDotns(fakeChainDirectory({}, { gone: true }), async () => fakeAssetHub({ "alice.42": ALICE_HEX }));
  assert.equal(await gone.usernameOwner("alice.42"), ALICE_HEX);
  assert.equal(await gone.usernameOwner("ghost.11"), null);
  let failedOpens = 0;
  const flaky = withDotns(fakeChainDirectory({}), async () => { failedOpens += 1; if (failedOpens === 1) throw new Error("connect"); return fakeAssetHub({ "alice.42": ALICE_HEX }); });
  assert.equal(await flaky.usernameOwner("alice.42"), null, "first open fails: no DotNS answer");
  assert.equal(await flaky.usernameOwner("alice.42"), ALICE_HEX, "the next lookup opens Asset Hub again");
  assert.equal(opens, 1);
});
