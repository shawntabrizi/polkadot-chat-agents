// Paid registration: `PeopleLite.register_with_fee` on the People chain.
//
// The bot account pays the runtime's registration fee (not refunded) and
// becomes a lite person by itself: no identity backend, no attester, no
// voucher. With the consumer registration in the same call it also gets its
// chat key and the lite statement allowance, the same as the attested path.
// Source: paritytech/individuality-community pallets/people-lite.
//
// The call's shape is read from the live metadata, because it changes:
//   - up to release v0.3.7 (Paseo Next 3007000, Polkadot 2007002, checked
//     2026-12-18) the consumer registration carries `username` and
//     `reserved_username`, so the call also claims an on-chain lite username;
//   - after #129 ("Usernames removed from pallets resources and people-lite")
//     it carries only signature, account and identifier key: no name.
// The call is encoded by hand (pallet and call index from the metadata):
// papi's typed builder refused it on People Next ("Incompatible runtime
// entry", vault skill dev-accounts, 2026-10-21).
//
// What it does NOT give: a dotNS name. `DotnsGateway.reserve_name` (the
// `name.NN` label the app's search lists) takes an attester, and
// `register_name` is for full persons only.
//
// Limits (the pallet's throttle): from `PaidRegistrationThreshold` lite
// people on, at most `PaidRegistrationsPerPeriod` paid registrations per
// `PaidRegistrationPeriod` seconds, network-wide; and at most `MaxLitePeople`.
// Paseo Next reports them through view functions; Polkadot 2007002 has none
// (its defaults, polkadot-fellows/runtimes v2.7.2 parameters.rs: fee 75 DOT,
// threshold 2,000, 10 per day, cap 10,000).

import { ss58Address, ss58Decode } from "@polkadot-labs/hdkd-helpers";
import { getPolkadotSigner } from "polkadot-api/signer";
import { decAnyMetadata, unifyMetadata } from "@polkadot-api/substrate-bindings";
import { getLookupFn } from "@polkadot-api/metadata-builders";
import { candidateMessage, consumerRegistrationMessage, deriveIdentityKeys, runLitePerson } from "./register.mjs";

const hexToBytes = (hex) => Uint8Array.from(String(hex).replace(/^0x/i, "").match(/../g)?.map((b) => Number.parseInt(b, 16)) ?? []);
const bytesToHex = (b) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;
const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const compactLen = (n) => {
  if (n < 1 << 6) return Uint8Array.of(n << 2);
  if (n < 1 << 14) { const v = (n << 2) | 1; return Uint8Array.of(v & 0xff, (v >> 8) & 0xff); }
  throw new Error("compact length too large");
};
const MULTISIG_SR25519 = 1; // MultiSignature::Sr25519

/** A lite username: >= 6 lowercase letters, a dot, >= 2 digits (the runtime's `is_lite_person_label`). */
export function parsePaidUsername(raw) {
  const m = /^([a-z]{6,})\.(\d{2,})$/.exec(String(raw ?? "").trim().replace(/^@/, ""));
  if (!m) throw new Error(`a paid registration needs a full lite username, base.NN (at least 6 lowercase letters, then 2+ digits); got "${raw}"`);
  return { username: `${m[1]}.${m[2]}`, base: m[1], digits: m[2] };
}

/**
 * Everything `register_with_fee` carries, signed by the bot's //wallet key.
 * `signingContext`: People's `PeopleLite.SigningContext` (32 bytes) or null.
 * The consumer payload names the bot itself as the verifier (the pallet
 * passes the signed candidate in both positions).
 */
export async function buildPaidRegistration({ mnemonic, username = null, signingContext = null, bandersnatchBin = null }) {
  const { accountId, sign, identifierKey, liteEntropy } = deriveIdentityKeys(mnemonic);
  const context = signingContext == null ? null : (signingContext instanceof Uint8Array ? signingContext : hexToBytes(signingContext));
  const inContext = (m) => (context ? concatBytes(context, m) : m);
  const memberOnly = await runLitePerson(bandersnatchBin, bytesToHex(liteEntropy), bytesToHex(candidateMessage(accountId, new Uint8Array(32))));
  const ringVrfKey = hexToBytes(memberOnly.memberKey);
  const litePerson = await runLitePerson(bandersnatchBin, bytesToHex(liteEntropy), bytesToHex(candidateMessage(accountId, ringVrfKey)));
  const proofOfOwnership = hexToBytes(litePerson.proofOfOwnership);
  const parsed = username == null ? null : parsePaidUsername(username);
  // v0.3.7 payload: (account, verifier, identifier key, base without digits, reserved = None).
  // After #129: (account, verifier, identifier key).
  const payload = parsed
    ? consumerRegistrationMessage({ accountId, attester: accountId, identifierKey, base: parsed.base })
    : concatBytes(accountId, accountId, identifierKey);
  return {
    accountId,
    account: bytesToHex(accountId),
    identifierKey,
    ringVrfKey,
    proofOfOwnership,
    username: parsed?.username ?? null,
    consumerSignature: sign(inContext(payload)),
  };
}

