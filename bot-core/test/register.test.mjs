import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "@noble/hashes/sha2.js";
import { generateMnemonic, mnemonicToMiniSecret } from "@polkadot-labs/hdkd-helpers";
import { verify as verifySr25519 } from "@scure/sr25519";
import { deriveSr25519PairFromSeed } from "../vendor/lib/wallet-keys.mjs";
import {
  deriveX25519PrivateKey,
  encodeAccountEcdhKey,
  x25519PublicKeyFromPrivateKey,
} from "../vendor/app-chat-codec.mjs";
import {
  acquireIdentitySession,
  canonicalUsername,
  deriveIdentityKeys,
  dotnsReservationMessage,
  obtainIdentitySession,
  proofOfComputeWork,
  redeemIdentityVoucher,
  registerIdentity,
  registrationQueueStanding,
  reregisterIdentity,
  searchUsernames,
  solveProofOfCompute,
  waitForAttestation,
} from "../lib/register.mjs";

const concatBytes = (...parts) => {
  const output = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

test("automatic enrollment obtains a challenge and proves possession of the bot wallet", async () => {
  const mnemonic = generateMnemonic(128);
  const wallet = deriveSr25519PairFromSeed(mnemonicToMiniSecret(mnemonic), "//wallet");
  const challenge = Buffer.alloc(48, 5);
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/auth/challenges")) {
      return new Response(JSON.stringify({ challenge: challenge.toString("base64") }), { status: 201 });
    }
    return new Response(JSON.stringify({ token: "access.jwt.token", refreshToken: "refresh-token" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const result = await obtainIdentitySession({
    backendUrl: "https://identity.example.test",
    mnemonic,
    fetchImpl,
  });

  assert.deepEqual(result, { token: "access.jwt.token", refreshToken: "refresh-token" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://identity.example.test/api/v1/auth/challenges");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[1].url, "https://identity.example.test/api/v1/auth/token");
  assert.equal(requests[1].options.method, "POST");
  assert.equal(requests[1].options.body, "{}");
  const headers = new Headers(requests[1].options.headers);
  assert.equal(headers.has("auth-attestation-type"), false);
  assert.equal(headers.has("auth-payload"), false);

  const clientId = new Uint8Array(Buffer.from(headers.get("auth-clientid"), "base64"));
  const proof = new Uint8Array(Buffer.from(headers.get("auth-clientproof"), "base64"));
  assert.deepEqual(clientId, wallet.publicKey);
  assert.equal(proof.length, 64);
  assert.deepEqual(new Uint8Array(Buffer.from(headers.get("auth-challenge"), "base64")), new Uint8Array(challenge));
  const body = new TextEncoder().encode("{}");
  const clientDataHash = sha256(concatBytes(challenge, clientId, sha256(body)));
  assert.equal(verifySr25519(clientDataHash, proof, clientId), true);
});

test("voucher fallback uses the same challenge/proof contract and bot wallet", async () => {
  const voucher = Buffer.alloc(32, 7).toString("base64");
  const mnemonic = generateMnemonic(128);
  const wallet = deriveSr25519PairFromSeed(mnemonicToMiniSecret(mnemonic), "//wallet");
  const challenge = Buffer.alloc(56, 9);
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/auth/challenges")) {
      return new Response(JSON.stringify({ challenge: challenge.toString("base64") }), { status: 201 });
    }
    return new Response(JSON.stringify({ token: "access.jwt.token", refreshToken: "refresh-token" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const result = await redeemIdentityVoucher({
    backendUrl: "https://identity.example.test",
    secret: voucher,
    mnemonic,
    fetchImpl,
  });

  assert.deepEqual(result, { token: "access.jwt.token", refreshToken: "refresh-token" });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, "https://identity.example.test/api/v1/auth/challenges");
  assert.equal(requests[1].url, "https://identity.example.test/api/v1/auth/token");
  assert.equal(requests[1].options.method, "POST");
  assert.equal(requests[1].options.body, "{}");
  const headers = new Headers(requests[1].options.headers);
  assert.equal(headers.get("auth-attestation-type"), "voucher");
  assert.equal(headers.get("auth-voucher-secret"), voucher);

  const clientId = new Uint8Array(Buffer.from(headers.get("auth-clientid"), "base64"));
  const proof = new Uint8Array(Buffer.from(headers.get("auth-clientproof"), "base64"));
  const requestChallenge = new Uint8Array(Buffer.from(headers.get("auth-challenge"), "base64"));
  assert.deepEqual(clientId, wallet.publicKey);
  assert.equal(proof.length, 64);
  assert.deepEqual(requestChallenge, new Uint8Array(challenge));
  const body = new TextEncoder().encode("{}");
  const clientDataHash = sha256(concatBytes(requestChallenge, clientId, sha256(body)));
  assert.equal(verifySr25519(clientDataHash, proof, clientId), true);
});

test("automatically acquired sessions are persisted and reused without minting twice", async () => {
  const mnemonic = generateMnemonic(128);
  const challenge = Buffer.alloc(48, 11);
  const future = Math.floor(Date.now() / 1000) + 3600;
  const jwt = `x.${Buffer.from(JSON.stringify({ exp: future })).toString("base64url")}.x`;
  const requests = [];
  let persisted = null;
  const fetchImpl = async (url) => {
    requests.push(String(url));
    if (String(url).endsWith("/auth/challenges")) {
      return new Response(JSON.stringify({ challenge: challenge.toString("base64") }), { status: 201 });
    }
    return new Response(JSON.stringify({ token: jwt, refreshToken: "refresh-token" }), { status: 200 });
  };

  const first = await acquireIdentitySession({
    backendUrl: "https://identity.example.test",
    mnemonic,
    persistSession: (session) => { persisted = session; },
    fetchImpl,
  });
  const second = await acquireIdentitySession({
    backendUrl: "https://identity.example.test/",
    mnemonic,
    savedSession: persisted,
    fetchImpl,
  });

  assert.equal(first.token, jwt);
  assert.equal(second.token, jwt);
  assert.deepEqual(requests, [
    "https://identity.example.test/api/v1/auth/challenges",
    "https://identity.example.test/api/v1/auth/token",
  ]);
  assert.deepEqual(persisted, {
    backendUrl: "https://identity.example.test/",
    token: jwt,
    refreshToken: "refresh-token",
  });
});

test("automatic enrollment falls back to a voucher only when the soft gate rejects it", async () => {
  const mnemonic = generateMnemonic(128);
  const voucher = Buffer.alloc(32, 13).toString("base64");
  const challenge = Buffer.alloc(48, 13).toString("base64");
  const tokenHeaders = [];
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith("/auth/challenges")) {
      return new Response(JSON.stringify({ challenge }), { status: 201 });
    }
    tokenHeaders.push(new Headers(options.headers));
    if (tokenHeaders.length === 1) {
      return new Response(JSON.stringify({ title: "Missing Authentication Headers" }), {
        status: 401,
        statusText: "Unauthorized",
      });
    }
    return new Response(JSON.stringify({ token: "voucher.jwt.token", refreshToken: "voucher-refresh" }), { status: 200 });
  };

  const result = await acquireIdentitySession({
    backendUrl: "https://identity.example.test",
    mnemonic,
    enrollmentVoucher: voucher,
    fetchImpl,
  });

  assert.deepEqual(result, {
    backendUrl: "https://identity.example.test/",
    token: "voucher.jwt.token",
    refreshToken: "voucher-refresh",
  });
  assert.equal(tokenHeaders.length, 2);
  assert.equal(tokenHeaders[0].has("auth-attestation-type"), false);
  assert.equal(tokenHeaders[1].get("auth-attestation-type"), "voucher");
  assert.equal(tokenHeaders[1].get("auth-voucher-secret"), voucher);
});

test("an expiring saved session rotates and persists its single-use refresh token", async () => {
  const expired = `x.${Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url")}.x`;
  let persisted = null;
  const fetchImpl = async (url, options) => {
    assert.equal(String(url), "https://identity.example.test/api/v1/auth/token/refresh");
    assert.deepEqual(JSON.parse(options.body), { refreshToken: "old-refresh" });
    return new Response(JSON.stringify({ token: "new.jwt.token", refreshToken: "new-refresh" }), { status: 200 });
  };

  const result = await acquireIdentitySession({
    backendUrl: "https://identity.example.test",
    savedSession: {
      backendUrl: "https://identity.example.test/",
      token: expired,
      refreshToken: "old-refresh",
    },
    persistSession: (session) => { persisted = session; },
    fetchImpl,
  });

  assert.equal(result.token, "new.jwt.token");
  assert.deepEqual(persisted, {
    backendUrl: "https://identity.example.test/",
    token: "new.jwt.token",
    refreshToken: "new-refresh",
  });
});

test("voucher enrollment rejects malformed secrets before a network request", async () => {
  let called = false;
  await assert.rejects(
    redeemIdentityVoucher({
      backendUrl: "https://identity.example.test",
      secret: "not-a-voucher",
      fetchImpl: async () => { called = true; },
    }),
    /base64-encoded 32-byte enrollment voucher/,
  );
  assert.equal(called, false);
});

test("username registration sends the acquired bearer token on the protected write", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-register-test-"));
  const proofHelper = path.join(temp, "proof-helper.mjs");
  fs.writeFileSync(
    proofHelper,
    `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ memberKey: "0x${"22".repeat(32)}", proofOfOwnership: "0xproof" }));\n`,
    { mode: 0o700 },
  );
  const requests = [];
  const mnemonic = generateMnemonic(128);
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/attester")) {
      return new Response(JSON.stringify({ attester: `0x${"33".repeat(32)}` }), { status: 200 });
    }
    return new Response(JSON.stringify({ username: "testbot.01" }), { status: 202 });
  };

  try {
    await registerIdentity({
      mnemonic,
      username: "testbot.01",
      backendUrl: "https://identity.example.test",
      bandersnatchBin: proofHelper,
      identityToken: "issued-bearer-token",
      fetchImpl,
    });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }

  assert.equal(requests.length, 2);
  assert.equal(requests[0].options.method, "GET");
  assert.equal(new Headers(requests[0].options.headers).has("authorization"), false);
  assert.equal(requests[1].url, "https://identity.example.test/api/v1/usernames");
  assert.equal(new Headers(requests[1].options.headers).get("authorization"), "Bearer issued-bearer-token");

  const body = JSON.parse(requests[1].options.body);
  const rootSeed = mnemonicToMiniSecret(mnemonic);
  const wallet = deriveSr25519PairFromSeed(rootSeed, "//wallet");
  const expectedIdentifierKey = encodeAccountEcdhKey(
    x25519PublicKeyFromPrivateKey(deriveX25519PrivateKey(rootSeed)),
  );
  assert.equal(body.identifierKey, `0x${Buffer.from(expectedIdentifierKey).toString("hex")}`);
  assert.equal(expectedIdentifierKey.length, 65);
  assert.equal(expectedIdentifierKey[0], 0);
  assert.deepEqual(expectedIdentifierKey.slice(33), new Uint8Array(32));

  const username = new TextEncoder().encode("testbot");
  const resourcesPayload = concatBytes(
    wallet.publicKey,
    new Uint8Array(32).fill(0x33),
    expectedIdentifierKey,
    Uint8Array.of(username.length << 2),
    username,
    Uint8Array.of(0),
  );
  const consumerSignature = new Uint8Array(Buffer.from(body.consumerRegistrationSignature.slice(2), "hex"));
  assert.equal(verifySr25519(resourcesPayload, consumerSignature, wallet.publicKey), true);
});

// ── Signatures in the People runtime's signing context ──────────────────
//
// Golden vectors from a fixed mnemonic (the Substrate dev phrase): its
// //wallet account and identifier key are fixed, so every signed message is
// spelled out here byte for byte. sr25519 signatures are randomized, so the
// signatures are checked by verification against those messages.
const DEV_PHRASE = "bottom drive obey lake curtain smoke basket hold race lonely fit walk";
const DEV_ACCOUNT = "846ad7491005d841a9eaae6b4a6983144c72309c474087d82ee9b20f77a2136d";
const DEV_IDENTIFIER_KEY = `0092eeed6b81dbad7601ceebea2ff74cf52527027a2e5484f2c113f84cb68a4d54${"00".repeat(32)}`;
// `PeopleLite.SigningContext` on Paseo Next (next-people-paseo 3006000).
const PASEO_SIGNING_CONTEXT = "50a0143eac8dc44969947d41ad201c0717c0456425b2631fefdcfbd7b2b23d62";
const ATTESTER = "33".repeat(32);
const MEMBER_KEY = "22".repeat(32);
const hexBytes = (hex) => new Uint8Array(Buffer.from(hex.replace(/^0x/, ""), "hex"));
// "pop:people-lite:register using" ++ account ++ ring VRF key
const GOLDEN_CANDIDATE_MESSAGE = `706f703a70656f706c652d6c6974653a7265676973746572207573696e67${DEV_ACCOUNT}${MEMBER_KEY}`;
// account ++ attester ++ identifier key ++ Vec("goldenbot") ++ None
const GOLDEN_CONSUMER_MESSAGE = `${DEV_ACCOUNT}${ATTESTER}${DEV_IDENTIFIER_KEY}24676f6c64656e626f7400`;
// Vec("pop:dotns-gateway:reserve") ++ account ++ attester ++ Vec("goldenbot") ++ Vec(identifier key) ++ None ++ u64 1765000000
const GOLDEN_DOTNS_MESSAGE = `64706f703a646f746e732d676174657761793a72657365727665${DEV_ACCOUNT}${ATTESTER}24676f6c64656e626f740501${DEV_IDENTIFIER_KEY}0040c3336900000000`;

// A proof helper that answers like the wasm one and records each message it
// is asked to prove (argv: lite-person <entropy> <message>).
function recordingProofHelper(dir) {
  const helper = path.join(dir, "proof-helper.mjs");
  const log = path.join(dir, "proved.log");
  fs.writeFileSync(helper, `#!/usr/bin/env node\nimport fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(log)}, process.argv[4] + "\\n");\nprocess.stdout.write(JSON.stringify({ memberKey: "0x${MEMBER_KEY}", proofOfOwnership: "0xproof" }));\n`, { mode: 0o700 });
  return { helper, proved: () => fs.readFileSync(log, "utf8").trim().split("\n") };
}

async function claimWith(signingContext) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-context-test-"));
  const { helper, proved } = recordingProofHelper(temp);
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith("/attester")) return new Response(JSON.stringify({ attester: `0x${ATTESTER}` }), { status: 200 });
    return new Response(JSON.stringify({ base_username: "goldenbot", digits: "07", username: "goldenbot.07", registrationOutcome: "QUEUED", queue: { queuePosition: 4, group: 1, estimatedIterationsRemaining: 2 } }), { status: 202 });
  };
  try {
    const result = await registerIdentity({ mnemonic: DEV_PHRASE, username: "goldenbot", backendUrl: "https://identity.example.test", signingContext, bandersnatchBin: helper, fetchImpl, now: () => 1_765_000_000_123 });
    return { result, body: JSON.parse(requests.at(-1).options.body), proved: proved() };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

const signed = (signatureHex, messageHex) => verifySr25519(hexBytes(messageHex), hexBytes(signatureHex), hexBytes(DEV_ACCOUNT));

test("a claim signs both account messages after the People signing context when the chain has one, and reserves the name on dotNS", async () => {
  const { result, body, proved } = await claimWith(hexBytes(PASEO_SIGNING_CONTEXT));
  assert.equal(body.candidateAccountId, "5F4Kv6oiVYwnpVT1fQh89NZWwCwtQwgz379ScQvy21Ycjyoc", "the dev phrase's //wallet account");
  assert.equal(body.identifierKey, `0x${DEV_IDENTIFIER_KEY}`);
  assert.equal(body.username, "goldenbot", "the base is claimed; the backend picks the digits");
  assert.equal(signed(body.candidateSignature, PASEO_SIGNING_CONTEXT + GOLDEN_CANDIDATE_MESSAGE), true);
  assert.equal(signed(body.candidateSignature, GOLDEN_CANDIDATE_MESSAGE), false, "not over the plain message");
  assert.equal(signed(body.consumerRegistrationSignature, PASEO_SIGNING_CONTEXT + GOLDEN_CONSUMER_MESSAGE), true);
  assert.equal(signed(body.consumerRegistrationSignature, GOLDEN_CONSUMER_MESSAGE), false, "not over the plain message");
  // The ring-VRF proof is not an account signature: it covers the plain message.
  assert.deepEqual(proved, [`0x706f703a70656f706c652d6c6974653a7265676973746572207573696e67${DEV_ACCOUNT}${"00".repeat(32)}`, `0x${GOLDEN_CANDIDATE_MESSAGE}`]);
  assert.equal(body.proofOfOwnership, "0xproof");
  // The dotNS reservation: signed now (unix seconds, a JSON integer), in the same context.
  assert.deepEqual(Object.keys(body.dotns).sort(), ["signature", "signedAt"]);
  assert.equal(body.dotns.signedAt, 1_765_000_000);
  assert.equal(signed(body.dotns.signature, PASEO_SIGNING_CONTEXT + GOLDEN_DOTNS_MESSAGE), true);
  assert.equal(signed(body.dotns.signature, GOLDEN_DOTNS_MESSAGE), false);
  assert.deepEqual([result.username, result.outcome, result.queue], ["goldenbot.07", "QUEUED", { position: 4, group: 1, estimatedIterationsRemaining: 2 }]);
  // The context is a 32-byte value; anything else is refused before any request.
  await assert.rejects(registerIdentity({ mnemonic: DEV_PHRASE, username: "goldenbot", backendUrl: "https://identity.example.test", signingContext: new Uint8Array(31), fetchImpl: async () => { throw new Error("no request expected"); } }), /signing context is 32 bytes \(got 31\)/);
});

test("a claim signs the plain messages and asks for no dotNS reservation when the chain has no signing context", async () => {
  const { result, body, proved } = await claimWith(null);
  assert.equal(signed(body.candidateSignature, GOLDEN_CANDIDATE_MESSAGE), true);
  assert.equal(signed(body.candidateSignature, PASEO_SIGNING_CONTEXT + GOLDEN_CANDIDATE_MESSAGE), false);
  assert.equal(signed(body.consumerRegistrationSignature, GOLDEN_CONSUMER_MESSAGE), true);
  assert.equal(signed(body.consumerRegistrationSignature, PASEO_SIGNING_CONTEXT + GOLDEN_CONSUMER_MESSAGE), false);
  assert.equal(proved.at(-1), `0x${GOLDEN_CANDIDATE_MESSAGE}`);
  assert.equal("dotns" in body, false);
  assert.equal(result.username, "goldenbot.07");
});

test("the dotNS reservation message matches the backend's golden vector", () => {
  // device-uniqueness-backend-community crates/device-attestation/src/dotns.rs
  // `reservation_message_matches_the_golden_vectors` (reserved name None).
  const candidate = hexBytes("f68c00ac42085e1cc2624a084793d65f83be81149170f6a1460f2cdd3916fc4e");
  const message = dotnsReservationMessage({
    accountId: candidate,
    attester: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
    identifierKey: Uint8Array.from({ length: 65 }, (_, i) => (i * 3) % 251),
    base: "goldenname",
    signedAt: 1_750_000_000,
  });
  assert.equal(Buffer.from(message).toString("hex"), "64706f703a646f746e732d676174657761793a72657365727665f68c00ac42085e1cc2624a084793d65f83be81149170f6a1460f2cdd3916fc4e0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f2028676f6c64656e6e616d650501000306090c0f1215181b1e2124272a2d303336393c3f4245484b4e5154575a5d606366696c6f7275787b7e8184878a8d909396999c9fa2a5a8abaeb1b4b7babdc00080e14e6800000000");
  // The backend's golden signature (plain form) verifies over it.
  assert.equal(verifySr25519(message, hexBytes("f6ea04a6f4dcd733f0a092a9a56a95702a351542fc9ea98e8d0025a7e1babf1923c3cbe21d56065daf3321c4955fb01b4e507f4142375168ddf2d6792332e780"), candidate), true);
});

test("PAYMENT_REQUIRED is a final refusal: registerIdentity rejects and reregisterIdentity reports it without a second claim", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-declined-test-"));
  const helper = fakeProofHelper(temp);
  let claims = 0;
  const fetchImpl = async (url) => {
    if (String(url).endsWith("/attester")) return new Response(JSON.stringify({ attester: `0x${ATTESTER}` }), { status: 200 });
    claims += 1;
    return new Response(JSON.stringify({ registrationOutcome: "PAYMENT_REQUIRED" }), { status: 200 });
  };
  try {
    await assert.rejects(registerIdentity({ mnemonic: DEV_PHRASE, username: "goldenbot", backendUrl: "https://identity.example.test", bandersnatchBin: helper, fetchImpl }), (error) => {
      assert.match(error.message, /declined this registration \(PAYMENT_REQUIRED\)/);
      assert.equal(error.registrationOutcome, "PAYMENT_REQUIRED");
      return true;
    });
    const contexts = [];
    const directory = { identifierKeyFor: async () => null, signingContext: async () => { contexts.push(PASEO_SIGNING_CONTEXT); return hexBytes(PASEO_SIGNING_CONTEXT); } };
    claims = 0;
    const refused = await reregisterIdentity({ mnemonic: DEV_PHRASE, username: "goldenbot.78", backendUrl: "https://identity.example.test", directory, bandersnatchBin: helper, fetchImpl });
    assert.deepEqual([refused.outcome, refused.status, refused.registrationOutcome, claims, contexts.length], ["refused", 200, "PAYMENT_REQUIRED", 1, 1], "one claim, signed in the directory's context");
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// A virtual clock: `sleep` advances it, so a wait of minutes runs at once.
function virtualClock() {
  let t = 1_000_000;
  const sleeps = [];
  return { now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, sleeps };
}

test("waitForAttestation follows a queued claim: 10 s backing off to 60 s, a Retry-After honored, the chain's pace once it leaves", async () => {
  const clock = virtualClock();
  const answers = [
    () => new Response(JSON.stringify({ queuePosition: 5, group: 1, estimatedIterationsRemaining: 4 }), { status: 200 }),
    () => new Response(JSON.stringify({ queuePosition: 2, group: 1, estimatedIterationsRemaining: 1 }), { status: 200 }),
    () => new Response(JSON.stringify({ error: "Rate limit exceeded." }), { status: 429, headers: { "retry-after": "90" } }),
    () => new Response(JSON.stringify({ queuePosition: 1, group: 1, estimatedIterationsRemaining: 0 }), { status: 200 }),
    () => { onChain = true; return new Response(JSON.stringify({ error: "No queue entry found" }), { status: 404 }); },
  ];
  let onChain = false;
  let chainReads = 0;
  const directory = { identifierKeyFor: async () => { chainReads += 1; return onChain ? `0x${DEV_IDENTIFIER_KEY}` : null; } };
  const requests = [];
  const fetchImpl = async (url, options) => { requests.push([String(url), new Headers(options.headers).get("authorization")]); return answers.shift()(); };
  const standings = [];
  const attested = await waitForAttestation(directory, `0x${DEV_ACCOUNT}`, {
    timeoutMs: 600_000, pollMs: 5_000, now: clock.now, sleep: clock.sleep,
    queue: { backendUrl: "https://identity.example.test", identityToken: "claim.bearer", fetchImpl },
    onQueue: (standing) => standings.push(standing.queued ? standing.position : "left"),
  });
  assert.equal(attested, true);
  assert.deepEqual(clock.sleeps, [10_000, 20_000, 90_000, 60_000, 5_000]);
  assert.deepEqual(standings, [5, 2, 1, "left"], "a refused read reports nothing");
  assert.equal(chainReads, 6);
  assert.deepEqual(requests[0], ["https://identity.example.test/api/v1/registration/queue", "Bearer claim.bearer"]);
});

test("waitForAttestation stops at its deadline while queued, and stops reading the queue once the bearer is refused", async () => {
  const clock = virtualClock();
  const standing = async () => new Response(JSON.stringify({ queuePosition: 9, group: 1, estimatedIterationsRemaining: 7 }), { status: 200 });
  const directory = { identifierKeyFor: async () => null };
  let last = null;
  const attested = await waitForAttestation(directory, `0x${DEV_ACCOUNT}`, { timeoutMs: 45_000, now: clock.now, sleep: clock.sleep, queue: { backendUrl: "https://identity.example.test", identityToken: "t", fetchImpl: standing }, onQueue: (s) => { last = s; } });
  assert.equal(attested, false);
  assert.deepEqual(clock.sleeps, [10_000, 20_000, 15_000], "the last wait ends at the deadline");
  assert.deepEqual(last, { queued: true, position: 9, group: 1, estimatedIterationsRemaining: 7 });

  const expired = virtualClock();
  let queueReads = 0;
  const unauthorized = async () => { queueReads += 1; return new Response(JSON.stringify({ error: "token expired" }), { status: 401 }); };
  await waitForAttestation(directory, `0x${DEV_ACCOUNT}`, { timeoutMs: 20_000, pollMs: 5_000, now: expired.now, sleep: expired.sleep, queue: { backendUrl: "https://identity.example.test", identityToken: "t", fetchImpl: unauthorized } });
  assert.equal(queueReads, 1);
  assert.deepEqual(expired.sleeps, [5_000, 5_000, 5_000, 5_000], "the chain's pace after the refusal");

  await assert.rejects(registrationQueueStanding({ backendUrl: "https://identity.example.test", identityToken: "t", fetchImpl: async () => new Response("{}", { status: 200 }) }), /returned no position/);
});

// A proof helper that answers like the wasm one, so the claim can be built
// without the ring-VRF crypto.
function fakeProofHelper(dir) {
  const helper = path.join(dir, "proof-helper.mjs");
  fs.writeFileSync(helper, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ memberKey: "0x${"22".repeat(32)}", proofOfOwnership: "0xproof" }));\n`, { mode: 0o700 });
  return helper;
}

test("deriveIdentityKeys is the identity a claim publishes: same account, same identifier key, a signing key the wallet accepts", () => {
  const mnemonic = generateMnemonic(128);
  const keys = deriveIdentityKeys(mnemonic);
  const rootSeed = mnemonicToMiniSecret(mnemonic);
  const wallet = deriveSr25519PairFromSeed(rootSeed, "//wallet");
  assert.deepEqual(keys.accountId, wallet.publicKey);
  assert.equal(keys.account, `0x${Buffer.from(wallet.publicKey).toString("hex")}`);
  assert.equal(keys.walletPrivateKey.length, 64);
  assert.deepEqual(keys.identifierKey, encodeAccountEcdhKey(x25519PublicKeyFromPrivateKey(deriveX25519PrivateKey(rootSeed))));
  assert.deepEqual(keys.chatPublicKey, x25519PublicKeyFromPrivateKey(keys.chatPrivateKey));
  const message = new TextEncoder().encode("statement");
  assert.equal(verifySr25519(message, keys.sign(message), keys.accountId), true);
  assert.deepEqual(deriveIdentityKeys(mnemonic).identifierKey, keys.identifierKey, "deterministic");
});

// After a chain reset the backend still holds the username; the chain does
// not. Each outcome of a second claim is reported as the backend gave it.
test("reregisterIdentity: on-chain, claimed with the old digits, renamed by the backend, the old number refused then a new one, refused", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-reregister-test-"));
  const helper = fakeProofHelper(temp);
  const mnemonic = generateMnemonic(128);
  const { account } = deriveIdentityKeys(mnemonic);
  const backendUrl = "https://identity.example.test";
  const claims = [];
  const backend = (answer) => async (url, options) => {
    if (String(url).endsWith("/attester")) return new Response(JSON.stringify({ attester: `0x${"33".repeat(32)}` }), { status: 200 });
    claims.push(JSON.parse(options.body));
    return answer();
  };
  const directoryHolding = (key) => ({ identifierKeyFor: async (hex) => (hex === account ? key : null) });
  try {
    // Still on the chain: no claim is made.
    const kept = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(`0x00${"44".repeat(32)}${"00".repeat(32)}`), bandersnatchBin: helper, fetchImpl: backend(() => { throw new Error("must not claim"); }) });
    assert.deepEqual(kept, { outcome: "on-chain", account, username: "macbot.78" });
    assert.equal(claims.length, 0);

    // The chain forgot it; the backend accepts the same number again.
    const same = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ username: "macbot.78" }), { status: 202 })) });
    assert.deepEqual(same, { outcome: "claimed", account, username: "macbot.78", renamed: false, refusedDigits: null, registration: null, queue: null });
    assert.deepEqual([claims[0].username, claims[0].preferredDigits], ["macbot", "78"], "the old digits are asked for");

    // The backend will not reuse the number and assigns another.
    const renamed = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ username: "macbot.91" }), { status: 202 })) });
    assert.deepEqual(renamed, { outcome: "claimed", account, username: "macbot.91", renamed: true, refusedDigits: null, registration: null, queue: null });
    // A number chosen by the operator overrides the old one.
    await reregisterIdentity({ mnemonic, username: "macbot.78", digits: "12", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ username: "macbot.12" }), { status: 202 })) });
    assert.equal(claims.at(-1).preferredDigits, "12");

    // The backend refuses the old number (409, as Paseo Next does): a second
    // claim lets it assign one, and the refusal is carried along.
    claims.length = 0;
    const answers = [() => new Response(JSON.stringify({ error: "Preferred digits 78 already taken for username macbot" }), { status: 409, statusText: "Conflict" }), () => new Response(JSON.stringify({ username: "macbot.19" }), { status: 202 })];
    const fallback = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => answers.shift()()) });
    assert.deepEqual([fallback.outcome, fallback.username, fallback.renamed], ["claimed", "macbot.19", true]);
    assert.match(fallback.refusedDigits, /Preferred digits 78 already taken/);
    assert.deepEqual(claims.map((c) => c.preferredDigits), ["78", undefined], "the old number first, then the backend's pick");
    // A pinned number is not given up on.
    claims.length = 0;
    const pinned = await reregisterIdentity({ mnemonic, username: "macbot.78", digits: "12", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ error: "taken" }), { status: 409, statusText: "Conflict" })) });
    assert.deepEqual([pinned.outcome, claims.length], ["refused", 1]);

    // The backend refuses both: the last answer is reported, not retried further.
    claims.length = 0;
    const refused = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ error: "Username already assigned" }), { status: 409, statusText: "Conflict" })) });
    assert.deepEqual([refused.outcome, refused.status, refused.username, claims.length], ["refused", 409, "macbot.78", 2]);
    assert.match(refused.detail, /409 Conflict/);
    assert.match(refused.detail, /Username already assigned/);
    // A refusal that is not about the number is final.
    claims.length = 0;
    const gated = await reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => new Response(JSON.stringify({ error: "platform attestation required" }), { status: 401, statusText: "Unauthorized" })) });
    assert.deepEqual([gated.outcome, gated.status, claims.length], ["refused", 401, 1]);

    // No answer at all is not a backend decision.
    await assert.rejects(reregisterIdentity({ mnemonic, username: "macbot.78", backendUrl, directory: directoryHolding(null), bandersnatchBin: helper, fetchImpl: backend(() => { throw new Error("ECONNRESET"); }) }), /ECONNRESET/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// The backend's search route: the one username read it keeps. The chain
// pads a lite number to two digits and answers UsernameOwnerOf only for that
// form, so every hit is normalised to it here, once, for every caller.
test("canonicalUsername pads a lite number to the chain's two digits and leaves everything else alone", () => {
  assert.equal(canonicalUsername("shawntabrizi.1"), "shawntabrizi.01");
  assert.equal(canonicalUsername("alice.06"), "alice.06");
  assert.equal(canonicalUsername("sandboxalice.80"), "sandboxalice.80");
  assert.equal(canonicalUsername(" alice "), "alice", "a full username has no number");
  assert.equal(canonicalUsername("alice.123"), "alice.123", "not a lite number: untouched");
});

const SEARCH_ACCOUNT = "5GnEFZQ7PPpk5i9bQkNqLzmzKqnXPx31PyPx15BeB8EBgQhr"; // shawntabrizi.01 on devnet
const SEARCH_ACCOUNT_HEX = "0xd09c501e147cd741bdfee3ed6b88ee4a5d6ab4a1c68d0c6d1b270193f7cac715";

test("searchUsernames follows nextCursor, normalises each hit to the chain's form and drops what it cannot name", async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), headers: new Headers(options?.headers ?? {}) });
    const cursor = new URL(String(url)).searchParams.get("cursor");
    if (cursor === "p2") return new Response(JSON.stringify({ usernames: [{ accountId: SEARCH_ACCOUNT, username: "shawnbot.7", status: "ASSIGNED" }, { accountId: "not-an-address", username: "shawnx.01" }, { username: "no-account" }], nextCursor: null }), { status: 200 });
    return new Response(JSON.stringify({ usernames: [{ accountId: SEARCH_ACCOUNT, username: "shawntabrizi.1", status: "ASSIGNED", createdAt: "2026-07-24T15:27:56.090Z", updatedAt: "2026-09-05T19:52:24.281Z" }], nextCursor: "p2" }), { status: 200 });
  };
  const hits = await searchUsernames({ backendUrl: "https://identity.example.test", prefix: "shawn", fetchImpl });
  assert.deepEqual(requests.map((r) => r.url), [
    "https://identity.example.test/api/v1/usernames/search?prefix=shawn&limit=100",
    "https://identity.example.test/api/v1/usernames/search?prefix=shawn&limit=100&cursor=p2",
  ]);
  assert.equal(requests[0].headers.has("proof-of-compute"), false, "no puzzle unless the backend asks");
  assert.deepEqual(hits, [
    { username: "shawntabrizi.01", account: SEARCH_ACCOUNT_HEX, address: SEARCH_ACCOUNT, status: "ASSIGNED", createdAt: "2026-07-24T15:27:56.090Z", updatedAt: "2026-09-05T19:52:24.281Z" },
    { username: "shawnbot.07", account: SEARCH_ACCOUNT_HEX, address: SEARCH_ACCOUNT, status: "ASSIGNED", createdAt: null, updatedAt: null },
  ]);
  // The page cap bounds a runaway cursor.
  const looping = async (url) => new Response(JSON.stringify({ usernames: [{ accountId: SEARCH_ACCOUNT, username: "loop.01" }], nextCursor: "again" }), { status: 200 });
  assert.equal((await searchUsernames({ backendUrl: "https://identity.example.test", prefix: "loop", fetchImpl: looping, maxPages: 3 })).length, 3);
  await assert.rejects(searchUsernames({ backendUrl: "https://identity.example.test", prefix: "x", fetchImpl: async () => new Response(JSON.stringify({ error: "boom" }), { status: 500 }) }), /search failed \(500\): boom/);
  await assert.rejects(searchUsernames({ backendUrl: "https://identity.example.test", prefix: "x", fetchImpl: async () => new Response("[]", { status: 200 }) }), /returned no list/);
});

test("proof of compute: the backend's work vectors, a mined header the verifier accepts, and a bound on the work", () => {
  // From device-uniqueness-backend crates/username-indexer/src/poc/solution.rs `matches_the_legacy_work_vectors`.
  const puzzle = { sessionId: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", timestamp: 1_700_000_000_000, difficulty: 4, checksum: "c8828951fd6c123fdbf6501f111d27dd3f260839344a7370e0dd8f20e2c40482" };
  assert.equal(proofOfComputeWork(puzzle, 0), 3);
  assert.equal(proofOfComputeWork(puzzle, 12_345), 0);
  const header = solveProofOfCompute(puzzle);
  const [sessionId, timestamp, difficulty, counter, checksum] = Buffer.from(header, "base64").toString("utf8").split(":");
  assert.deepEqual([sessionId, timestamp, difficulty, checksum], [puzzle.sessionId, "1700000000000", "4", puzzle.checksum], "the header is sessionId:timestamp:difficulty:counter:checksum");
  assert.ok(proofOfComputeWork(puzzle, Number(counter)) >= 4, "the counter reaches the difficulty");
  assert.ok(Number(counter) > 0 && proofOfComputeWork(puzzle, Number(counter) - 1) < 4 || Number(counter) === 0, "the smallest such counter, as the reference miner finds it");
  assert.throws(() => solveProofOfCompute({ ...puzzle, difficulty: 30 }), /asks for 30 bits of work; this client solves up to 24/);
  assert.throws(() => solveProofOfCompute({ ...puzzle, sessionId: "nope" }), /not a UUID/);
  assert.throws(() => solveProofOfCompute({ ...puzzle, checksum: 7 }), /malformed puzzle/);
});

test("searchUsernames answers a 402 with a solved single-use puzzle and a 429 with one retry after Retry-After", async () => {
  const puzzle = { sessionId: "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", timestamp: 1_700_000_000_000, difficulty: 8, checksum: "ab".repeat(32) };
  const seen = [];
  let issued = 0;
  const gated = async (url, options) => {
    const headers = new Headers(options?.headers ?? {});
    if (String(url).endsWith("/api/v1/poc/issue")) { issued += 1; return new Response(JSON.stringify(puzzle), { status: 201 }); }
    const proof = headers.get("proof-of-compute");
    seen.push(proof);
    if (!proof) return new Response(JSON.stringify({ error: "Proof of compute required." }), { status: 402 });
    const [, , , counter] = Buffer.from(proof, "base64").toString("utf8").split(":");
    if (proofOfComputeWork(puzzle, Number(counter)) < puzzle.difficulty) return new Response(JSON.stringify({ error: "insufficient difficulty" }), { status: 402 });
    return new Response(JSON.stringify({ usernames: [{ accountId: SEARCH_ACCOUNT, username: "shawntabrizi.1" }], nextCursor: null }), { status: 200 });
  };
  const hits = await searchUsernames({ backendUrl: "https://identity.example.test", prefix: "shawn", fetchImpl: gated });
  assert.deepEqual([hits.length, hits[0].username, issued, seen.length, seen[0]], [1, "shawntabrizi.01", 1, 2, null], "one puzzle, presented on the retry only");
  // A proof the backend still refuses is not retried blindly.
  const refusing = async (url) => (String(url).endsWith("/poc/issue") ? new Response(JSON.stringify(puzzle), { status: 201 }) : new Response(JSON.stringify({ error: "checksum mismatch" }), { status: 402 }));
  await assert.rejects(searchUsernames({ backendUrl: "https://identity.example.test", prefix: "x", fetchImpl: refusing }), /refused the proof of compute: checksum mismatch/);

  const waits = [];
  let calls = 0;
  const limited = async () => (++calls === 1
    ? new Response(JSON.stringify({ error: "Rate limit exceeded." }), { status: 429, headers: { "retry-after": "2" } })
    : new Response(JSON.stringify({ usernames: [], nextCursor: null }), { status: 200 }));
  assert.deepEqual(await searchUsernames({ backendUrl: "https://identity.example.test", prefix: "x", fetchImpl: limited, sleep: async (ms) => waits.push(ms) }), []);
  assert.deepEqual([calls, waits], [2, [2000]], "waited the Retry-After once");
  const always = async () => new Response(JSON.stringify({ error: "Rate limit exceeded. Please retry after 60 seconds." }), { status: 429, headers: { "retry-after": "60" } });
  const capped = [];
  await assert.rejects(searchUsernames({ backendUrl: "https://identity.example.test", prefix: "x", fetchImpl: always, sleep: async (ms) => capped.push(ms) }), /rate limited: Rate limit exceeded/);
  assert.deepEqual(capped, [30_000], "a long Retry-After is capped, and a second 429 is the caller's to handle");
});

// On a network with DotNS, attested is not enough: the app looks peers up in
// DotNS alone, so a bot without a DotNS name cannot be found or messaged.
test("waitForAttestation waits for DotNS to list the bot where the directory reads DotNS", async () => {
  let t = 0;
  const now = () => t;
  const sleep = async (ms) => { t += ms; };
  let listedAt = 15_000;
  const directory = {
    identifierKeyFor: async () => `0x00${"44".repeat(32)}${"00".repeat(32)}`,
    dotnsName: async () => (t >= listedAt ? { label: "mybot.70", chatKey: "0x00" } : null),
  };
  assert.equal(await waitForAttestation(directory, `0x${DEV_ACCOUNT}`, { timeoutMs: 60_000, pollMs: 5_000, now, sleep }), true);
  assert.ok(t >= 15_000, "returned only once DotNS listed it");
  t = 0; listedAt = Infinity;
  assert.equal(await waitForAttestation(directory, `0x${DEV_ACCOUNT}`, { timeoutMs: 20_000, pollMs: 5_000, now, sleep }), false, "never listed: not confirmed");
  t = 0;
  const noDotns = { identifierKeyFor: directory.identifierKeyFor };
  assert.equal(await waitForAttestation(noDotns, `0x${DEV_ACCOUNT}`, { timeoutMs: 20_000, pollMs: 5_000, now, sleep }), true, "no DotNS reader: attested is enough");
});

test("reregisterIdentity claims again, with the same number, a bot that is attested but not in DotNS", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-reregister-dotns-"));
  const helper = fakeProofHelper(temp);
  const mnemonic = generateMnemonic(128);
  const { account } = deriveIdentityKeys(mnemonic);
  const claims = [];
  const fetchImpl = async (url, options) => {
    if (String(url).endsWith("/attester")) return new Response(JSON.stringify({ attester: `0x${"33".repeat(32)}` }), { status: 200 });
    claims.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ username: "oldbot.42" }), { status: 202 });
  };
  const context = new Uint8Array(32).fill(7);
  const attested = { identifierKeyFor: async () => `0x00${"44".repeat(32)}${"00".repeat(32)}`, signingContext: async () => context };
  try {
    const listed = await reregisterIdentity({ mnemonic, username: "oldbot.42", backendUrl: "https://identity.example.test", directory: { ...attested, dotnsName: async () => ({ label: "oldbot.42", chatKey: "0x00" }) }, bandersnatchBin: helper, fetchImpl });
    assert.equal(listed.outcome, "on-chain");
    assert.equal(claims.length, 0);
    const hidden = await reregisterIdentity({ mnemonic, username: "oldbot.42", newNumber: true, backendUrl: "https://identity.example.test", directory: { ...attested, dotnsName: async () => null }, bandersnatchBin: helper, fetchImpl });
    assert.equal(hidden.outcome, "claimed");
    assert.equal(hidden.missingDotns, true);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].preferredDigits, "42", "keeps its number even with --new-number: the name is already on People");
    assert.ok(claims[0].dotns?.signature, "the claim carries the dotNS reservation");
    assert.equal(account.length, 66);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
