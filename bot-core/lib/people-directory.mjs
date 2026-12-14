// The People-chain state a bot reads, behind one interface:
//
//   consumerOf(accountHex)       -> the account's `Resources.Consumers` entry
//                                   { account, username, identifierKey, credibility }
//                                   or null when the chain does not hold it
//   identifierKeyFor(accountHex) -> the account's RFC-0004 identifier-key
//                                   container (65 bytes, 0x-hex) or null
//   usernameOwner(name)          -> the account (0x-hex) that owns a username,
//                                   or null
//   dotnsName(accountHex)        -> optional: the account's DotNS name on Asset Hub
//                                   (`DotnsGateway.AccountNames`), { label,
//                                   chatKey } or null. Present only where the
//                                   network has DotNS; the app finds a peer
//                                   only through it
//   signingContext()             -> the 32 bytes the People runtime prefixes to
//                                   a message before it checks an account's
//                                   signature (`PeopleLite.SigningContext`),
//                                   or null when it checks the plain message
//
// Two implementations of the same contract: the chain through papi
// (`Resources.Consumers`, `Resources.UsernameOwnerOf`) and the local sandbox
// through its control API (`GET /api/consumers/:account`, `GET /api/usernames/:name`),
// which serves the same state for a network that exists only on this machine.
// index.mjs and cli.mjs talk to this seam and nothing else: no storage query
// is issued outside this file, so a bot can be pointed at either backend by
// its network profile alone.
//
// A `Consumers` value (People runtime 2005001 on Products Devnet, 3002000 on
// Paseo Next — one shape on both) is `{ identifier_key, full_username?,
// lite_username, credibility }`. papi hands `identifier_key` back as hex or
// as Binary and the usernames as Binary or bytes, depending on the api
// (typed or unsafe) and the descriptor version; every form is read.
//
// Registration is deliberately NOT part of the read contract. On a real
// network it goes through the identity backend (lib/register.mjs); the
// sandbox directory registers directly (`register`), which only it exposes.
// The signing context is in the contract because a claim's signatures must
// be made the way the runtime will check them: Paseo Next's People runtime
// (3006000) checks `context ++ message`, Products Devnet's the message alone,
// and the sandbox checks no signatures at all.

import { Binary } from "polkadot-api";
import { ss58Address, ss58Decode } from "@polkadot-labs/hdkd-helpers";
import { withTimeout } from "../vendor/lib/async-utils.mjs";

const DEFAULT_TIMEOUT_MS = 15_000;
// Every read is at the best block, never the finalized one (papi's default):
// a registration is visible seconds after it lands, and waiting on finality
// made a fresh signup's chat requests miss its identifier key.
const BEST = { at: "best" };

const hexToBytes = (hex) => {
  const clean = String(hex).trim().replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) throw new Error(`bad hex value (${clean.length} chars)`);
  return Uint8Array.from(clean.match(/../g)?.map((b) => Number.parseInt(b, 16)) ?? []);
};
const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** `0x`-prefixed lowercase hex, from hex in either form. */
const normHex = (hex) => `0x${String(hex).trim().replace(/^0x/i, "").toLowerCase()}`;
// papi hands fixed-size storage values back as Binary; older descriptors as hex.
const binaryHex = (value) => (typeof value === "string" ? value : typeof value?.asHex === "function" ? value.asHex() : value instanceof Uint8Array ? `0x${bytesToHex(value)}` : String(value));
const binaryText = (value) => (value == null ? null : typeof value === "string" ? value : typeof value?.asText === "function" ? value.asText() : value instanceof Uint8Array ? new TextDecoder().decode(value) : null);
const binaryBytes = (value) => {
  if (value instanceof Uint8Array) return value;
  if (typeof value?.asBytes === "function") return value.asBytes();
  if (typeof value === "string" && /^0x([0-9a-f]{2})*$/i.test(value)) return hexToBytes(value);
  return null;
};

/**
 * The `dotnsName` read: `DotnsGateway.AccountNames` through an Asset Hub api
 * (papi unsafe api: no descriptors are vendored for Asset Hub). The app reads
 * the lite entry's chat key (`liteChatKey`) and shows the full label first,
 * the lite label otherwise; an entry without a chat key cannot be messaged.
 */