/** The call bytes: pallet, call, ring key, proof, Some(consumer registration). */
export function encodeRegisterWithFeeCall({ palletIndex, callIndex, registration, withUsername }) {
  const { ringVrfKey, proofOfOwnership, consumerSignature, accountId, identifierKey, username } = registration;
  if (ringVrfKey.length !== 32) throw new Error("ring VRF key must be 32 bytes");
  if (proofOfOwnership.length !== 64) throw new Error("proof of ownership must be 64 bytes");
  if (identifierKey.length !== 65) throw new Error("identifier key must be 65 bytes");
  if (withUsername && !username) throw new Error("this runtime's paid registration takes a username (base.NN)");
  const name = withUsername ? new TextEncoder().encode(username) : null;
  return concatBytes(
    Uint8Array.of(palletIndex, callIndex),
    ringVrfKey,
    proofOfOwnership,
    Uint8Array.of(1), // Some(LiteConsumerRegistrationParams)
    Uint8Array.of(MULTISIG_SR25519), consumerSignature,
    accountId,
    identifierKey,
    ...(withUsername ? [compactLen(name.length), name, Uint8Array.of(0)] : []), // username, reserved_username: None
  );
}

/**
 * The pallet's throttle, as `throttle_paid_registration` computes it.
 * Returns { throttled, left, resetsInSecs }; left is null when unlimited.
 */
export function paidThrottleState({ count, threshold, period, perPeriod, window, nowSecs }) {
  if (!period || count < threshold) return { throttled: false, left: null, resetsInSecs: null };
  const current = Math.floor(nowSecs / period);
  const used = window && window.period === current ? window.registrations : 0;
  return { throttled: true, left: Math.max(0, perPeriod - used), resetsInSecs: (current + 1) * period - nowSecs };
}

// The call's place and shape in the live runtime.
async function callShape(api) {
  const raw = await api.apis.Metadata.metadata_at_version(16);
  const m = unifyMetadata(decAnyMetadata(raw?.asBytes ? raw.asBytes() : raw));
  const pallet = m.pallets.find((p) => p.name === "PeopleLite");
  if (!pallet?.calls) throw new Error("this network's People runtime has no PeopleLite calls: no paid registration");
  const lookup = getLookupFn(m);
  const calls = lookup(pallet.calls.type ?? pallet.calls);
  const call = calls.value?.register_with_fee;
  if (!call) throw new Error("this network's People runtime has no PeopleLite.register_with_fee");
  const args = call.type === "lookupEntry" ? call.value : call;
  const consumer = args.value?.consumer_registration;
  const params = consumer?.type === "option" ? consumer.value : null;
  if (params?.type !== "struct") throw new Error("unexpected register_with_fee shape in this runtime");
  const fields = Object.keys(params.value);
  const known = ["signature", "account", "identifier_key"];
  const withUsername = fields.includes("username");
  const expected = withUsername ? [...known, "username", "reserved_username"] : known;
  if (fields.join(",") !== expected.join(",")) throw new Error(`unexpected consumer registration fields in this runtime: ${fields.join(", ")}`);
  return { palletIndex: pallet.index, callIndex: call.idx, withUsername };
}

const view = (fn) => fn().then((v) => v, () => null);

/**
 * What a paid registration would cost and whether the chain takes it now.
 * `api`: an unsafe papi api on People. Fields the runtime does not report
 * are null (Polkadot 2007002 has no view functions for the fee and limits).
 */
