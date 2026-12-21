// PeopleLite.register_with_fee: what pca builds and sends (lib/paid-registration.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { verify } from "@scure/sr25519";
import { generateMnemonic } from "@polkadot-labs/hdkd-helpers";
import { buildPaidRegistration, dispatchErrorName, dryRunPaidRegistration, encodeRegisterWithFeeCall, paidThrottleState, parsePaidUsername } from "../lib/paid-registration.mjs";
import { consumerRegistrationMessage, deriveIdentityKeys } from "../lib/register.mjs";

test("a paid username is base.NN: 6+ lowercase letters, 2+ digits", () => {
  assert.deepEqual(parsePaidUsername("@mybotty.42"), { username: "mybotty.42", base: "mybotty", digits: "42" });
  assert.equal(parsePaidUsername("mybotty.123").digits, "123");
  for (const bad of ["mybotty", "short.12", "MyBotty.12", "mybotty.1"]) assert.throws(() => parsePaidUsername(bad));
});

test("the throttle follows the pallet: free below the threshold, per-period count above", () => {
  assert.deepEqual(paidThrottleState({ count: 10, threshold: 20, period: 86400, perPeriod: 10, window: null, nowSecs: 0 }), { throttled: false, left: null, resetsInSecs: null });
  assert.deepEqual(paidThrottleState({ count: 30, threshold: 20, period: 0, perPeriod: 10, window: null, nowSecs: 0 }).throttled, false);
  const now = 86400 * 5 + 100;
  assert.deepEqual(paidThrottleState({ count: 30, threshold: 20, period: 86400, perPeriod: 10, window: { period: 5, registrations: 7 }, nowSecs: now }), { throttled: true, left: 3, resetsInSecs: 86300 });
  assert.equal(paidThrottleState({ count: 30, threshold: 20, period: 86400, perPeriod: 10, window: { period: 4, registrations: 10 }, nowSecs: now }).left, 10, "an older window counts as empty");
});

const fake = () => ({
  ringVrfKey: new Uint8Array(32).fill(1),
  proofOfOwnership: new Uint8Array(64).fill(2),
  consumerSignature: new Uint8Array(64).fill(3),
  accountId: new Uint8Array(32).fill(4),
  identifierKey: new Uint8Array(65).fill(5),
  username: "abcdefg.12",
});

test("call bytes: pallet, call, key, proof, Some, Sr25519 signature, account, identifier key, username, None", () => {
  const call = encodeRegisterWithFeeCall({ palletIndex: 62, callIndex: 3, registration: fake(), withUsername: true });
  const name = new TextEncoder().encode("abcdefg.12");
  const expected = Uint8Array.from([62, 3, ...new Uint8Array(32).fill(1), ...new Uint8Array(64).fill(2), 1, 1, ...new Uint8Array(64).fill(3), ...new Uint8Array(32).fill(4), ...new Uint8Array(65).fill(5), name.length << 2, ...name, 0]);
  assert.deepEqual(call, expected);
  const noName = encodeRegisterWithFeeCall({ palletIndex: 62, callIndex: 3, registration: fake(), withUsername: false });
  assert.equal(noName.length, expected.length - 1 - name.length - 1, "after #129: no username, no reserved name");
  assert.throws(() => encodeRegisterWithFeeCall({ palletIndex: 62, callIndex: 3, registration: { ...fake(), username: null }, withUsername: true }));
});

test("the consumer signature covers (account, account as verifier, identifier key, base, None) in the signing context", async () => {
  const mnemonic = generateMnemonic();
  const context = new Uint8Array(32).fill(9);
  const r = await buildPaidRegistration({ mnemonic, username: "mybotty.42", signingContext: context });
  const keys = deriveIdentityKeys(mnemonic);
  assert.deepEqual(r.accountId, keys.accountId);
  assert.equal(r.ringVrfKey.length, 32);
  assert.equal(r.proofOfOwnership.length, 64);
  const payload = consumerRegistrationMessage({ accountId: keys.accountId, attester: keys.accountId, identifierKey: keys.identifierKey, base: "mybotty" });
  assert.equal(verify(Uint8Array.from([...context, ...payload]), r.consumerSignature, keys.accountId), true);
  assert.equal(verify(payload, r.consumerSignature, keys.accountId), false, "never the plain payload when the runtime has a context");
});

// A papi unsafe api that answers the two runtime calls the dry run makes.
const fakeDryApi = ({ dry, info = { partial_fee: 15_904_061n } }) => ({
  txFromCallData: async () => ({ decodedCall: { type: "PeopleLite", value: { type: "register_with_fee" } } }),
  apis: {
    DryRunApi: { dry_run_call: async () => dry },
    TransactionPaymentCallApi: { query_call_info: async () => info },
  },
});

test("the dry run reads the fee from the candidate's Balances.Transfer, and the transaction fee", async () => {
  const { ss58Address } = await import("@polkadot-labs/hdkd-helpers");
  const me = new Uint8Array(32).fill(4);
  const other = new Uint8Array(32).fill(8);
  const ev = (from, amount) => ({ type: "Balances", value: { type: "Transfer", value: { from: ss58Address(from, 0), to: ss58Address(other, 0), amount } } });
  const api = fakeDryApi({ dry: { success: true, value: { execution_result: { success: true, value: {} }, emitted_events: [
    { type: "System", value: { type: "NewAccount", value: {} } },
    ev(me, 750_000_000_000n),
    ev(other, 5n), // not the candidate's transfer
  ] } } });
  const r = await dryRunPaidRegistration(api, new Uint8Array([62, 3]), "0x" + "04".repeat(32));
  assert.deepEqual(r, { ok: true, error: null, fee: 750_000_000_000n, txFee: 15_904_061n });
});

test("the dry run reports the runtime's refusal by name", async () => {
  const refused = (error) => fakeDryApi({ dry: { success: true, value: { execution_result: { success: false, value: { error } }, emitted_events: [] } } });
  const limit = await dryRunPaidRegistration(refused({ type: "Module", value: { type: "PeopleLite", value: { type: "PaidRegistrationLimitReached" } } }), new Uint8Array([62, 3]), "0x" + "04".repeat(32));
  assert.equal(limit.ok, false);
  assert.equal(limit.error, "PeopleLite.PaidRegistrationLimitReached");
  assert.equal((await dryRunPaidRegistration(refused({ type: "Token", value: { type: "FundsUnavailable" } }), new Uint8Array([62, 3]), "0x" + "04".repeat(32))).error, "Token.FundsUnavailable");
  assert.equal(dispatchErrorName({ type: "BadOrigin" }), "BadOrigin");
});