export function createDotnsNameReader(assetHubApi, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (assetHubApi?.query?.DotnsGateway?.AccountNames == null) throw new Error("createDotnsNameReader needs an Asset Hub api with DotnsGateway");
  return async (accountHex) => {
    const address = ss58Address(hexToBytes(accountHex), 42);
    const record = await withTimeout(assetHubApi.query.DotnsGateway.AccountNames.getValue(address), timeoutMs, "DotNS name lookup");
    const lite = record?.lite ?? null;
    const full = record?.full ?? null;
    const chat = lite?.chat ?? full?.chat ?? null;
    const label = binaryText(full?.label) ?? binaryText(lite?.label);
    if (label == null || chat == null) return null;
    return { label, chatKey: normHex(binaryHex(chat)) };
  };
}

/**
 * DotNS name -> account: `DotnsGateway.LiteLabelOwner`, keyed by the full lite
 * label ("name.42"). Measured 2026-12-14: on mainnet it agrees with
 * `Resources.UsernameOwnerOf` for 60 of 60 names; on Paseo Next it holds the
 * 53 of 60 names the app can find (the other 7 are not listed). Full
 * (personhood) labels have no such map. Resolves to 0x-hex or null.
 */
export function createDotnsLabelReader(assetHubApi, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (assetHubApi?.query?.DotnsGateway?.LiteLabelOwner == null) throw new Error("createDotnsLabelReader needs an Asset Hub api with DotnsGateway");
  return async (label) => {
    const owner = await withTimeout(assetHubApi.query.DotnsGateway.LiteLabelOwner.getValue(Binary.fromText(String(label))), timeoutMs, "DotNS owner lookup");
    if (typeof owner !== "string" || owner === "") return null;
    return normHex(bytesToHex(ss58Decode(owner)[0]));
  };
}

/**
 * Give a chain directory the DotNS reads (the names the app shows and
 * searches): `dotnsName(account)` and `dotnsOwner(label)`, and make
 * `usernameOwner(name)` ask DotNS first. `getAssetHubApi` opens Asset Hub on
 * the first DotNS read only. A lite name DotNS does not list falls back to
 * `Resources.UsernameOwnerOf` (a pre-DotNS account; the app cannot find it),
 * and so does a full name, which DotNS cannot look up by label.
 */
export function withDotns(directory, getAssetHubApi, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  let readers = null;
  const open = async () => {
    if (!readers) {
      const api = await getAssetHubApi();
      readers = { name: createDotnsNameReader(api, { timeoutMs }), owner: createDotnsLabelReader(api, { timeoutMs }) };
    }
    return readers;
  };
  const chainOwner = directory.usernameOwner.bind(directory);
  directory.dotnsName = async (accountHex) => (await open()).name(accountHex);
  directory.dotnsOwner = async (label) => (await open()).owner(label);
  directory.usernameOwner = async (name) => {
    if (/\.\d+$/.test(String(name))) {
      // Asset Hub down: the People chain still answers for the same names.
      const owner = await directory.dotnsOwner(name).catch(() => null);
      if (owner != null) return owner;
    }
    // After the People upgrade that drops usernames (#129) this storage may
    // be gone: that is "not found", not an outage.
    try { return await chainOwner(name); }
    catch (error) { if (/UsernameOwnerOf|not found|Runtime entry/i.test(String(error?.message ?? error))) return null; throw error; }
  };
  return directory;
}

/** A `Consumers` value in the shape the read contract promises. */
export function decodeConsumer(accountHex, value) {
  if (value == null || value.identifier_key == null) return null;
  return {
    account: normHex(accountHex),
    username: binaryText(value.full_username) ?? binaryText(value.lite_username) ?? null,
    identifierKey: normHex(binaryHex(value.identifier_key)),
    /** "Lite" or "Person" (the pallet's credibility enum), null when the chain predates it. */
    credibility: typeof value.credibility?.type === "string" ? value.credibility.type : null,
  };
}