export async function readPaidRegistrationTerms(api, accountHex, { username = null, nowSecs = Math.floor(Date.now() / 1000) } = {}) {
  const shape = await callShape(api);
  // The unsafe api takes SS58 for AccountId keys (any prefix decodes).
  const address = ss58Address(hexToBytes(accountHex), 42);
  const [fee, cap, threshold, period, perPeriod, count, window, collection, account, ed, lite, owner] = await Promise.all([
    view(() => api.view.PeopleLite.get_registration_fee()),
    view(() => api.view.PeopleLite.get_max_lite_people()),
    view(() => api.view.PeopleLite.get_paid_registration_threshold()),
    view(() => api.view.PeopleLite.get_paid_registration_period()),
    view(() => api.view.PeopleLite.get_paid_registrations_per_period()),
    api.query.PeopleLite.CounterForLitePeople.getValue({ at: "best" }),
    api.query.PeopleLite.PaidRegistrations.getValue({ at: "best" }),
    api.query.PeopleLite.LitePeopleCollectionCreated.getValue({ at: "best" }),
    api.query.System.Account.getValue(address, { at: "best" }),
    api.constants.Balances.ExistentialDeposit(),
    api.query.PeopleLite.LitePeople.getValue(address, { at: "best" }),
    username && shape.withUsername
      ? api.query.Resources.UsernameOwnerOf.getValue(new TextEncoder().encode(username), { at: "best" }).catch(() => null)
      : Promise.resolve(null),
  ]);
  const throttle = threshold == null || period == null || perPeriod == null
    ? null
    : paidThrottleState({ count, threshold, period, perPeriod, window, nowSecs });
  return {
    ...shape,
    fee: fee == null ? null : BigInt(fee),
    existentialDeposit: BigInt(ed),
    free: BigInt(account?.data?.free ?? 0n),
    litePeople: count,
    maxLitePeople: cap,
    throttle,
    collectionCreated: collection === true,
    alreadyLite: lite != null,
    usernameOwner: owner == null ? null : String(owner),
  };
}

// A runtime DispatchError as "Pallet.Error" (Module), "Token.FundsUnavailable", or its type.
export function dispatchErrorName(e) {
  if (!e) return "unknown error";
  if (e.type === "Module") return `${e.value?.type}.${e.value?.value?.type ?? "?"}`;
  if (e.value?.type) return `${e.type}.${e.value.type}`;
  return String(e.type ?? JSON.stringify(e));
}
const accountHexOf = (address) => bytesToHex(ss58Decode(String(address))[0]).toLowerCase();

/**
 * Read what the chain would do with the call, without submitting it:
 * `DryRunApi.dry_run_call` from the candidate's signed origin, and
 * `TransactionPaymentCallApi.query_call_info` for the transaction fee.
 * `fee` is the sum of the `Balances.Transfer` events out of the candidate:
 * the registration fee the pallet moves to its pot, even where the runtime
 * reports the fee nowhere else (Polkadot 2007002). `error` is the runtime's
 * refusal ("PeopleLite.PaidRegistrationLimitReached", "Token.FundsUnavailable"...).
 */
export async function dryRunPaidRegistration(api, callBytes, accountHex) {
  const tx = await api.txFromCallData(callBytes);
  const call = tx.decodedCall;
  const origin = { type: "system", value: { type: "Signed", value: ss58Address(hexToBytes(accountHex), 42) } };
  const [dry, info] = await Promise.all([
    api.apis.DryRunApi.dry_run_call(origin, call, 5),
    api.apis.TransactionPaymentCallApi.query_call_info(call, callBytes.length).catch(() => null),
  ]);
  const txFee = info?.partial_fee == null ? null : BigInt(info.partial_fee);
  if (!dry?.success) return { ok: false, error: `dry run unavailable: ${dispatchErrorName(dry?.value)}`, fee: null, txFee };
  const outcome = dry.value.execution_result;
  if (!outcome?.success) return { ok: false, error: dispatchErrorName(outcome?.value?.error), fee: null, txFee };
  const me = String(accountHex).toLowerCase();
  let fee = 0n;
  for (const e of dry.value.emitted_events ?? []) {
    if (e.type !== "Balances" || e.value?.type !== "Transfer") continue;
    const { from, amount } = e.value.value ?? {};
    try { if (accountHexOf(from) === me) fee += BigInt(amount); } catch { /* not an address */ }
  }
  return { ok: true, error: null, fee, txFee };
}

/**
 * Submit the call signed by the bot's wallet pair; resolve at the best block.
 * Rejects with the runtime's error (e.g. PeopleLite.PaidRegistrationLimitReached).
 */
export function submitPaidRegistration(api, callBytes, pair, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    let sub = null;
    const timer = setTimeout(() => { sub?.unsubscribe(); reject(new Error(`no block included the registration within ${timeoutMs / 1000} s`)); }, timeoutMs);
    const done = (fn, v) => { clearTimeout(timer); sub?.unsubscribe(); fn(v); };
    Promise.resolve().then(() => api.txFromCallData(callBytes)).then((tx) => {
      sub = tx.signSubmitAndWatch(getPolkadotSigner(pair.publicKey, "Sr25519", pair.sign)).subscribe({
        next: (ev) => {
          if (ev.type !== "txBestBlocksState" || !ev.found) return;
          if (ev.ok) return done(resolve, { txHash: ev.txHash, block: ev.block });
          const name = dispatchErrorName(ev.dispatchError);
          done(reject, Object.assign(new Error(`the chain refused the registration: ${name}`), { dispatchError: name }));
        },
        error: (err) => done(reject, err),
      });
    }, (err) => done(reject, err));
  });
}