export function createChainDirectory(peopleApi, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (peopleApi?.query?.Resources == null) throw new Error("createChainDirectory needs a People typed api");
  const directory = {
    kind: "chain",
    async consumerOf(accountHex) {
      const value = await withTimeout(
        peopleApi.query.Resources.Consumers.getValue(ss58Address(hexToBytes(accountHex), 42), BEST),
        timeoutMs, "identifier lookup");
      return decodeConsumer(accountHex, value);
    },
    async identifierKeyFor(accountHex) {
      return (await directory.consumerOf(accountHex))?.identifierKey ?? null;
    },
    async usernameOwner(name) {
      const owner = await withTimeout(
        peopleApi.query.Resources.UsernameOwnerOf.getValue(Binary.fromText(String(name)), BEST),
        timeoutMs, "username lookup");
      if (typeof owner !== "string" || owner === "") return null;
      return normHex(bytesToHex(ss58Decode(owner)[0]));
    },
    // Read through the static api, which decodes a constant straight from the
    // runtime's metadata: the generated descriptors predate the constant, and
    // a typed constant read refuses an entry they lack. Loading the runtime
    // can fail (that throws); once it is loaded, an absent pallet or constant
    // is a runtime that signs plain.
    async signingContext() {
      const runtime = await withTimeout(peopleApi.getStaticApis(), timeoutMs, "runtime constants");
      let value;
      try { value = runtime.constants.PeopleLite.SigningContext; } catch { return null; }
      const bytes = binaryBytes(value);
      return bytes?.length === 32 ? bytes : null;
    },
  };
  return directory;
}

export function createSandboxDirectory(url, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const base = String(url ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) throw new Error("the sandbox directory URL must be http(s)://");
  const call = async (method, route, body) => {
    const res = await fetch(`${base}${route}`, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error ?? `sandbox directory ${method} ${route} failed (${res.status})`);
    return data;
  };
  const directory = {
    kind: "sandbox",
    url: base,
    async consumerOf(accountHex) {
      const consumer = await call("GET", `/api/consumers/${normHex(accountHex)}`);
      if (consumer?.identifierKey == null) return null;
      return { account: normHex(accountHex), username: consumer.username ?? null, identifierKey: normHex(consumer.identifierKey), credibility: consumer.credibility ?? null };
    },
    async identifierKeyFor(accountHex) {
      return (await directory.consumerOf(accountHex))?.identifierKey ?? null;
    },
    async usernameOwner(name) {
      const entry = await call("GET", `/api/usernames/${encodeURIComponent(String(name))}`);
      return entry?.account == null ? null : normHex(entry.account);
    },
    /** The sandbox checks no account signatures: a claim made against it signs plain. */
    async signingContext() {
      return null;
    },
    /**
     * The sandbox's `register_lite_person`: username + identifier key +
     * statement allowance in one call, plus the Bulletin authorization for
     * the bot's upload signer (`bulletinAccount`, public key only).
     */
    async register({ account, username, identifierKey, bulletinAccount = null }) {
      return call("POST", "/api/accounts/register", {
        account: normHex(account), username, identifierKey: normHex(identifierKey),
        ...(bulletinAccount ? { bulletinAccount: normHex(bulletinAccount) } : {}),
      });
    },
  };
  return directory;
}

/**
 * Is a registration still on the chain? One read (`Consumers`): the chain
 * is the truth, not the genesis hash — Products Devnet wiped every
 * lite-person registration on 2026-09-08 without a genesis change. Returns
 *   { onChain: false }                                   the chain has no entry for the account
 *   { onChain: true, username, identifierKey, credibility, renamed }
 * where `renamed` says the chain's username differs from the one given
 * (a re-registration made elsewhere). A transport failure throws.
 */
// `findable` is false when the network has DotNS and it does not list the
// account (the app cannot find the bot), true when it does, and null where
// the network has no DotNS.
export async function registrationOnChain(directory, { account, username = null }) {
  const consumer = await directory.consumerOf(account);
  if (!consumer) return { onChain: false };
  const dotns = typeof directory.dotnsName === "function" ? await directory.dotnsName(account) : undefined;
  return {
    onChain: true,
    ...consumer,
    renamed: username != null && consumer.username != null && consumer.username !== username,
    findable: dotns === undefined ? null : dotns != null,
    ...(dotns ? { dotnsLabel: dotns.label } : {}),
  };
}
