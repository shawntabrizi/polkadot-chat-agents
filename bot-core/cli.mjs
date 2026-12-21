#!/usr/bin/env node
// pca — Polkadot Chat Agents CLI.
//
// Headless, flag-driven onboarding. One bot = one folder under ~/.pca/bots/<name>/
// (override with PCA_BOTS_DIR). Blockchain details (keys, addresses, topics)
// are handled for you; you just pick a name and a brain.
//
//   pca create <botname> [--brain echo|claude|codex|opencode|kimi|bridge] [--transport polkadot-app|t3ams] [--network devnet] [--allow 0x..,0x..]
//   pca run <name>                  start the bot locally (foreground)
//   pca deploy <name> --host <ssh>  ship it to a server and run it in Docker
//   pca list                        list your bots
//   pca info <name>                 show a bot's address + how to message it

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import {
  generateMnemonic,
  mnemonicToMiniSecret,
  ss58Address,
  ss58Decode,
} from "@polkadot-labs/hdkd-helpers";
import { peopleDescriptorFor } from "./lib/descriptors.mjs";
import {
  DEFAULT_NETWORK_PROFILE,
  PASEO,
  POLKADOT,
  PRODUCTS_DEVNET,
  SANDBOX,
  configuredNetworkProfile,
  peopleEndpointsFor,
} from "./lib/network-config.mjs";
import { awaitRuntime, createChainClient } from "./lib/chain-client.mjs";
import { createChainDirectory, createSandboxDirectory, registrationOnChain, withDotns } from "./lib/people-directory.mjs";
import { deriveSr25519PairFromSeed } from "./vendor/lib/wallet-keys.mjs";
import {
  deriveX25519PrivateKey,
  encodeAccountEcdhKey,
  x25519PublicKeyFromPrivateKey,
} from "./vendor/app-chat-codec.mjs";
import { entrypointForTransport } from "./lib/transport-entrypoint.mjs";
import { PERSONA_TEMPLATE } from "./lib/agent-context.mjs";
import { defaultBotInfo, seedBotInfoFile } from "./lib/bot-info.mjs";
import { assertEngineToolPolicy, toolPolicyEnforcement } from "./lib/runners.mjs";
import {
  DEFAULT_TOOL_POLICY,
  ToolPolicyError,
  createToolPolicy,
  parseToolCapabilities,
  toolPolicyEnvironment,
  toolPolicySummary,
} from "./lib/tool-policy.mjs";
import {
  acquireIdentitySession,
  deriveIdentityKeys,
  searchUsernames,
  registerIdentity,
  reregisterIdentity,
  waitForAttestation,
  withTimeout,
} from "./lib/register.mjs";
import { buildPaidRegistration, dryRunPaidRegistration, encodeRegisterWithFeeCall, parsePaidUsername, readPaidRegistrationTerms, submitPaidRegistration } from "./lib/paid-registration.mjs";
import {
  TestnetAllowanceFinalizationUnknownError,
  ensureTestnetFileAllowance,
  getTestnetFileAllowanceStatus,
  hasSufficientTestnetFileAllowance,
} from "./lib/testnet-file-allowance.mjs";
import { assertT3amsSdkContract } from "./transports/t3ams/t3ams-sdk-contract.mjs";
import { runT3amsLoopbackProbe } from "./transports/t3ams/t3ams-doctor.mjs";
import { deriveT3amsIdentityFromSeed } from "./transports/t3ams/t3ams-identity.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOT_CORE_VERSION = JSON.parse(fs.readFileSync(path.join(HERE, "package.json"), "utf8")).version;

// Tell the operator when a newer release exists. npm's release cool-down
// (min-release-age) silently installs an OLDER version than `latest` and
// `npm outdated` applies the same cutoff, so nothing else surfaces this.
// Best-effort only: short timeout, never fails a command, off in CI and with
// PCA_NO_UPDATE_CHECK=1. Only greater versions count — a pre-release or a
// local checkout ahead of the registry stays quiet.
const parseSemver = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? "").trim());
  return m ? m.slice(1).map(Number) : null;
};
const semverGreater = (a, b) => {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};
async function noteNewerRelease({ timeoutMs = 3000 } = {}) {
  if (process.env.PCA_NO_UPDATE_CHECK === "1" || process.env.CI) return null;
  const registry = process.env.PCA_REGISTRY_URL?.trim() || "https://registry.npmjs.org";
  try {
    const res = await fetch(new URL("/polkadot-chat-agents/latest", registry), { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const latest = (await res.json())?.version;
    if (!semverGreater(latest, BOT_CORE_VERSION)) return null;
    note(`A newer release is available: ${latest} (you have ${BOT_CORE_VERSION}).`);
    note("Update:  npm install -g polkadot-chat-agents@latest   (add --min-release-age=0 if npm keeps the old one)");
    return latest;
  } catch { return null; }
}
// Proofs run via the vendored wasm build by default (no Rust toolchain needed);
// set PCA_BANDERSNATCH_CLI to a natively built binary to override.
const BANDERSNATCH_BIN = process.env.PCA_BANDERSNATCH_CLI ?? null;

// The People-chain reads pca makes (who owns a username, is an account
// attested) go through lib/people-directory.mjs: the chain over a short-lived
// papi client, or the sandbox directory for a bot that lives there.
async function withDirectory(config, fn) {
  if (config.networkProfile === SANDBOX.id) return fn(createSandboxDirectory(config.backendUrl));
  // Tests point the chain reads at a local directory that speaks the
  // sandbox's control API, so no unit test touches a live chain.
  if (process.env.PCA_PEOPLE_DIRECTORY_URL?.trim()) return fn(createSandboxDirectory(process.env.PCA_PEOPLE_DIRECTORY_URL.trim()));
  const endpoints = peopleEndpointsFor(config.endpoint, config.networkProfile);
  // The runtime is loaded before the first read, so a read's own deadline
  // never covers the metadata download (a minute from the public nodes,
  // once per runtime upgrade — cached after that).
  const client = createChainClient(endpoints, { onMetadataMiss: () => note("Downloading the network's metadata (one time after a network update, up to a minute)…") });
  const descriptor = peopleDescriptorFor(config.networkProfile);
  // DotNS lives on Asset Hub: its client opens on the first name lookup only.
  const assetHubEndpoints = configuredNetworkProfile(config.networkProfile)?.assetHubEndpoints ?? [];
  let assetHub = null;
  try {
    await awaitRuntime(client);
    const directory = createChainDirectory(client.getTypedApi(descriptor));
    if (assetHubEndpoints.length) {
      withDotns(directory, async () => {
        assetHub = createChainClient(assetHubEndpoints, { onMetadataMiss: () => note("Downloading Asset Hub's metadata (one time after a network update, up to a minute)…") });
        await awaitRuntime(assetHub);
        return assetHub.getUnsafeApi();
      });
    }
    return await fn(directory);
  } finally { client.destroy(); assetHub?.destroy(); }
}

// Bots live in a stable per-user location so `pca list` finds them regardless of
// the working directory. Override with PCA_BOTS_DIR.
const BOTS_DIR = process.env.PCA_BOTS_DIR ?? path.join(os.homedir(), ".pca", "bots");
// Keep testnet attachment delivery deliberate and named. An arbitrary People
// endpoint tells us nothing about the matching Bulletin/HOP network, so only a
// known profile receives automatic HOP configuration.
const TESTNET_FAUCET_CONSOLE = "https://paritytech.github.io/polkadot-bulletin-chain/authorizations?tab=faucet";
const FILE_DELIVERY_PROFILES = Object.freeze({
  [PRODUCTS_DEVNET.id]: Object.freeze({
    profile: "products-devnet",
    networkProfile: PRODUCTS_DEVNET.id,
    networkName: PRODUCTS_DEVNET.name,
    bulletinNetwork: PRODUCTS_DEVNET.bulletin.name,
    consoleUrl: TESTNET_FAUCET_CONSOLE,
    uploadNode: PRODUCTS_DEVNET.bulletin.hopEndpoints[0],
    allowedNodes: Object.freeze(PRODUCTS_DEVNET.bulletin.hopEndpoints.map((endpoint) => new URL(endpoint).hostname)),
  }),
  [PASEO.id]: Object.freeze({
    profile: "paseo-next-v2",
    networkProfile: PASEO.id,
    networkName: PASEO.name,
    bulletinNetwork: PASEO.bulletin.name,
    consoleUrl: TESTNET_FAUCET_CONSOLE,
    uploadNode: PASEO.bulletin.hopEndpoints[0],
    allowedNodes: Object.freeze(PASEO.bulletin.hopEndpoints.map((endpoint) => new URL(endpoint).hostname)),
  }),
});
// Polkadot has no file delivery here: Bulletin storage on mainnet is not a
// faucet grant. The bot still receives files and compacted messages.
const NAMED_NETWORK_IDS = Object.freeze([...Object.keys(FILE_DELIVERY_PROFILES), POLKADOT.id, SANDBOX.id]);
// Where a running local sandbox (`pcs up`) says it is: --sandbox-url, then
// PCA_SANDBOX_URL, then the daemon.json `pcs up` writes, then its default port.
const SANDBOX_DAEMON_FILE = path.join(os.homedir(), ".pca", "sandbox", "default", "daemon.json");
function resolveSandboxUrl(flag) {
  if (flag != null) return flagValue(flag, "sandbox-url");
  if (process.env.PCA_SANDBOX_URL?.trim()) return process.env.PCA_SANDBOX_URL.trim();
  try { return JSON.parse(fs.readFileSync(SANDBOX_DAEMON_FILE, "utf8")).url; } catch { /* no daemon file */ }
  return "http://127.0.0.1:7788";
}
// Immutable multi-architecture manifests prevent a later deploy from silently
// receiving a republished mutable image.
const NODE_IMAGE = "node:22.22.0-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94";
const HERMES_IMAGE = "nousresearch/hermes-agent@sha256:9c841866021c54c4596849f6135717e8a4d52ba510b7f52c50aef1de1a283973";
// Cap container log growth on a VPS (json-file grows unbounded by default).
const LOG_OPTS = `    logging:\n      driver: json-file\n      options: { max-size: "10m", max-file: "3" }\n`;
const BRAINS = ["echo", "claude", "codex", "opencode", "kimi", "bridge"];
const DEFAULT_TRANSPORT = "polkadot-app";
const TRANSPORTS = [DEFAULT_TRANSPORT, "t3ams"];
// Brains that call a model and therefore spend your quota — never left open by default.
const PAID_BRAINS = new Set(["claude", "codex", "opencode", "kimi", "bridge"]);
// Direct engines shell out to a same-named CLI on this machine. Warn (don't fail —
// the bot may be destined for a server) when it isn't installed, or every message
// dies with BOT_AI_SPAWN_FAILED and the user only sees the apology text.
const DIRECT_BRAIN_CLIS = new Set(["claude", "codex", "opencode", "kimi"]);
const ensurePersonaFile = (name, brain) => {
  if (!DIRECT_BRAIN_CLIS.has(brain)) return null;
  const workspace = botWorkspace(name);
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const file = path.join(workspace, "PERSONA.md");
  try { fs.writeFileSync(file, PERSONA_TEMPLATE, { flag: "wx", mode: 0o600 }); }
  catch (error) { if (error?.code !== "EEXIST") throw error; }
  return file;
};
// Spec 0008: the operator-owned botinfo.json (the bot's name, description,
// greeting and command menu as chat clients show them), seeded once with
// defaults from the bot name and brain. Never overwritten.
const ensureBotInfoFile = (name, brain) => {
  const workspace = botWorkspace(name);
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  return seedBotInfoFile(workspace, defaultBotInfo({ name, brain }));
};
function warnMissingBrainCli(brain) {
  if (!DIRECT_BRAIN_CLIS.has(brain) || process.env.BOT_AI_CMD) return;
  const r = spawnSync("which", [brain], { stdio: "ignore" });
  if (r.status !== 0) {
    warn(`The "${brain}" CLI isn't installed here — the bot will run, but it can't answer until it is.`);
  }
}

const bytesToHex = (b) => `0x${Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("")}`;

// Accept a Polkadot app address (SS58, e.g. "5Ggw…") or a raw 32-byte account
// hex, and return the bare lowercase account-id hex used by the allowlist.
function toAccountHex(addr) {
  const s = String(addr).trim();
  const hex = /^(?:0x)?([0-9a-fA-F]{64})$/.exec(s);
  if (hex) return hex[1].toLowerCase();
  try {
    const [publicKey] = ss58Decode(s);
    return Array.from(publicKey, (b) => b.toString(16).padStart(2, "0")).join("");
  } catch { fail(`"${addr}" isn't a valid address — use your app username (e.g. myname.42 or realname.dot), your address (5…), or a 0x… account id.`); }
}

// Accept what a human actually knows: a network username — lite ("myname.42")
// or full-personhood ("realname", also written "realname.dot") — an SS58
// address, or account hex. Usernames resolve to the owning account on the
// network: DotNS on Asset Hub first (the names the app shows and searches),
// then the People chain (Resources.UsernameOwnerOf).
async function resolvePeer(input, netCfg) {
  const s = String(input).trim().replace(/^@/, "");
  const bare = s.toLowerCase().endsWith(".dot") ? s.slice(0, -".dot".length) : s;
  if (/^[a-z][a-z0-9-]{2,}(\.\d{2,})?$/.test(bare)) {
    let owner = null;
    try {
      owner = await withDirectory(netCfg, (directory) => directory.usernameOwner(bare));
    } catch { fail(`Couldn't reach the network to resolve "${bare}" — try again, or use the address (5…) or 0x… account id instead.`); }
    if (typeof owner !== "string" || owner === "") {
      if (!/\.\d+$/.test(bare)) {
        fail(`Couldn't find "${bare}". A name without digits is a full (personhood) name, and the network has no lookup from those names to an account — use the address (5…/1…) or 0x… account id instead.`);
      }
      fail(`Couldn't find the username "${bare}" on the network — check the spelling (it's shown in the app under your profile).`);
    }
    note(`${bare} → ${owner}`);
    return toAccountHex(owner);
  }
  return toAccountHex(s);
}
const c = (s, code) => (process.stdout.isTTY && !process.env.NO_COLOR ? `\x1b[${code}m${s}\x1b[0m` : s);
const ok = (s) => console.log(`${c("✓", "32")} ${s}`);
const step = (s) => console.log(`${c("→", "36")} ${s}`);
const note = (s) => console.log(`  ${c(s, "90")}`);
const warn = (s) => console.log(`${c("⚠", "33")} ${s}`);
const fail = (s) => { console.error(`${c("✗", "31")} ${s}`); process.exit(1); };

// Flags that are always boolean — they must never consume the following token,
// or `pca create --public mybot` would swallow the bot name into --public.
const BOOLEAN_FLAGS = new Set(["public", "dry-run", "no-register", "again", "new-number", "paid", "follow", "greet-owner", "yes", "help", "version", "media-analyzer", "t3ams-auto-accept-workspaces", "t3ams-no-auto-accept-workspaces"]);
const SHORT_FLAGS = { "-f": "follow", "-h": "help", "-V": "version" };
function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (SHORT_FLAGS[a]) { flags[SHORT_FLAGS[a]] = true; continue; }
    if (a.startsWith("--")) {
      // Both spellings work: --allowed-tools bash and --allowed-tools=bash.
      const eq = a.indexOf("=");
      if (eq > 2) {
        const key = a.slice(2, eq);
        if (BOOLEAN_FLAGS.has(key)) fail(`--${key} takes no value.`);
        flags[key] = a.slice(eq + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      // Boolean flags take no value; otherwise consume the next token unless it's
      // itself a flag (values here are addresses/hex/usernames, never start with -).
      if (BOOLEAN_FLAGS.has(key) || next == null || next.startsWith("-")) flags[key] = true;
      else { flags[key] = next; i += 1; }
    } else positional.push(a);
  }
  return { flags, positional };
}

const BOT_NAME_RE = /^[a-z][a-z0-9-]{1,30}(?:\.\d{2})?$/;
const botDir = (name) => path.join(BOTS_DIR, name);
const botWorkspace = (name) => path.join(botDir(name), "workspace");
const configPath = (name) => path.join(botDir(name), "config.json");
const secretPath = (name) => path.join(botDir(name), "secret.json");
const allowanceProvisioningLockPath = (networkProfile, address) => path.join(
  BOTS_DIR,
  `.${networkProfile === PASEO.id ? "paseo" : "products-devnet"}-file-allowance-${createHash("sha256").update(address).digest("hex")}.lock`,
);
const saveConfig = (name, cfg) => {
  fs.writeFileSync(configPath(name), `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(configPath(name), 0o600);
};
const saveSecret = (name, secret) => {
  const target = secretPath(name);
  const temporary = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(secret, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(temporary, target);
    fs.chmodSync(target, 0o600);
  } finally {
    try { fs.unlinkSync(temporary); } catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
};

function usesAutomaticIdentityRegistration(config) {
  const profile = configuredNetworkProfile(config.networkProfile);
  if (profile?.identityRegistrationAuth !== "client-proof" && profile?.identityRegistrationAuth !== "voucher") return false;
  try { return new URL(config.backendUrl).href === new URL(profile.identityBackendUrl).href; }
  catch { return false; }
}

class CurrentConfigError extends Error {}

const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);
const nonEmptyConfigString = (value) => typeof value === "string" && value.trim() === value && value.length > 0;
const configError = (name, detail) => new CurrentConfigError(
  `Invalid config.json for "${name}": ${detail}. This is not a current PCA configuration; recreate it with: pca create ${name}`,
);

// Config files are written atomically by `pca create` and then updated only by
// PCA commands. Treat that format as one current contract rather than trying
// to infer missing fields or alternate shapes.
function validateCurrentConfig(name, cfg) {
  if (!isRecord(cfg)) throw configError(name, "expected an object");
  if (cfg.name !== name) throw configError(name, "name does not match its bot directory");
  if (!nonEmptyConfigString(cfg.endpoint)) throw configError(name, "endpoint is required");
  if (!nonEmptyConfigString(cfg.backendUrl)) throw configError(name, "backendUrl is required");
  if (cfg.networkProfile != null && configuredNetworkProfile(cfg.networkProfile) == null) {
    throw configError(name, `networkProfile must be one of ${NAMED_NETWORK_IDS.join(", ")} or omitted for a compatible custom endpoint`);
  }
  if (typeof cfg.brain !== "string" || !BRAINS.includes(cfg.brain)) {
    throw configError(name, `brain must be one of: ${BRAINS.join(", ")}`);
  }
  if (typeof cfg.transport !== "string" || !TRANSPORTS.includes(cfg.transport)) {
    throw configError(name, `transport must be one of: ${TRANSPORTS.join(", ")}`);
  }
  if (!Array.isArray(cfg.allow) || cfg.allow.some((account) => !/^[0-9a-f]{64}$/.test(account))) {
    throw configError(name, "allow must be an array of lowercase 32-byte account IDs");
  }
  if (!isRecord(cfg.allowLabels)) throw configError(name, "allowLabels is required");
  if (!Number.isInteger(cfg.bridgePort) || cfg.bridgePort < 1 || cfg.bridgePort > 65535) {
    throw configError(name, "bridgePort must be an integer from 1 to 65535");
  }
  if (!nonEmptyConfigString(cfg.bridgeToken) || cfg.bridgeToken.length < 32) {
    throw configError(name, "bridgeToken must be a 32+ character secret");
  }
  if (typeof cfg.account !== "string" || !/^0x[0-9a-f]{64}$/i.test(cfg.account)) {
    throw configError(name, "account must be a 32-byte hexadecimal account ID");
  }
  if (!nonEmptyConfigString(cfg.address)) throw configError(name, "address is required");
  if (typeof cfg.identifierKey !== "string" || !/^0x[0-9a-f]+$/i.test(cfg.identifierKey) || cfg.identifierKey.length % 2 !== 0) {
    throw configError(name, "identifierKey must be hexadecimal");
  }
  if (cfg.username !== null && !nonEmptyConfigString(cfg.username)) {
    throw configError(name, "username must be null or a non-empty string");
  }
  if (typeof cfg.registered !== "boolean") throw configError(name, "registered must be true or false");
  if (!nonEmptyConfigString(cfg.createdAt)) throw configError(name, "createdAt is required");
  return cfg;
}

function loadCurrentConfig(name) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(name), "utf8"));
  } catch (error) {
    throw configError(name, `could not read JSON (${String(error?.message ?? error)})`);
  }
  return validateCurrentConfig(name, raw);
}

const readConfig = (name) => {
  if (!name) fail("Which bot? Usage: pca <command> <botname>   (list yours with: pca list)");
  if (!BOT_NAME_RE.test(name)) fail(`Invalid bot name "${String(name)}".`);
  if (!fs.existsSync(configPath(name))) fail(`No bot named "${name}". Create it: pca create ${name}`);
  try {
    return loadCurrentConfig(name);
  } catch (error) {
    if (error instanceof CurrentConfigError) fail(error.message);
    throw error;
  }
};
const listBots = () => (fs.existsSync(BOTS_DIR) ? fs.readdirSync(BOTS_DIR).filter((n) => fs.existsSync(configPath(n))) : []);

function allowanceProvisioningPendingError(name, networkName) {
  const error = new Error(`A prior ${networkName} file allowance submission for "${name}" is unresolved. Check status and explicitly recover it before another grant.`);
  error.code = "TESTNET_FILE_ALLOWANCE_PROVISIONING_PENDING";
  return error;
}

function readAllowanceProvisioningLock(networkProfile, address) {
  try {
    return JSON.parse(fs.readFileSync(allowanceProvisioningLockPath(networkProfile, address), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    // A malformed local marker is fail-closed. It can only be cleared through
    // the explicit recovery command after the operator checks on-chain state.
    return { state: "unresolved" };
  }
}

function clearAllowanceProvisioningLock(networkProfile, address) {
  try { fs.unlinkSync(allowanceProvisioningLockPath(networkProfile, address)); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
}

// Coordinate separate local `pca` processes by the allowance account, not the
// bot name. The marker is deliberately never time-expired: it changes to
// unresolved immediately before signAndSubmit, so clearing it requires an
// explicit, read-only recovery after an ambiguous result or interrupted CLI.
function acquireAllowanceProvisioningLock(name, networkProfile, address) {
  const profile = FILE_DELIVERY_PROFILES[networkProfile];
  if (!profile) throw new Error(`No managed allowance lock profile exists for "${String(networkProfile)}"`);
  const lockPath = allowanceProvisioningLockPath(networkProfile, address);
  const token = randomBytes(18).toString("hex");
  try {
    fs.writeFileSync(lockPath, `${JSON.stringify({
      token,
      state: "checking",
      networkProfile,
      address,
      pid: process.pid,
      createdAt: new Date().toISOString(),
    })}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    if (error?.code === "EEXIST") throw allowanceProvisioningPendingError(name, profile.networkName);
    throw error;
  }
  return {
    markUnresolved: (operation) => {
      const existing = readAllowanceProvisioningLock(networkProfile, address);
      if (existing?.token !== token) {
        throw new Error(`${profile.networkName} allowance provisioning marker changed before submission`);
      }
      fs.writeFileSync(lockPath, `${JSON.stringify({
        ...existing,
        state: "unresolved",
        operation,
        submissionStartedAt: new Date().toISOString(),
      })}\n`, { encoding: "utf8", mode: 0o600 });
    },
    release: () => {
      const existing = readAllowanceProvisioningLock(networkProfile, address);
      if (existing?.token === token) clearAllowanceProvisioningLock(networkProfile, address);
    },
  };
}

const newBridgeToken = () => randomBytes(32).toString("base64url");
function configuredBridgeToken(cfg) {
  const token = typeof cfg.bridgeToken === "string" ? cfg.bridgeToken.trim() : "";
  if (token.length >= 32) return token;
  fail(`Invalid bridgeToken in config.json for "${cfg.name ?? "this bot"}". Recreate the bot instead of mutating an incomplete configuration.`);
}

// The media worker gets a distinct capability, rather than reusing the bridge
// token. That makes its narrow attachment-analysis boundary independently
// revocable and keeps a leaked bridge credential from becoming an API caller.
function ensureMediaAnalyzerToken(name, cfg) {
  const token = typeof cfg.mediaAnalyzerToken === "string" ? cfg.mediaAnalyzerToken.trim() : "";
  if (token.length >= 32 && token !== cfg.bridgeToken) return token;
  cfg.mediaAnalyzerToken = newBridgeToken();
  saveConfig(name, cfg);
  return cfg.mediaAnalyzerToken;
}

function bridgePortFor(cfg) {
  const raw = cfg.bridgePort;
  if (typeof raw === "boolean" || String(raw).trim() === "") {
    fail(`Invalid bridgePort in config.json: ${String(cfg.bridgePort)}`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`Invalid bridgePort in config.json: ${String(cfg.bridgePort)}`);
  }
  return port;
}

function portFlag(value) {
  if (typeof value === "boolean" || String(value).trim() === "") {
    fail("--port requires an integer from 1 to 65535.");
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    fail(`--port must be an integer from 1 to 65535 (got ${String(value)})`);
  }
  return port;
}

function flagValue(value, name) {
  if (value == null || typeof value === "boolean" || String(value).trim() === "") {
    fail(`--${name} requires a value.`);
  }
  return String(value);
}

// Model identifiers are passed through to the selected agent CLI, so keep the
// accepted syntax deliberately narrow and reject ambiguous comma-separated
// values outside of `pca model <bot> allow`.
const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const MAX_ALLOWED_MODELS = 32;
function modelName(value, label = "model") {
  if (value == null || typeof value === "boolean") fail(`${label} requires a value.`);
  const name = String(value).trim();
  if (!MODEL_NAME_RE.test(name)) {
    fail(`Invalid ${label} "${String(value)}". Model names may use letters, digits, ., _, :, /, @, +, and -.`);
  }
  return name;
}

function modelList(value, label = "allowed models") {
  if (value == null || typeof value === "boolean" || String(value).trim() === "") {
    fail(`${label} requires one or more comma-separated model names.`);
  }
  const models = String(value).split(",").map((entry) => modelName(entry, "model"));
  if (models.length > MAX_ALLOWED_MODELS) fail(`At most ${MAX_ALLOWED_MODELS} models may be allowed.`);
  if (new Set(models).size !== models.length) fail("Allowed models must not contain duplicates.");
  return models;
}

// `allowedModels` is absent for the default locked policy, [] for an explicit
// lock, and a non-empty array for a restricted set. `modelSwitching: "open"`
// is intentionally separate: only that explicit marker opens switching.
function configuredModelPolicy(cfg) {
  let allowedModels = null;
  if (cfg.allowedModels != null) {
    if (!Array.isArray(cfg.allowedModels)) fail(`Invalid allowedModels in config.json for "${cfg.name ?? "this bot"}".`);
    if (cfg.allowedModels.length > MAX_ALLOWED_MODELS) fail(`Invalid allowedModels in config.json: at most ${MAX_ALLOWED_MODELS} entries are supported.`);
    allowedModels = cfg.allowedModels.map((entry) => modelName(entry, "configured model"));
    if (new Set(allowedModels).size !== allowedModels.length) fail("Invalid allowedModels in config.json: duplicate entries.");
  }
  const mode = cfg.modelSwitching ?? null;
  if (mode != null && mode !== "open") fail(`Invalid modelSwitching in config.json for "${cfg.name ?? "this bot"}".`);
  if (mode === "open" && allowedModels != null) {
    fail(`Invalid model policy in config.json for "${cfg.name ?? "this bot"}": open switching cannot also have an allowlist.`);
  }
  return { allowedModels, open: mode === "open" };
}

const isPublicBot = (cfg) => cfg.allow.length === 0;
const TAGGED_T3AMS_KEY_RE = /^(?:0x)?[0-9a-f]{2,4096}$/i;

function normalizeT3amsDisplayName(value) {
  const name = String(value ?? "").trim();
  if (!name || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name)) {
    fail("--t3ams-display-name must be 1–128 printable characters.");
  }
  return name;
}

function normalizeT3amsSigningKey(value, label = "T3ams signing key") {
  const raw = String(value ?? "").trim();
  if (!TAGGED_T3AMS_KEY_RE.test(raw)) {
    fail(`${label} must be an even-length tagged-CBOR hexadecimal public key.`);
  }
  const key = raw.replace(/^0x/i, "").toLowerCase();
  if (key.length % 2 !== 0) fail(`${label} must be an even-length tagged-CBOR hexadecimal public key.`);
  return key;
}

async function requestedT3amsTrustedSigningKeys(value, netCfg) {
  if (value == null) return {};
  if (typeof value === "boolean" || String(value).trim() === "") {
    fail("--t3ams-peer-key requires owner=tagged-cbor-public-key (comma-separate multiple pins).");
  }
  const keys = {};
  for (const entry of String(value).split(",").map((item) => item.trim()).filter(Boolean)) {
    const at = entry.indexOf("=");
    if (at <= 0 || at === entry.length - 1 || entry.indexOf("=", at + 1) !== -1) {
      fail(`Invalid --t3ams-peer-key entry "${entry}". Use owner=tagged-cbor-public-key.`);
    }
    const account = await resolvePeer(entry.slice(0, at), netCfg);
    if (keys[account] != null) fail(`Duplicate T3ams signing-key pin for ${entry.slice(0, at)}.`);
    keys[account] = normalizeT3amsSigningKey(entry.slice(at + 1), `T3ams signing key for ${entry.slice(0, at)}`);
  }
  return keys;
}

function configuredTransport(cfg) {
  const transport = cfg.transport;
  if (typeof transport !== "string" || !TRANSPORTS.includes(transport)) {
    fail(`Invalid transport in config.json for "${cfg.name ?? "this bot"}": ${String(transport)}. Expected one of: ${TRANSPORTS.join(", ")}.`);
  }
  return transport;
}

function configuredT3amsTrustedSigningKeys(cfg, transport = configuredTransport(cfg)) {
  if (transport !== "t3ams") return {};
  const raw = cfg.t3amsTrustedSigningKeys ?? {};
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
    fail(`Invalid t3amsTrustedSigningKeys in config.json for "${cfg.name ?? "this bot"}".`);
  }
  const keys = {};
  for (const [account, signingKey] of Object.entries(raw)) {
    const normalizedAccount = toAccountHex(account);
    if (keys[normalizedAccount] != null) fail(`Duplicate T3ams signing-key pin for ${normalizedAccount} in config.json.`);
    keys[normalizedAccount] = normalizeT3amsSigningKey(signingKey, `T3ams signing key for ${normalizedAccount}`);
  }
  const allow = cfg.allow.map((account) => toAccountHex(account));
  const missing = allow.filter((account) => keys[account] == null);
  if (missing.length > 0) {
    // Not fatal: the transport parks these accounts' first DM requests until
    // the operator approves the presented key (`pca trust`). Surface it every
    // time so an operator can't mistake a parked owner for a broken bot.
    warn(`No verified T3ams signing-key pin yet for ${missing.length} allowlisted account${missing.length > 1 ? "s" : ""}. Their first DM waits for approval — review with:  pca trust ${cfg.name ?? "<bot>"}`);
  }
  return keys;
}

function t3amsEnvironment(cfg, transport = configuredTransport(cfg)) {
  if (transport !== "t3ams") return {};
  const values = {
    BOT_T3AMS_TRUSTED_SIGNING_KEYS: JSON.stringify(configuredT3amsTrustedSigningKeys(cfg, transport)),
    BOT_T3AMS_TOPIC_NAMESPACE: cfg.t3amsNamespace == null ? "" : normalizeT3amsNamespace(cfg.t3amsNamespace),
    // A custom People endpoint does not identify a matching Bulletin chain.
    // Fail closed for media instead of silently selecting a named testnet.
    BOT_T3AMS_BULLETIN_RPC: configuredNetworkProfile(cfg.networkProfile)?.bulletin.rpcEndpoint ?? "",
  };
  if (cfg.t3amsDisplayName != null) values.BOT_T3AMS_DISPLAY_NAME = normalizeT3amsDisplayName(cfg.t3amsDisplayName);
  if (cfg.t3amsAutoAcceptWorkspaces != null) {
    if (typeof cfg.t3amsAutoAcceptWorkspaces !== "boolean") {
      fail(`Invalid t3amsAutoAcceptWorkspaces in config.json for "${cfg.name ?? "this bot"}".`);
    }
    values.BOT_T3AMS_AUTO_ACCEPT_WORKSPACES = cfg.t3amsAutoAcceptWorkspaces ? "1" : "0";
  }
  return values;
}

function normalizeT3amsNamespace(value) {
  const namespace = String(value).trim();
  if (namespace === "") fail("--t3ams-namespace must be non-empty.");
  if (/[\0\r\n]/.test(namespace)) fail("--t3ams-namespace cannot contain a newline or NUL byte.");
  return namespace;
}

const t3amsSdkInstallHint = () => "Install the matching local T3ams BCTS tarball in bot-core, for example: npm install /path/to/t3ams-bcts-*.tgz";

async function inspectT3amsSdkForDeploy(transport) {
  if (transport !== "t3ams") return { ok: true };
  let bcts;
  try {
    // Importing is the real deployment requirement. A package.json check can
    // pass while a packed SDK or one of its transitive dependencies fails to
    // load in the bot process.
    bcts = await import("@t3ams/bcts");
  } catch (error) {
    return {
      ok: false,
      message: `Could not import the local @t3ams/bcts package required for T3ams deployment: ${String(error?.message ?? error)}. ${t3amsSdkInstallHint()}`,
    };
  }
  try {
    assertT3amsSdkContract(bcts);
  } catch (error) {
    return {
      ok: false,
      message: `The local @t3ams/bcts package is incompatible with this T3ams transport: ${String(error?.message ?? error)}. ${t3amsSdkInstallHint()}`,
    };
  }
  return { ok: true };
}

async function requireT3amsSdkForDeploy(transport) {
  const preflight = await inspectT3amsSdkForDeploy(transport);
  if (!preflight.ok) fail(preflight.message);
}

async function warnForT3amsSdkDeployPreflight(transport) {
  const preflight = await inspectT3amsSdkForDeploy(transport);
  if (!preflight.ok) {
    warn(`${preflight.message} This is only a dry run, so no deployment was blocked; a real T3ams deploy will fail until it is fixed.`);
  }
}

function configuredFileDelivery(cfg) {
  if (cfg.fileDelivery == null) return null;
  const profile = FILE_DELIVERY_PROFILES[cfg.networkProfile];
  if (typeof cfg.fileDelivery !== "object" || Array.isArray(cfg.fileDelivery)
      || profile == null
      || cfg.fileDelivery.profile !== profile.profile) {
    fail(`Invalid fileDelivery configuration for "${cfg.name ?? "this bot"}".`);
  }
  if (isPublicBot(cfg)) {
    fail(`"${cfg.name ?? "This bot"}" is public, so testnet file delivery is disabled to protect its finite storage allowance.`);
  }
  return profile;
}

function fileDeliveryEnvironment(cfg) {
  // The sandbox's HOP node (saved by create) is the bot's upload node and its
  // one trusted download host; the sandbox profile permits its ws:// loopback.
  if (cfg.networkProfile === SANDBOX.id) {
    if (typeof cfg.hopUrl !== "string" || !cfg.hopUrl) return {};
    let host;
    try { host = new URL(cfg.hopUrl).hostname; } catch { fail(`Invalid hopUrl in the configuration of "${cfg.name ?? "this bot"}".`); }
    return { BOT_HOP_UPLOAD_NODE: cfg.hopUrl, BOT_HOP_ALLOWED_NODES: host };
  }
  const profile = configuredFileDelivery(cfg);
  if (!profile) return {};
  return {
    BOT_HOP_UPLOAD_NODE: profile.uploadNode,
    BOT_HOP_ALLOWED_NODES: profile.allowedNodes.join(","),
  };
}

function networkEnvironment(cfg) {
  return {
    BOT_NETWORK_PROFILE: cfg.networkProfile ?? "",
    // The sandbox directory is the bot's People chain; its URL is the backendUrl.
    ...(cfg.networkProfile === SANDBOX.id ? { BOT_SANDBOX_URL: cfg.backendUrl } : {}),
  };
}

function seedFromHex(seedHex) {
  const hex = String(seedHex ?? "").trim().replace(/^0x/i, "");
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error("bot seed must be exactly 32 bytes of hex");
  return new Uint8Array(Buffer.from(hex, "hex"));
}

function fileAllowanceAccount(seed) {
  const pair = deriveSr25519PairFromSeed(seed, "//allowance//bulletin//chat");
  return { hex: bytesToHex(pair.publicKey), address: ss58Address(pair.publicKey, 42) };
}

function fileAllowanceAccountForBot(name) {
  if (!fs.existsSync(secretPath(name))) fail(`No secret found for "${name}".`);
  const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
  return fileAllowanceAccount(seedFromHex(secret.seedHex));
}

function formatAllowanceBytes(value) {
  if (typeof value !== "bigint") return "quota unavailable";
  const mib = 1024n * 1024n;
  if (value >= mib) {
    const whole = value / mib;
    const tenths = (value % mib) * 10n / mib;
    return `${whole}.${tenths} MiB`;
  }
  if (value >= 1024n) return `${value / 1024n} KiB`;
  return `${value} B`;
}

function fileAllowanceStatusText(status) {
  if (status?.action === "finalization-unknown") {
    return "faucet finalization is unknown; check status and recover before another grant";
  }
  if (status?.action === "provisioning-pending") {
    return "a prior local allowance submission needs recovery before another grant";
  }
  if (status?.statusVerified === false) {
    return "faucet transaction finalized; storage status verification is pending";
  }
  if (!status.present) return "not authorized";
  if (!status.active) {
    return status.expiresAt == null ? "authorization status is incomplete" : `expired at block ${status.expiresAt}`;
  }
  const expiry = status.expiresAt == null ? "active"
    : `active through block ${status.expiresAt}${status.remainingBlocks == null ? "" : ` (${status.remainingBlocks} blocks remaining)`}`;
  if (status.remainingTransactions == null || status.remainingBytes == null) return expiry;
  return `${expiry}; ${status.remainingTransactions} transactions and ${formatAllowanceBytes(status.remainingBytes)} remain`;
}

function printFileAllowanceStatus(account, status) {
  console.log(`  allowance: ${account.address}`);
  console.log(`  storage:   ${fileAllowanceStatusText(status)}`);
}

async function provisionTestnetFileAllowance(name, cfg, { optional = true, account = null } = {}) {
  const profile = configuredFileDelivery(cfg);
  if (!profile) return null;
  const allowance = account ?? fileAllowanceAccountForBot(name);
  let provisioningLock = null;
  let retainLock = false;
  try {
    provisioningLock = acquireAllowanceProvisioningLock(name, profile.networkProfile, allowance.address);
    step(`Provisioning ${profile.bulletinNetwork} file allowance…`);
    const result = await ensureTestnetFileAllowance({
      address: allowance.address,
      networkProfile: profile.networkProfile,
      onSubmissionStarting: provisioningLock.markUnresolved,
    });
    if (result.statusVerified === false) {
      retainLock = true;
      ok(`${profile.networkName} file allowance transaction finalized.`);
    } else if (!hasSufficientTestnetFileAllowance(result)) {
      warn(`The ${profile.networkName} faucet transaction finalized, but the resulting allowance is still too low or too close to expiry.`);
    } else if (result.action === "already-authorized") {
      ok(`${profile.networkName} file allowance is already ready.`);
    } else if (result.action === "refreshed") {
      ok(`${profile.networkName} file allowance expiry was refreshed.`);
    } else {
      ok(`${profile.networkName} file allowance is ready.`);
    }
    note(fileAllowanceStatusText(result));
    if (result.statusVerified === false) {
      warn("The faucet transaction finalized, but its follow-up status query could not be completed. Check it with pca storage " + name + " status.");
      note(`After verifying the result, clear the local guard:  pca storage ${name} recover`);
      if (!optional) process.exitCode = 1;
    }
    return { ...result, account: allowance };
  } catch (error) {
    const message = String(error?.message ?? error);
    if (error instanceof TestnetAllowanceFinalizationUnknownError) {
      // The marker was written before signAndSubmit. Keep it until an operator
      // checks current state and explicitly recovers the local guard.
      try { provisioningLock?.markUnresolved("unknown"); } catch { /* marker is already retained */ }
      retainLock = true;
      warn(`The public ${profile.networkName} faucet may have accepted this allowance grant. Do not retry it yet.`);
      note(`Wait for finalization, then check:  pca storage ${name} status`);
      note(`After verifying the result, clear the local guard:  pca storage ${name} recover`);
      if (!optional) process.exitCode = 1;
      return {
        action: "finalization-unknown",
        present: null,
        active: null,
        expiresAt: null,
        currentBlock: null,
        remainingBlocks: null,
        remainingTransactions: null,
        remainingBytes: null,
        statusVerified: false,
        account: allowance,
        error: message,
      };
    }
    if (error?.code === "TESTNET_FILE_ALLOWANCE_PROVISIONING_PENDING") {
      warn(message);
      note(`Check the current state:  pca storage ${name} status`);
      note(`After verifying it, recover the local guard:  pca storage ${name} recover`);
      if (!optional) process.exitCode = 1;
      return {
        action: "provisioning-pending",
        present: null,
        active: null,
        expiresAt: null,
        currentBlock: null,
        remainingBlocks: null,
        remainingTransactions: null,
        remainingBytes: null,
        account: allowance,
        error: message,
      };
    }
    if (!optional) throw new Error(`${profile.networkName} file allowance could not be provisioned: ${message}`);
    warn(`Couldn't provision the ${profile.networkName} file allowance: ${message}`);
    note(`Check it locally:  pca storage ${name} status`);
    note(`Grant it only if needed:  pca storage ${name} grant`);
    note(`If the public testnet faucet is unavailable, use ${profile.consoleUrl}.`);
    return { action: "unavailable", account: allowance, error: message };
  } finally {
    if (provisioningLock && !retainLock) provisioningLock.release();
  }
}

function printTestnetFileAllowanceGuide(cfg, seed, provisioned = null) {
  const profile = configuredFileDelivery(cfg);
  if (!profile) return;
  const account = fileAllowanceAccount(seed);
  console.log("Testnet file delivery:");
  note(`${profile.bulletinNetwork} is configured for this private bot.`);
  console.log(`  ${c(account.address, "36")}`);
  note(`account id: ${account.hex}`);
  if (provisioned?.action === "finalization-unknown") {
    note(`The faucet submission is awaiting confirmation. Check it:  pca storage ${cfg.name} status`);
    note(`Then clear the local guard before another grant:  pca storage ${cfg.name} recover`);
  } else if (provisioned?.action === "provisioning-pending") {
    note(`A previous local submission needs recovery. Check it:  pca storage ${cfg.name} status`);
    note(`Then clear the local guard:  pca storage ${cfg.name} recover`);
  } else if (provisioned?.statusVerified === false) {
    note(`The faucet transaction needs a verified status check:  pca storage ${cfg.name} status`);
    note(`Then clear the local guard before another grant:  pca storage ${cfg.name} recover`);
  } else if (["authorized", "refreshed", "refreshed-and-authorized"].includes(provisioned?.action)) {
    note(`The local PCA CLI provisioned this derived account through the public ${profile.networkName} faucet.`);
  } else if (provisioned?.action === "already-authorized") {
    note(`This derived account already has usable ${profile.networkName} storage allowance.`);
  } else {
    note(`Check it:  pca storage ${cfg.name} status`);
    note(`Grant it only if needed:  pca storage ${cfg.name} grant`);
  }
  note("Only this derived account is authorized. This is a local CLI action, not a bot-runtime action; production uses a separate operator flow.");
}

function modelPolicyEnvironment(cfg) {
  const policy = configuredModelPolicy(cfg);
  if (policy.open) {
    if (isPublicBot(cfg)) {
      fail(`"${cfg.name ?? "This bot"}" is public, so unrestricted model switching is not allowed. Use an approved model list or lock switching.`);
    }
    return { BOT_AI_MODEL_SWITCHING: "open" };
  }
  // Always emit a policy for direct model engines. This makes an old config
  // with no model fields safely locked instead of inheriting a runtime default.
  return { BOT_AI_ALLOWED_MODELS: (policy.allowedModels ?? []).join(",") };
}

function applyModelPolicyEnvironment(env, cfg) {
  // Local runs begin with the caller's environment. Never let a shell-level
  // setting silently change the policy saved for this bot.
  delete env.BOT_AI_ALLOWED_MODELS;
  delete env.BOT_AI_MODEL_SWITCHING;
  Object.assign(env, modelPolicyEnvironment(cfg));
}

function envLine(key, value) {
  const text = String(value ?? "");
  if (/[\0\r\n]/.test(text)) fail(`${key} cannot contain a newline or NUL byte.`);
  return `${key}=${text}`;
}

function remoteDir(value) {
  const dir = flagValue(value, "remote-dir").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(dir)
      || dir.startsWith("/")
      || dir.split("/").some((part) => part === "..")) {
    fail(`--remote-dir must be a relative path made of letters, digits, ., _, -, and / (got ${String(value)})`);
  }
  return dir;
}

function containerName(value) {
  const name = String(value).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
    fail(`Invalid Docker container name in config: ${String(value)}`);
  }
  return name;
}

function sshTarget(value) {
  const target = flagValue(value, "host").trim();
  if (!/^[A-Za-z0-9_.:@\[\]-]+$/.test(target) || target.startsWith("-")) {
    fail(`Invalid SSH target: ${String(value)}`);
  }
  return target;
}

const shellQuote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
const redactEnv = (content) => content.replace(/^([A-Z0-9_]*(?:SEED_HEX|TOKEN|API_KEY))=.*/gm, "$1=<hidden>");

const deeplink = (accountIdHex) => {
  if (!accountIdHex) return null;
  const id = String(accountIdHex).replace(/^0x/, "");
  return `polkadotapp://chat?id=0:0x${id}&force=false&chatId=${id}`;
};
// Print the "message it" block, skipping the deeplink when the account isn't in
// the local config (username search still works).
const printReachLine = (accountIdHex, username) => {
  const link = deeplink(accountIdHex);
  if (link) console.log(`  ${c(link, "36")}`);
  if (username) note(`${link ? "or search" : "search"}: ${username}`);
};

function printT3amsReachLine({ name, username, registered }) {
  const dotnsUsername = typeof username === "string" ? username.trim() : "";
  const registerCommand = `pca register ${name ?? "<botname>"}`;
  if (dotnsUsername && registered) {
    note(`Search or invite ${dotnsUsername} in T3ams.`);
    return;
  }
  if (dotnsUsername) {
    warn(`This T3ams bot's DotNS username (${dotnsUsername}) is not confirmed yet.`);
  } else {
    warn("This T3ams bot has no registered DotNS username yet.");
  }
  note(`Register it before people can search or invite it in T3ams:  ${registerCommand}`);
}

async function cmdCreate(name, flags) {
  if (!name) fail("Usage: pca create <botname>   (the first argument is your bot's name, e.g. pca create mycoolbot)");
  // A `.NN` suffix requests that username number (e.g. `create mycoolbot.69` =
  // `--digits 69`) and keeps the local name distinct, so several bots can share
  // one base name with different numbers.
  const dotted = /^([a-z][a-z0-9-]{1,30})\.(\d{2})$/.exec(name);
  if (dotted && !flags.digits) flags.digits = dotted[2];
  if (!dotted && !/^[a-z][a-z0-9-]{1,30}$/.test(name)) {
    fail(`Name must be lowercase letters/digits/hyphens starting with a letter — optionally ending in ".NN" (two digits) to request that username number, e.g. mycoolbot or mycoolbot.69.`);
  }
  if (fs.existsSync(botDir(name))) fail(`Bot "${name}" already exists (${botDir(name)}). Use a different name.`);
  const brain = String(flags.brain ?? "echo").toLowerCase();
  if (!BRAINS.includes(brain)) fail(`--brain must be one of: ${BRAINS.join(", ")}`);
  const transport = String(flags.transport ?? DEFAULT_TRANSPORT).toLowerCase();
  if (!TRANSPORTS.includes(transport)) fail(`--transport must be one of: ${TRANSPORTS.join(", ")}`);
  warnMissingBrainCli(brain);
  const requestedNetwork = String(flags.network ?? DEFAULT_NETWORK_PROFILE);
  const profile = configuredNetworkProfile(requestedNetwork);
  if (!profile && !requestedNetwork.startsWith("wss://")) {
    fail(`--network must be one of ${NAMED_NETWORK_IDS.join(", ")} or a full wss:// People endpoint.`);
  }
  if (flags["sandbox-url"] != null && profile?.id !== SANDBOX.id) fail("--sandbox-url only applies with --network sandbox.");
  // The sandbox's endpoints exist only while its daemon runs: ask it. The
  // control API doubles as the bot's identity backend (it registers the bot)
  // and as its People directory (BOT_SANDBOX_URL at run time).
  let sandboxStoreUrl = null;
  let sandboxHopUrl = null;
  let sandboxUrl = null;
  if (profile?.id === SANDBOX.id) {
    sandboxUrl = resolveSandboxUrl(flags["sandbox-url"]);
    try {
      const res = await fetch(new URL("/api/node", sandboxUrl), { signal: AbortSignal.timeout(5000) });
      const nodeInfo = await res.json();
      sandboxStoreUrl = nodeInfo.url;
      if (typeof sandboxStoreUrl !== "string") throw new Error("no store node url");
      // The daemon's HOP node plays the Bulletin network for attachments.
      sandboxHopUrl = typeof nodeInfo.hopUrl === "string" ? nodeInfo.hopUrl : null;
    } catch { fail(`No sandbox at ${sandboxUrl} — start one with: pcs up   (or point at it with --sandbox-url / PCA_SANDBOX_URL)`); }
  }
  const endpoint = String(flags.endpoint ?? sandboxStoreUrl ?? profile?.peopleEndpoints[0] ?? requestedNetwork);
  let endpointUrl;
  try { endpointUrl = new URL(endpoint); }
  catch { fail("--network/--endpoint must be a valid wss:// People endpoint."); }
  // Only the sandbox may speak plain ws://: its store node is on this machine.
  const allowedProtocols = profile?.insecureEndpoints ? ["wss:", "ws:"] : ["wss:"];
  if (!allowedProtocols.includes(endpointUrl.protocol) || endpointUrl.username || endpointUrl.password) {
    fail("--network/--endpoint must be a credential-free wss:// People endpoint.");
  }
  const networkProfile = profile?.id ?? null;
  const fileDeliveryProfile = FILE_DELIVERY_PROFILES[networkProfile] ?? null;
  const backendUrl = flags.backend
    ? String(flags.backend)
    : sandboxUrl ?? profile?.identityBackendUrl ?? PASEO.identityBackendUrl;
  const allowInputs = [
    ...String(flags.allow ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    ...(flags.owner ? [String(flags.owner)] : []),
  ];
  const allow = [];
  const allowLabels = {}; // hex -> what the human typed (username/address), for display
  for (const input of allowInputs) {
    const hex = await resolvePeer(input, { endpoint, networkProfile });
    allow.push(hex);
    allowLabels[hex] = String(input).trim().replace(/^@/, "");
  }
  if (transport !== "t3ams" && flags["t3ams-peer-key"] != null) {
    fail("--t3ams-peer-key is only valid with --transport t3ams.");
  }
  if (transport !== "t3ams" && (flags["t3ams-namespace"] != null || flags["t3ams-display-name"] != null
      || flags["t3ams-auto-accept-workspaces"] != null || flags["t3ams-no-auto-accept-workspaces"] != null)) {
    fail("T3ams namespace, display-name, and workspace-enrollment flags require --transport t3ams.");
  }
  if (flags["t3ams-auto-accept-workspaces"] === true && flags["t3ams-no-auto-accept-workspaces"] === true) {
    fail("Use only one of --t3ams-auto-accept-workspaces or --t3ams-no-auto-accept-workspaces.");
  }
  const t3amsDisplayName = flags["t3ams-display-name"] == null
    ? null
    : normalizeT3amsDisplayName(flagValue(flags["t3ams-display-name"], "t3ams-display-name"));
  const t3amsNamespace = flags["t3ams-namespace"] == null
    ? null
    : typeof flags["t3ams-namespace"] === "boolean"
      ? fail("--t3ams-namespace requires a value.")
      : normalizeT3amsNamespace(flags["t3ams-namespace"]);
  if (transport === "t3ams" && t3amsNamespace == null) {
    warn("No T3ams topic namespace configured. This bot will derive unscoped topics and be invisible to namespaced app deployments.");
    note("Find the matching namespace in the T3ams app under Settings → Debug → topic context, then recreate with --t3ams-namespace <ns>.");
  }
  const t3amsAutoAcceptWorkspaces = flags["t3ams-auto-accept-workspaces"] === true
    ? true
    : flags["t3ams-no-auto-accept-workspaces"] === true
      ? false
      : null;
  const t3amsTrustedSigningKeys = transport === "t3ams"
    ? await requestedT3amsTrustedSigningKeys(flags["t3ams-peer-key"], { endpoint, networkProfile })
    : {};
  // Accounts without a --t3ams-peer-key pin aren't rejected: their first DM
  // is parked by the bot until the operator verifies the presented key out of
  // band and approves it with `pca trust` (deferred pinning, never TOFU).
  const missingT3amsPins = transport === "t3ams" ? allow.filter((account) => t3amsTrustedSigningKeys[account] == null) : [];
  const isPublic = flags.public === true;
  // Safety: a paid brain left open to everyone can burn the deployer's quota.
  if (allow.length === 0 && !isPublic && PAID_BRAINS.has(brain)) {
    fail(`The "${brain}" brain spends your quota, so this bot can't be left open by default.\n  Lock it to you:  --owner <your Polkadot app address>\n  Or open to all:  --public`);
  }
  const register = flags["no-register"] !== true;
  // Network username must be >=6 lowercase letters; default to the bot name.
  const wantUsername = String(flags.username ?? name);
  if (register && !/^[a-z]{6,}(\.\d{2})?$/.test(wantUsername)) {
    fail(`To register, the name/username must be 6+ lowercase letters. Pass --username <letters> (or --no-register).`);
  }
  // If a specific .NN was requested, check it's free BEFORE any crypto or
  // registration — a taken number should fail fast and friendly, not as a raw
  // backend error. (No request = the network auto-assigns a free number.)
  const wantDigits = flags.digits ? String(flags.digits) : (/\.(\d{2})$/.exec(wantUsername)?.[1] ?? null);
  if (register && wantDigits) {
    const full = `${wantUsername.replace(/\.\d{2}$/, "")}.${wantDigits}`;
    let taken = false;
    try {
      if (sandboxUrl) taken = (await createSandboxDirectory(sandboxUrl).usernameOwner(full)) != null;
      // The backend's search is the one read it keeps (the single lookup is
      // retired); an exact match on the chain's form of the name.
      else taken = (await searchUsernames({ backendUrl, prefix: full.replace(/\.\d{2}$/, "") })).some((hit) => hit.username === full);
    } catch { /* backend unreachable here — let registration surface it */ }
    if (taken) fail(`The username ${full} is already taken.\n  Pick another number:  --digits <NN>\n  Or drop --digits and the network assigns a free one automatically.`);
  }

  step(`Creating bot "${name}"…`);
  const mnemonic = generateMnemonic(128);
  const seed = mnemonicToMiniSecret(mnemonic);
  const wallet = deriveSr25519PairFromSeed(seed, "//wallet");
  const identifierKey = encodeAccountEcdhKey(x25519PublicKeyFromPrivateKey(deriveX25519PrivateKey(seed)));
  const accountIdHex = bytesToHex(wallet.publicKey);
  const address = ss58Address(wallet.publicKey, 42);
  ok("Generated your bot's identity");

  fs.mkdirSync(botDir(name), { recursive: true, mode: 0o700 });
  const secret = { mnemonic, seedHex: bytesToHex(seed) };
  saveSecret(name, secret);
  const config = {
    name, endpoint, backendUrl, brain, transport, allow, allowLabels,
    ...(Object.keys(t3amsTrustedSigningKeys).length > 0 ? { t3amsTrustedSigningKeys } : {}),
    ...(t3amsNamespace != null ? { t3amsNamespace } : {}),
    ...(t3amsDisplayName != null ? { t3amsDisplayName } : {}),
    ...(t3amsAutoAcceptWorkspaces != null ? { t3amsAutoAcceptWorkspaces } : {}),
    ...(networkProfile ? { networkProfile } : {}),
    // Testnet uploads can spend a finite Bulletin allowance. Configure the
    // known HOP profile only for an allowlisted bot, never a public one.
    ...(fileDeliveryProfile && allow.length > 0
      ? { fileDelivery: { profile: fileDeliveryProfile.profile } }
      : {}),
    // The sandbox's HOP node is free: every sandbox bot may return files.
    ...(sandboxHopUrl ? { hopUrl: sandboxHopUrl } : {}),
    // The public half of the upload signer (//allowance//bulletin//chat);
    // /health reports it too. The sandbox registers it for its allowance.
    bulletinAccount: fileAllowanceAccount(seed).hex,
    ...(flags.model != null ? { model: flagValue(flags.model, "model") } : {}), // pin per-brain model
    bridgePort: portFlag(flags.port ?? 8799),
    bridgeToken: newBridgeToken(),
    account: accountIdHex, address, identifierKey: bytesToHex(identifierKey),
    username: null, registered: false, createdAt: new Date().toISOString(),
  };
  saveConfig(name, config);
  ensurePersonaFile(name, brain);
  ensureBotInfoFile(name, brain);

  let reg = "skipped";
  if (register) {
    // Registration can fail or stay unconfirmed; the bot dir already exists, so
    // don't hard-exit — leave it resumable via `pca register`.
    reg = await runRegistration(name, config, { secret, wantUsername, digits: wantDigits, wait: flags.wait });
  } else {
    note("Skipped registration (--no-register). Register later:  pca register " + name);
  }

  // A hard registration failure means nobody can message the bot yet — don't
  // print the success epilogue (deeplink + "Start it"), and exit non-zero so a
  // scripted `pca create … && pca deploy …` stops instead of deploying it.
  if (reg === "failed" || reg === "declined") {
    console.log();
    warn(`"${name}" was created but isn't registered, so people can't message it yet.`);
    if (reg === "failed") note(`Finish registration:  pca register ${name}`);
    process.exitCode = 1;
    return;
  }

  // This testnet-only grant is deliberately performed by the local CLI, not
  // by the deployed bot. A temporary faucet outage must not strand a newly
  // registered chat identity, so the helper leaves an explicit retry command.
  const provisionedAllowance = config.fileDelivery && register
    ? await provisionTestnetFileAllowance(name, config, { account: fileAllowanceAccount(seed) })
    : null;

  console.log();
  console.log(allow.length ? `Locked to ${allow.length} allowlisted address${allow.length > 1 ? "es" : ""}${transport === "t3ams" && missingT3amsPins.length === 0 ? " with pinned T3ams signing keys" : ""} — only they can message it.`
                   : "Open — anyone can message it.");
  if (transport === "t3ams") {
    console.log("Message your bot in T3ams:");
    printT3amsReachLine(config);
    if (missingT3amsPins.length > 0) {
      note(`First contact needs a one-time approval: run the bot, send it a DM, then confirm the key with  pca trust ${name}`);
    }
  } else {
    console.log("Message your bot in the Polkadot app:");
    console.log(`  ${c(deeplink(accountIdHex), "36")}`);
    if (config.username && config.registration?.method !== "fee") note(`or search: ${config.username}`);
  }
  console.log();
  note(`Start it:  pca run ${name}`);
  if (config.fileDelivery) {
    console.log();
    printTestnetFileAllowanceGuide(config, seed, provisionedAllowance);
  } else if (fileDeliveryProfile && allow.length === 0) {
    note("Testnet outbound file delivery is disabled for this public bot to protect a finite storage allowance.");
  }
}

// Register a bot on the network and wait for confirmation. Idempotent and
// resumable: claims the username only if not already claimed (re-POSTing a
// claimed name risks a conflict), then waits for attestation. Never throws —
// on failure it explains how to retry, so a bot dir is never a dead end.
// Returns "registered" | "pending" (claim ok, confirmation outstanding) |
// "failed" (no claim happened; a retry may succeed) | "declined" (the
// backend refused the account for good) so callers can set an honest exit
// code and say whether a retry helps.
async function runRegistration(name, config, { secret, wantUsername, digits, wait }) {
  let queue = null;
  if (BANDERSNATCH_BIN && !fs.existsSync(BANDERSNATCH_BIN)) {
    fail(`PCA_BANDERSNATCH_CLI points at ${BANDERSNATCH_BIN}, which doesn't exist.`);
  }
  const save = () => saveConfig(name, config);
  if (!config.username && config.networkProfile === SANDBOX.id) {
    // The sandbox directory registers directly: no proof, no backend session.
    step("Registering your bot in the sandbox…");
    const username = digits && !/\.\d{2}$/.test(wantUsername) ? `${wantUsername}.${digits}` : wantUsername;
    try {
      const entry = await createSandboxDirectory(config.backendUrl).register({ account: config.account, username, identifierKey: config.identifierKey, bulletinAccount: config.bulletinAccount ?? null });
      config.username = entry.username;
      save();
    } catch (e) {
      warn(`Registration didn't complete: ${e instanceof Error ? e.message : String(e)}`);
      note(`Is the sandbox up (pcs up)? Retry when ready:  pca register ${name}`);
      return "failed";
    }
    ok(`Registered as ${config.username}`);
  } else if (!config.username) {
    if (!secret?.mnemonic) { warn(`No mnemonic stored for "${name}" (imported bot?), so it can't be registered here.`); return "failed"; }
    step("Registering your bot on the network…");
    let result;
    let identitySession;
    try {
      // The claim is signed the way the network's People chain checks
      // signatures, so that is read from the chain first.
      const signingContext = await withDirectory(config, (directory) => directory.signingContext());
      identitySession = await identitySessionFor(name, config, secret);
      result = await registerIdentity({
        mnemonic: secret.mnemonic,
        username: wantUsername,
        digits: digits ?? null,
        backendUrl: config.backendUrl,
        signingContext,
        bandersnatchBin: BANDERSNATCH_BIN,
        identityToken: identitySession?.token,
      });
    } catch (e) {
      return registrationFailed(e, `pca register ${name}`);
    }
    config.username = result.username;
    save();
    if (secret.identityRegistrationSession != null) {
      delete secret.identityRegistrationSession;
      saveSecret(name, secret);
    }
    ok(`Registered as ${result.username}`);
    queue = registrationQueueFor(config, result.outcome, result.queue, identitySession?.token);
  } else if (config.registered) {
    ok(`Already registered as ${config.username}.`); return "registered";
  } else {
    if (secret?.identityRegistrationSession != null) {
      delete secret.identityRegistrationSession;
      saveSecret(name, secret);
    }
    step(`Username ${config.username} already claimed; waiting for the network to confirm…`);
  }
  return waitForConfirmation(name, config, wait, { queue });
}

// `--greet <username|address>[,…]`: the bot opens a chat with these people
// on start, once ever per person, without changing who may message it. Names
// resolve like --owner (DotNS, then the People chain). On an allowlisted bot a
// target must be on the allowlist, or the bot would ignore their replies.
// Sets flags.greetToHex (comma-separated account hexes) for the env builders.
async function resolveGreetTo(name, flags) {
  if (flags.greet == null) return;
  if (flags.greet === true || String(flags.greet).trim() === "") fail("--greet needs a username or address, e.g. --greet myname.42. To greet the bot's allowlisted owners, use --greet-owner.");
  if (!name) return;
  const cfg = readConfig(name);
  const hexes = [];
  for (const input of String(flags.greet).split(",").map((s) => s.trim()).filter(Boolean)) {
    const hex = await resolvePeer(input, { endpoint: cfg.endpoint, networkProfile: cfg.networkProfile });
    if (cfg.allow.length > 0 && !cfg.allow.includes(hex)) {
      fail(`"${input}" isn't on ${name}'s allowlist, so the bot would ignore their replies. Add them as an owner, or greet an allowlisted owner.`);
    }
    if (!hexes.includes(hex)) hexes.push(hex);
  }
  flags.greetToHex = hexes.join(",");
}

// `pca register <bot> --paid`: PeopleLite.register_with_fee from the bot's own
// account (lib/paid-registration.mjs). It spends the runtime's registration
// fee, which is not refunded, so it runs only when asked for; on Polkadot also
// only with --yes. It reads the terms, then dry-runs the real call (fee,
// transaction fee, refusal) and stops before paying when the chain would refuse.
const formatPlanck = (planck, decimals, symbol) => {
  const d = 10n ** BigInt(decimals);
  const whole = planck / d;
  const frac = (planck % d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ${symbol}`;
};
async function runPaidRegistration(name, config, { secret, flags }) {
  if (config.networkProfile === SANDBOX.id) { warn("The sandbox registers for free:  pca register " + name); return "failed"; }
  if (!secret?.mnemonic) { warn(`No mnemonic stored for "${name}" (imported bot?), so it can't be registered here.`); return "failed"; }
  if (config.registered) { ok(`"${name}" is already registered${config.username ? ` as ${config.username}` : ""}.`); return "registered"; }
  if (BANDERSNATCH_BIN && !fs.existsSync(BANDERSNATCH_BIN)) fail(`PCA_BANDERSNATCH_CLI points at ${BANDERSNATCH_BIN}, which doesn't exist.`);
  const mainnet = config.networkProfile === "polkadot";
  const endpoints = peopleEndpointsFor(config.endpoint, config.networkProfile);
  const client = createChainClient(endpoints, { onMetadataMiss: () => note("Downloading the network's metadata (one time after a network update, up to a minute)…") });
  try {
    await awaitRuntime(client);
    const api = client.getUnsafeApi();
    const spec = await client.getChainSpecData().catch(() => null);
    const decimals = Number(spec?.properties?.tokenDecimals ?? 10);
    const symbol = String(spec?.properties?.tokenSymbol ?? "units");
    const money = (v) => formatPlanck(v, decimals, symbol);

    // The username: base.NN; a base without digits gets a free number.
    let username = null;
    const shapeProbe = await readPaidRegistrationTerms(api, config.account);
    if (shapeProbe.withUsername) {
      const want = String(flags.username ?? config.username ?? name).replace(/^@/, "");
      if (/\.\d{2,}$/.test(want)) username = parsePaidUsername(want).username;
      else {
        const base = parsePaidUsername(`${want}.00`).base;
        for (let i = 0; i < 30 && !username; i += 1) {
          const candidate = `${base}.${String(10 + Math.floor(Math.random() * 90))}`;
          const owner = await api.query.Resources.UsernameOwnerOf.getValue(new TextEncoder().encode(candidate), { at: "best" }).catch(() => null);
          if (owner == null) username = candidate;
        }
        if (!username) { warn(`No free number found for ${base}; pick one:  pca register ${name} --paid --username ${base}.NN`); return "failed"; }
      }
    }
    const terms = await readPaidRegistrationTerms(api, config.account, { username });

    step(`Paid registration on ${config.networkProfile}: PeopleLite.register_with_fee`);
    note(`Account: ${config.address ?? config.account}`);
    if (terms.alreadyLite) { warn("This account is already a lite person; nothing to pay for."); return "failed"; }
    if (!terms.collectionCreated) { warn("This network has not created its lite people collection yet: the chain refuses every lite registration."); return "failed"; }
    if (terms.maxLitePeople != null && terms.litePeople >= terms.maxLitePeople) { warn(`The network is at its cap of ${terms.maxLitePeople} lite people.`); return "failed"; }
    if (terms.throttle?.throttled && terms.throttle.left === 0) { warn(`No paid registrations left in this period. Retry in about ${Math.ceil(terms.throttle.resetsInSecs / 3600)} h.`); return "failed"; }
    if (username && terms.usernameOwner) { warn(`${username} is taken on the People chain. Pick another:  pca register ${name} --paid --username ${username.split(".")[0]}.NN`); return "failed"; }

    // Build the real call, then ask the chain what it would do with it: the
    // fee it moves, the transaction fee, or its refusal. Nothing is paid yet.
    const signingContext = await withDirectory(config, (directory) => directory.signingContext());
    step("Building the lite person proof…");
    const registration = await buildPaidRegistration({ mnemonic: secret.mnemonic, username: terms.withUsername ? username : null, signingContext, bandersnatchBin: BANDERSNATCH_BIN });
    if (registration.account.toLowerCase() !== String(config.account).toLowerCase()) fail("The stored mnemonic does not match this bot's account.");
    const call = encodeRegisterWithFeeCall({ palletIndex: terms.palletIndex, callIndex: terms.callIndex, registration, withUsername: terms.withUsername });
    step("Checking the registration with the chain (dry run, nothing is paid)…");
    const dry = await dryRunPaidRegistration(api, call, config.account);
    const fee = terms.fee ?? (dry.ok ? dry.fee : null);
    const txFee = dry.txFee ?? 10n ** BigInt(decimals); // one whole token when the chain does not quote it

    note(`Fee: ${fee == null ? "unknown (the dry run failed)" : money(fee)}, paid to the lite people pot, not refunded.${terms.fee == null && fee != null ? " (Read from the dry run.)" : ""}`);
    if (dry.txFee != null) note(`Transaction fee: about ${money(dry.txFee)}`);
    if (username) note(`Username: ${username} (on the People chain)`);
    else note("This runtime's paid registration takes no username.");
    note("No dotNS name: the gateway reserves those for attested registrations only, so the app's search will not list the bot.");
    if (terms.throttle?.throttled) note(`Network-wide limit: ${terms.throttle.left} paid registration(s) left in this period (resets in ${Math.ceil(terms.throttle.resetsInSecs / 3600)} h).`);

    const fundingNote = () => note(`Send ${symbol} to ${config.address ?? config.account} on the ${config.networkProfile} People chain, then run this again.`);
    if (fee != null) {
      // The pallet transfers with Preservation::Preserve: the account keeps its existential deposit.
      const need = fee + terms.existentialDeposit + txFee;
      if (terms.free < need) {
        warn(`The account holds ${money(terms.free)}; it needs about ${money(need)} (fee + existential deposit + transaction fee).`);
        fundingNote();
        return "failed";
      }
    }
    if (!dry.ok) {
      warn(`The chain would refuse this registration: ${dry.error}`);
      if (/^(Token|Balances)\./.test(dry.error)) fundingNote();
      return "failed";
    }
    if (mainnet && flags.yes !== true) {
      warn(`This spends real ${symbol} (${money(fee)}). To go ahead:  pca register ${name} --paid${flags.username ? ` --username ${flags.username}` : ""} --yes`);
      return "failed";
    }

    const { accountId, sign } = deriveIdentityKeys(secret.mnemonic);
    step("Submitting (waits for the best block, up to 60 s)…");
    const included = await submitPaidRegistration(api, call, { publicKey: accountId, sign });
    ok(`Registered with a fee: block ${included.block?.number ?? "?"}, tx ${included.txHash}`);
    if (username) config.username = username;
    config.registration = { method: "fee", at: new Date().toISOString(), txHash: included.txHash };
    saveConfig(name, config);
  } catch (e) {
    warn(`Paid registration didn't complete: ${e instanceof Error ? e.message : String(e)}`);
    note(`Nothing was paid unless the chain reported the call in a block. Check:  pca status ${name}`);
    return "failed";
  } finally {
    client.destroy?.();
  }
  // The call registers the chat key in the same block; confirm it is
  // readable. No dotNS wait: a paid registration never gets a name there.
  step("Checking the network holds the bot's chat key…");
  let identifierKey = null;
  try { identifierKey = await withDirectory(config, (directory) => directory.identifierKeyFor(config.account)); } catch (e) { warn(`Couldn't reach the network: ${e instanceof Error ? e.message : String(e)}`); }
  if (identifierKey == null) { warn(`The chain does not show the chat key yet. Check:  pca status ${name}`); return "pending"; }
  config.registered = true;
  saveConfig(name, config);
  ok("Confirmed — your bot is live. People reach it by its link (pca info), not by app search.");
  return "registered";
}

// A claim the backend could not take. PAYMENT_REQUIRED is final: the
// backend stored nothing and answers a retry the same way.
function registrationFailed(e, retry) {
  warn(`Registration didn't complete: ${e instanceof Error ? e.message : String(e)}`);
  if (e?.registrationOutcome === "PAYMENT_REQUIRED") {
    note("Retrying won't change this answer. The network's identity service decides which accounts get a free username.");
    return "declined";
  }
  note(`Retry when ready:  ${retry}`);
  return "failed";
}

// What waitForConfirmation needs to follow a claim the backend queued: its
// standing at claim time, and the claim's bearer to read the queue with.
function registrationQueueFor(config, outcome, standing, identityToken) {
  if (outcome !== "QUEUED") return null;
  note(`The network's identity service put this registration in a queue${standing ? ` (position ${standing.position})` : ""}. It takes effect when it reaches the front.`);
  return { backendUrl: config.backendUrl, identityToken: identityToken ?? null, standing };
}

// The bearer a username claim carries: on a client-proof profile (Products
// Devnet or Paseo) a session minted with the bot's own wallet key — or the issued
// PCA_IDENTITY_TOKEN, or the saved session, or the PCA_IDENTITY_VOUCHER
// after a refusal (lib/register.mjs) — persisted in secret.json until the
// claim is in; elsewhere only an issued token, when given.
async function identitySessionFor(name, config, secret) {
  if (usesAutomaticIdentityRegistration(config)) {
    return acquireIdentitySession({
      backendUrl: config.backendUrl,
      mnemonic: secret.mnemonic,
      accessToken: process.env.PCA_IDENTITY_TOKEN,
      enrollmentVoucher: process.env.PCA_IDENTITY_VOUCHER,
      // A hard-mode service (Polkadot) refuses the key proof: go straight to the voucher.
      voucherOnly: configuredNetworkProfile(config.networkProfile)?.identityRegistrationAuth === "voucher",
      savedSession: secret.identityRegistrationSession,
      persistSession: (session) => {
        secret.identityRegistrationSession = session;
        saveSecret(name, secret);
      },
    });
  }
  if (process.env.PCA_IDENTITY_TOKEN?.trim()) {
    return acquireIdentitySession({ backendUrl: config.backendUrl, accessToken: process.env.PCA_IDENTITY_TOKEN });
  }
  return null;
}

// The tail of every registration: poll the directory until the identifier
// key is on the chain (or in the sandbox), then mark the bot registered.
// A claim the backend queued (`queue`, from registrationQueueFor) is
// followed through the queue as well, within the same deadline.
async function waitForConfirmation(name, config, wait, { queue = null } = {}) {
  const waitMs = Number(wait ?? 180) * 1000;
  step(`Waiting for the network to confirm (up to ${Math.round(waitMs / 1000)}s)…`);
  let attested = false;
  let standing = queue?.standing ? { queued: true, ...queue.standing } : queue ? { queued: true, position: null } : null;
  // Dots mark each check; a move in the queue gets its own line.
  let midLine = false;
  const endLine = () => { if (midLine) process.stdout.write("\n"); midLine = false; };
  const onQueue = (next) => {
    if (next.queued && next.position !== standing?.position) { endLine(); note(`Registration queue position: ${next.position}`); }
    if (!next.queued && standing?.queued) { endLine(); note("Out of the registration queue; waiting for the network to confirm…"); }
    standing = next;
  };
  try {
    attested = await withDirectory(config, (directory) => waitForAttestation(directory, config.account, {
      timeoutMs: waitMs,
      onTick: () => { process.stdout.write("."); midLine = true; },
      queue: queue?.identityToken ? { backendUrl: queue.backendUrl, identityToken: queue.identityToken } : null,
      onQueue,
    }));
    endLine();
  } catch (e) { endLine(); warn(`Couldn't reach the network: ${e instanceof Error ? e.message : String(e)}`); }
  if (attested) { config.registered = true; saveConfig(name, config); ok("Confirmed — your bot is live and people can message it!"); return "registered"; }
  if (standing?.queued) {
    warn(`Not confirmed yet: the registration was in the queue${standing.position != null ? ` at position ${standing.position}` : ""} when pca last checked. The queue keeps moving while pca isn't running.`);
    note(`Check on it later:  pca register ${name}`);
    return "pending";
  }
  warn(`Not confirmed yet — this can take a few minutes. Check or retry:  pca register ${name}`);
  return "pending";
}

// `pca register <bot> --again`: the bot's records say "registered", the chain
// does not (a testnet reset, or a migration that wiped the registrations
// and kept the genesis — the chain is read, never the genesis). The sandbox
// forgets on restart and takes the same registration again; on a real
// network the identity backend may still hold the username as ASSIGNED, so
// what a second claim does is the backend's decision — reported as it
// happened, never assumed. The claim carries the same bearer a first
// registration does (identitySessionFor).
async function runReregistration(name, config, { secret, digits, newNumber, wait }) {
  if (!config.username) {
    warn(`"${name}" was never registered, so there is nothing to register again. Register it:  pca register ${name}`);
    return "failed";
  }
  if (config.networkProfile === SANDBOX.id) {
    step("Registering your bot in the sandbox again…");
    try {
      const entry = await createSandboxDirectory(config.backendUrl).register({ account: config.account, username: config.username, identifierKey: config.identifierKey, bulletinAccount: config.bulletinAccount ?? null });
      config.username = entry.username;
      config.registered = false;
      saveConfig(name, config);
    } catch (e) {
      warn(`Registration didn't complete: ${e instanceof Error ? e.message : String(e)}`);
      note(`Is the sandbox up (pcs up)? Retry when ready:  pca register ${name} --again`);
      return "failed";
    }
    ok(`Registered as ${config.username}`);
    return waitForConfirmation(name, config, wait);
  }
  if (!secret?.mnemonic) { warn(`No mnemonic stored for "${name}" (imported bot?), so it can't be registered here.`); return "failed"; }
  step(`Checking the chain for ${config.username}…`);
  let result;
  let identitySession;
  try {
    identitySession = await identitySessionFor(name, config, secret);
    result = await withDirectory(config, (directory) => reregisterIdentity({
      mnemonic: secret.mnemonic,
      username: config.username,
      digits: digits ?? null,
      newNumber,
      backendUrl: config.backendUrl,
      directory,
      bandersnatchBin: BANDERSNATCH_BIN,
      identityToken: identitySession?.token ?? null,
    }));
  } catch (e) {
    warn(`Couldn't re-register: ${e instanceof Error ? e.message : String(e)}`);
    note(`Retry when ready:  pca register ${name} --again`);
    return "failed";
  }
  if (result.outcome === "on-chain") {
    config.registered = true;
    saveConfig(name, config);
    ok(`${config.username} is on the chain — nothing to register again.`);
    return "registered";
  }
  if (result.outcome === "refused") {
    warn(`The identity backend refused to register ${config.username} again: ${result.detail}`);
    note(result.missingDotns
      ? "The chain has this bot, but DotNS does not list it, and the backend did not take a claim to reserve its name."
      : "The chain has no record of this bot, and the backend did not take a new claim for it.");
    if (result.registrationOutcome === "PAYMENT_REQUIRED") note("Retrying won't change this answer. The network's identity service decides which accounts get a free username.");
    else note(`Retry later, or pick a number:  pca register ${name} --again --digits <NN>`);
    return "failed";
  }
  const previous = config.username;
  config.username = result.username;
  config.registered = false;
  saveConfig(name, config);
  if (secret.identityRegistrationSession != null) {
    delete secret.identityRegistrationSession;
    saveSecret(name, secret);
  }
  if (result.missingDotns) note("The chain had this bot, but DotNS did not list it, so the Polkadot app could not find it. The new claim asks the backend to reserve its name on DotNS.");
  if (result.refusedDigits) note(`The backend refused the old number (${result.refusedDigits}) and assigned a new one.`);
  if (result.renamed) warn(`The backend assigned ${result.username}; ${previous} is no longer this bot's name. Tell its contacts.`);
  else ok(`Claimed ${result.username} again.`);
  const queue = registrationQueueFor(config, result.registration, result.queue, identitySession?.token);
  return waitForConfirmation(name, config, wait, { queue });
}

async function cmdRegister(name, flags) {
  if (!name) fail("Usage: pca register <botname> [--again | --paid]");
  const cfg = readConfig(name);
  if (flags.paid === true) {
    if (flags.again === true) fail("Use either --again or --paid.");
    const secret = fs.existsSync(secretPath(name)) ? JSON.parse(fs.readFileSync(secretPath(name), "utf8")) : null;
    const reg = await runPaidRegistration(name, cfg, { secret, flags });
    if (reg === "failed") process.exitCode = 1;
    return;
  }
  if (flags.again === true) {
    if (flags.username != null) fail("--again keeps the bot's username; to claim a different number pass --digits <NN> or --new-number.");
    if (flags.digits != null && flags["new-number"] === true) fail("Use either --digits <NN> or --new-number.");
    const secret = fs.existsSync(secretPath(name)) ? JSON.parse(fs.readFileSync(secretPath(name), "utf8")) : null;
    const reg = await runReregistration(name, cfg, { secret, digits: flags.digits ? String(flags.digits) : null, newNumber: flags["new-number"] === true, wait: flags.wait });
    if (reg === "failed") process.exitCode = 1;
    else await provisionTestnetFileAllowance(name, cfg);
    return;
  }
  if (cfg.registered) {
    ok(`"${name}" is already registered as ${cfg.username}.`);
    await provisionTestnetFileAllowance(name, cfg);
    return;
  }
  if (!fs.existsSync(secretPath(name))) fail(`No secret found for "${name}".`);
  const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
  const wantUsername = String(flags.username ?? cfg.username ?? name);
  const wantDigits = flags.digits ? String(flags.digits) : (/\.(\d{2})$/.exec(wantUsername)?.[1] ?? null);
  const reg = await runRegistration(name, cfg, { secret, wantUsername, digits: wantDigits, wait: flags.wait });
  if (reg === "failed" || reg === "declined") process.exitCode = 1;
  else await provisionTestnetFileAllowance(name, cfg);
}

function cmdDelete(name, flags) {
  const cfg = readConfig(name);
  if (cfg.deploy?.host) {
    fail(`"${name}" is deployed on ${cfg.deploy.host} — stop it first:  pca stop ${name}\nThen delete again.`);
  }
  if (flags.yes !== true) {
    warn(`Deleting "${name}" destroys its secret key — the identity${cfg.username ? ` and the username ${cfg.username}` : ""} can never be recovered or re-registered by anyone.`);
    note(`Folder: ${botDir(name)}`);
    fail(`If you're sure:  pca delete ${name} --yes`);
  }
  fs.rmSync(botDir(name), { recursive: true, force: true });
  ok(`Deleted "${name}"${cfg.username ? ` (${cfg.username} is gone for good)` : ""}.`);
}

// Project registry for direct-engine bots: named directories the agent can
// work in (in chat: /project <alias>, or /project <alias>@<branch> for an
// isolated git worktree). Stored in the bot's config; pca run hands it to the
// bot as BOT_AI_PROJECTS. Paths are local to wherever the bot process runs, so
// deployed (Docker) bots can't see them — deploy warns instead.
function cmdProject(positional) {
  const [name, action, alias, dir] = positional;
  if (!name) fail("Usage: pca project <botname> [add <alias> <path> | rm <alias>]");
  const cfg = readConfig(name);
  const projects = cfg.projects ?? {};
  const aliasRe = /^[a-z0-9][a-z0-9_-]{0,63}$/;
  if (action === "add") {
    if (!alias || !dir) fail(`Usage: pca project ${name} add <alias> <path>`);
    const key = alias.toLowerCase();
    if (!aliasRe.test(key)) fail(`"${alias}" isn't a usable alias — lowercase letters/digits/dashes, e.g. "my-app".`);
    const abs = path.resolve(dir);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) fail(`${abs} is not a directory.`);
    if (!fs.existsSync(path.join(abs, ".git"))) note(`Heads up: ${abs} isn't a git repo — /project ${key} works, but @branch worktrees won't.`);
    projects[key] = abs;
    saveConfig(name, { ...cfg, projects });
    ok(`Project "${key}" -> ${abs}`);
    note(`In chat: /project ${key}   (or /project ${key}@some-branch for an isolated worktree)`);
    if (cfg.deploy?.host) warn(`"${name}" is deployed on ${cfg.deploy.host} — projects only work where the bot process can see the path (pca run).`);
    return;
  }
  if (action === "rm" || action === "remove") {
    if (!alias || !projects[alias.toLowerCase()]) fail(`No project "${alias}" on "${name}".`);
    delete projects[alias.toLowerCase()];
    saveConfig(name, { ...cfg, projects });
    ok(`Removed project "${alias.toLowerCase()}".`);
    return;
  }
  if (action) fail(`Unknown action "${action}" — use: pca project ${name} [add <alias> <path> | rm <alias>]`);
  const entries = Object.entries(projects);
  if (!entries.length) { note(`No projects on "${name}" yet. Add one:  pca project ${name} add <alias> <path>`); return; }
  for (const [a, p] of entries) console.log(`  ${a}  ->  ${p}`);
}

function modelCommandUsage(name = "<botname>") {
  return `Usage: pca model ${name} [show | set <model> | allow <model-a,model-b> | lock | open]`;
}

// Operator-owned model configuration for direct CLI engines. Chat users only
// ever receive the policy this command persists; they cannot broaden it.
function cmdModel(positional) {
  const [name, rawAction = "show", value, ...extra] = positional;
  if (!name) fail(modelCommandUsage());
  const cfg = readConfig(name);
  if (!DIRECT_BRAIN_CLIS.has(cfg.brain)) {
    fail(`Model controls apply only to direct claude, codex, opencode, or kimi bots. "${name}" uses the ${cfg.brain} brain.`);
  }
  const action = String(rawAction).toLowerCase();
  const policy = configuredModelPolicy(cfg);
  const save = (message) => {
    saveConfig(name, cfg);
    ok(message);
    if (cfg.deploy?.host) note(`Redeploy to apply it:  pca deploy ${name} --host ${cfg.deploy.host}`);
    else note(`Takes effect the next time it runs:  pca run ${name}`);
  };

  if (action === "show") {
    if (value || extra.length) fail(modelCommandUsage(name));
    console.log(`${c(name, "1")} model settings`);
    console.log(`  default:   ${cfg.model ?? "(CLI default)"}`);
    if (policy.open) console.log("  switching: open to allowlisted peers");
    else if (policy.allowedModels?.length) console.log(`  switching: approved models only (${policy.allowedModels.join(", ")})`);
    else console.log(`  switching: locked${policy.allowedModels == null ? " (default)" : ""}`);
    return;
  }

  if (action === "set") {
    if (!value || extra.length) fail(modelCommandUsage(name));
    cfg.model = modelName(value);
    save(`Default model for "${name}" set to ${cfg.model}.`);
    return;
  }

  if (action === "allow") {
    if (!value || extra.length) fail(modelCommandUsage(name));
    cfg.allowedModels = modelList(value);
    delete cfg.modelSwitching;
    save(`Model switching for "${name}" is limited to: ${cfg.allowedModels.join(", ")}.`);
    return;
  }

  if (action === "lock") {
    if (value || extra.length) fail(modelCommandUsage(name));
    cfg.allowedModels = [];
    delete cfg.modelSwitching;
    save(`Model switching for "${name}" is locked.`);
    return;
  }

  if (action === "open") {
    if (value || extra.length) fail(modelCommandUsage(name));
    if (isPublicBot(cfg)) {
      fail(`Cannot open model switching for public bot "${name}". Add an allowlist first, or use: pca model ${name} allow <model-a,model-b>`);
    }
    delete cfg.allowedModels;
    cfg.modelSwitching = "open";
    save(`Model switching for "${name}" is open to its allowlisted peers.`);
    return;
  }

  fail(`Unknown model action "${rawAction}". ${modelCommandUsage(name)}`);
}

// Short human form of an allowlist account hex for display.
function shortAllowEntry(hex) {
  try {
    const bytes = Uint8Array.from(hex.match(/../g).map((b) => parseInt(b, 16)));
    const addr = ss58Address(bytes, 42);
    return `${addr.slice(0, 5)}…${addr.slice(-4)}`;
  } catch { return `${hex.slice(0, 8)}…`; }
}

function cmdList() {
  const bots = listBots();
  if (bots.length === 0) { note("No bots yet. Create one: pca create <name>"); return; }
  const rows = [];
  const broken = [];
  for (const name of bots) {
    // One damaged config must not make every bot unlistable.
    let cfg;
    try { cfg = loadCurrentConfig(name); }
    catch { broken.push(name); continue; }
    const username = cfg.username
      ? (cfg.registered ? { text: cfg.username } : { text: `${cfg.username} (pending)`, color: "33" })
      : { text: "not registered", color: "33" };
    const network = { text: cfg.networkProfile ?? "custom" };
    const brain = cfg.model ? `${cfg.brain} · ${cfg.model}` : cfg.brain;
    const labels = cfg.allow.map((hex) => cfg.allowLabels[hex] ?? shortAllowEntry(hex));
    const access = labels.length === 0
      ? { text: "public", color: "33" }
      : { text: labels.length <= 2 ? labels.join(", ") : `${labels[0]} +${labels.length - 1} more` };
    const where = cfg.deploy?.host ? { text: `deployed → ${cfg.deploy.host}`, color: "36" } : { text: "local" };
    rows.push([{ text: name, color: "1" }, username, network, { text: brain }, access, where]);
  }
  const headers = ["NAME", "USERNAME", "NETWORK", "BRAIN", "WHO CAN MESSAGE IT", "WHERE"];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].text.length)));
  const pad = (s, w) => s + " ".repeat(Math.max(0, w - s.length));
  console.log(headers.map((h, i) => c(pad(h, widths[i]), "90")).join("  "));
  for (const row of rows) {
    console.log(row.map((cell, i) => {
      const padded = pad(cell.text, widths[i]);
      return cell.color ? c(padded, cell.color) : padded;
    }).join("  "));
  }
  for (const name of broken) warn(`"${name}" has a damaged config.json — skipped (${configPath(name)})`);
  console.log();
  note(`Details + message link: pca info <name>`);
  note(`Stored in ${BOTS_DIR} — back that folder up; it holds each bot's keys.`);
}

// One chain read for `pca info` and `pca status`: is the bot's registration
// on the chain now? The local `registered` flag is what the network said
// once; a testnet migration can wipe the registration without a genesis
// change (Products Devnet, 2026-09-08), so a bot on a named profile is
// checked every time. A bot on a custom endpoint is checked only while its
// claim is unconfirmed (its endpoint may hold no People chain at all); a
// T3ams bot's username lives in DotNS, not here.
//   { state: "live" | "gone" | "unreachable" | "unregistered" | "pending", username }
async function chainRegistration(name, cfg) {
  if (!cfg.username) return { state: "unregistered" };
  const named = configuredNetworkProfile(cfg.networkProfile) != null;
  if (configuredTransport(cfg) === "t3ams" || (!named && cfg.registered)) return { state: cfg.registered ? "live" : "pending", username: cfg.username };
  let found;
  try {
    found = await withDirectory(cfg, (directory) => registrationOnChain(directory, { account: cfg.account, username: cfg.username }));
  } catch { return { state: "unreachable", username: cfg.username }; }
  if (!found.onChain) return { state: cfg.registered ? "gone" : "pending", username: cfg.username };
  if (found.findable === false) {
    // A paid registration never gets a dotNS name: reachable by link only.
    if (cfg.registration?.method !== "fee") return { state: "hidden", username: cfg.username };
    if (!cfg.registered) { cfg.registered = true; saveConfig(name, cfg); }
    return { state: "linkOnly", username: found.username ?? cfg.username };
  }
  if (!cfg.registered) { cfg.registered = true; saveConfig(name, cfg); }
  return { state: "live", username: found.username ?? cfg.username, renamed: found.renamed };
}

const chainStatusLine = (name, chain) => (
  chain.state === "live" ? c("live — people can message it", "32")
  : chain.state === "gone" ? c(`gone from the chain — the network forgot this registration (a migration or reset). Re-register:  pca register ${name} --again`, "31")
  : chain.state === "linkOnly" ? c(`live by link only — a paid registration has no DotNS name, so the app's search won't list it. Share its link:  pca info ${name}`, "32")
  : chain.state === "hidden" ? c(`on the People chain, but the Polkadot app can't find it: DotNS has no name for it. Fix:  pca register ${name} --again`, "31")
  : chain.state === "unreachable" ? c("can't reach the network right now (try again)", "31")
  : chain.state === "unregistered" ? c(`not registered — run: pca register ${name}`, "33")
  : c(`username claimed, confirmation pending — check again or run: pca register ${name}`, "33"));

async function cmdInfo(name) {
  const cfg = readConfig(name);
  const transport = configuredTransport(cfg);
  const chain = await chainRegistration(name, cfg);
  const messageable = chain.state === "live";
  if (chain.renamed) warn(`The chain lists this account as ${chain.username}; your records say ${cfg.username}.`);
  const status = chainStatusLine(name, chain);
  console.log(`${c(name, "1")}${cfg.username ? ` (${cfg.username})` : ""}`);
  console.log(`  brain:    ${cfg.brain}`);
  console.log(`  transport: ${transport}`);
  if (transport === "t3ams") {
    console.log(`  namespace: ${cfg.t3amsNamespace == null ? c("(unscoped)", "33") : normalizeT3amsNamespace(cfg.t3amsNamespace)}`);
  }
  console.log(`  network:  ${cfg.endpoint}`);
  console.log(`  address:  ${cfg.address}`);
  const allowShown = cfg.allow.map((hex) => cfg.allowLabels[hex] ?? shortAllowEntry(hex));
  console.log(`  access:   ${allowShown.length ? `only ${allowShown.join(", ")} can message it` : c("open to anyone", "33")}`);
  console.log(`  status:   ${status}`);
  const delivery = configuredFileDelivery(cfg);
  if (delivery) {
    try {
      const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
      const allowance = fileAllowanceAccount(seedFromHex(secret.seedHex));
      console.log(`  files:    ${delivery.bulletinNetwork} HOP delivery enabled`);
      console.log(`  allowance: ${allowance.address}`);
      note(`Check it: pca storage ${name} status; grant only when needed: pca storage ${name} grant`);
    } catch (error) {
      warn(`Testnet file delivery is configured, but its allowance account could not be derived: ${String(error?.message ?? error)}`);
    }
  }
  if (cfg.deploy?.host) console.log(`  deployed: ${cfg.deploy.host} (container ${cfg.deploy.container}) — pca status ${name}`);
  console.log();
  if (transport === "t3ams") {
    console.log("  Reach this bot in T3ams:");
    printT3amsReachLine({ ...cfg, registered: messageable });
  } else {
    console.log("  Message this bot in the Polkadot app:");
    printReachLine(cfg.account, cfg.registration?.method === "fee" ? null : cfg.username);
  }
}

function storageCommandUsage(name = "<botname>") {
  return `Usage: pca storage ${name} [status | grant | recover] [--yes]`;
}

// The storage command is intentionally a local operator command. Bot-core's
// runtime never imports the named-testnet faucet helper.
async function cmdStorage(positional, flags = {}) {
  const [name, rawAction = "status", ...extra] = positional;
  if (!name) fail(storageCommandUsage());
  if (extra.length) fail(storageCommandUsage(name));
  const cfg = readConfig(name);
  const delivery = configuredFileDelivery(cfg);
  if (!delivery) {
    fail(`"${name}" has no managed private testnet file-delivery profile. Automatic allowance provisioning is unavailable.`);
  }
  const account = fileAllowanceAccountForBot(name);
  const action = String(rawAction).toLowerCase();
  if (action === "status") {
    step(`Checking ${delivery.bulletinNetwork} file allowance…`);
    const status = await getTestnetFileAllowanceStatus({
      address: account.address,
      networkProfile: delivery.networkProfile,
    });
    printFileAllowanceStatus(account, status);
    const recoveryPending = readAllowanceProvisioningLock(delivery.networkProfile, account.address) != null;
    if (recoveryPending) {
      warn("A previous local faucet submission remains guarded until it is explicitly recovered.");
      note(`After verifying this status:  pca storage ${name} recover`);
    }
    if (!hasSufficientTestnetFileAllowance(status)) {
      note(recoveryPending
        ? `Grant or top it up only after recovery, if needed:  pca storage ${name} grant`
        : `Grant or top it up locally:  pca storage ${name} grant`);
    }
    return;
  }
  if (action === "grant") {
    const result = await provisionTestnetFileAllowance(name, cfg, { optional: false, account });
    printFileAllowanceStatus(account, result);
    return;
  }
  if (action === "recover") {
    step(`Checking ${delivery.bulletinNetwork} file allowance before recovery…`);
    const status = await getTestnetFileAllowanceStatus({
      address: account.address,
      networkProfile: delivery.networkProfile,
    });
    printFileAllowanceStatus(account, status);
    if (!readAllowanceProvisioningLock(delivery.networkProfile, account.address)) {
      note("No unresolved local faucet submission is recorded.");
      return;
    }
    if (hasSufficientTestnetFileAllowance(status)) {
      clearAllowanceProvisioningLock(delivery.networkProfile, account.address);
      ok("Verified allowance is sufficient; cleared the local recovery guard.");
      return;
    }
    if (flags.yes !== true) {
      warn("The allowance is still not sufficient, so the original faucet submission cannot be resolved automatically.");
      note(`After verifying that no old transaction will finalize, clear the guard:  pca storage ${name} recover --yes`);
      process.exitCode = 1;
      return;
    }
    clearAllowanceProvisioningLock(delivery.networkProfile, account.address);
    warn("Cleared the local recovery guard without submitting a faucet transaction.");
    note(`After verifying the prior transaction is no longer pending, grant only if needed:  pca storage ${name} grant`);
    return;
  }
  fail(storageCommandUsage(name));
}

function requestedDirectToolPolicy(brain, flags, command) {
  const toolPolicyFlagUsed = flags["allowed-tools"] != null || flags["tool-scope"] != null;
  if (!DIRECT_BRAIN_CLIS.has(brain)) {
    if (toolPolicyFlagUsed) {
      fail(`--allowed-tools and --tool-scope require a built-in direct engine (claude, codex, opencode, or kimi); ${brain} has no direct-agent tools.`);
    }
    return DEFAULT_TOOL_POLICY;
  }
  try {
    return assertEngineToolPolicy(brain, createToolPolicy({
      capabilities: flags["allowed-tools"] == null
        ? []
        : parseToolCapabilities(flagValue(flags["allowed-tools"], "allowed-tools")),
      scope: flags["tool-scope"] == null ? "workspace" : flagValue(flags["tool-scope"], "tool-scope"),
    }));
  } catch (error) {
    fail(error instanceof ToolPolicyError ? error.message : `Invalid tool policy for ${command}: ${String(error?.message ?? error)}`);
  }
}

function cmdRun(name, flags = {}) {
  const cfg = readConfig(name);
  if (!fs.existsSync(secretPath(name))) fail(`"${name}" has no secret.json — its identity is missing. Recreate it: pca create ${name}`);
  const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
  const bridgeToken = configuredBridgeToken(cfg);
  const bridgePort = bridgePortFor(cfg);
  const transport = configuredTransport(cfg);
  const runToolPolicy = requestedDirectToolPolicy(cfg.brain, flags, "run");
  const transportEnv = t3amsEnvironment(cfg, transport);
  // Keep agent work in its dedicated per-bot workspace rather than beside the
  // state files. Local runs still share the invoking user's process boundary,
  // so run them only on trusted machines.
  const workspace = botWorkspace(name);
  fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  ensurePersonaFile(name, cfg.brain);
  ensureBotInfoFile(name, cfg.brain);
  if (!cfg.registered) note("Warning: this bot isn't registered on the network yet, so people can't message it.");
  warnMissingBrainCli(cfg.brain);
  if (cfg.deploy?.host) warn(`Heads up: "${name}" is also deployed on ${cfg.deploy.host}. Running it here too = two processes on one identity (they will double-reply). Stop one first.`);
  step(`Starting "${name}" (${cfg.brain})…`);
  if (DIRECT_BRAIN_CLIS.has(cfg.brain)) {
    const summary = toolPolicySummary(runToolPolicy);
    note(`Tool policy: ${summary.capabilities}; scope=${summary.scope}.`);
    if (runToolPolicy.capabilities.includes("bash") || runToolPolicy.scope === "container") {
      warn("Local agent tools follow this machine's process boundary; use pca deploy for per-bot container isolation.");
    }
  }
  note(`Check health from another terminal:  pca status ${name}   (Ctrl-C here stops the bot)`);
  const env = {
    ...process.env,
    BOT_SEED_HEX: secret.seedHex,
    BOT_ENDPOINT: cfg.endpoint,
    ...networkEnvironment(cfg),
    BOT_BRIDGE_PORT: String(bridgePort),
    BOT_BRIDGE_TOKEN: bridgeToken,
    BOT_ALLOWED_PEERS: cfg.allow.join(","),
    BOT_BRAIN: cfg.brain,
    BOT_TRANSPORT: transport,
    ...transportEnv,
    BOT_USERNAME: cfg.username ?? "",
    BOT_STATE_DIR: botDir(name),   // persist sessions so a restart keeps open threads
    BOT_AI_WORKSPACE: workspace,
  };
  // Tool authority is always selected by this invocation. Never inherit a
  // broader policy from the operator's shell for a local bot run.
  delete env.BOT_AI_TOOL_CAPABILITIES;
  delete env.BOT_AI_TOOL_SCOPE;
  if (DIRECT_BRAIN_CLIS.has(cfg.brain)) Object.assign(env, toolPolicyEnvironment(runToolPolicy));
  // A local operator may deliberately override a test HOP endpoint in their
  // shell. Deploys always use the persisted profile, but don't erase that
  // local test override here.
  for (const [key, value] of Object.entries(fileDeliveryEnvironment(cfg))) {
    if (!env[key]) env[key] = value;
  }
  // Model: --model overrides the one saved by create (both land in BOT_AI_MODEL,
  // which each direct brain passes to its CLI's own model flag).
  const model = flags.model != null ? flagValue(flags.model, "model") : cfg.model;
  if (model) env.BOT_AI_MODEL = model;
  if (DIRECT_BRAIN_CLIS.has(cfg.brain)) applyModelPolicyEnvironment(env, cfg);
  if (cfg.projects && Object.keys(cfg.projects).length) {
    env.BOT_AI_PROJECTS = JSON.stringify(cfg.projects);
    note(`Projects: ${Object.keys(cfg.projects).join(", ")} (switch in chat with /project <name>)`);
  }
  if (flags["greet-owner"] === true) {
    env.BOT_GREET = "1";
    note("Greet mode: the bot will message its owner(s) first — watch your phone.");
  }
  if (flags.greetToHex) {
    env.BOT_GREET_TO = flags.greetToHex;
    note(`Greeting ${flags.greet} on start (once ever per person) — watch that phone.`);
  }
  // Everything the bot prints also lands in <botdir>/bot.log, so a problem
  // seen on the phone can be traced after the terminal scrolled away or
  // closed. Terminal output is unchanged; `pca logs <name>` reads the file.
  const botLog = openBotLog(name);
  note(`Log file: ${botLog.file}   (pca logs ${name} [-f] reads it)`);
  const child = spawn(process.execPath, [path.join(HERE, entrypointForTransport(transport))], { env, stdio: ["inherit", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => { process.stdout.write(chunk); botLog.stream.write(chunk); });
  child.stderr.on("data", (chunk) => { process.stderr.write(chunk); botLog.stream.write(chunk); });
  child.on("exit", (code) => botLog.stream.end(() => process.exit(code ?? 0)));
  // A signal to pca (Ctrl-C, or a supervisor's or `kill`'s SIGTERM) goes to
  // the bot too, and pca exits only when the bot has: exiting first left the
  // bot running with its pidfile, and the next run refused to start.
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(sig, () => { if (child.exitCode == null && child.signalCode == null) child.kill(sig); });
  }
}

// Local bot log: append-only, private, rotated once so it can't grow without
// bound (the previous generation is kept as bot.log.1).
const BOT_LOG_ROTATE_BYTES = 20 * 1024 * 1024;
const botLogPath = (name) => path.join(botDir(name), "bot.log");
function openBotLog(name) {
  const file = botLogPath(name);
  try { if (fs.statSync(file).size > BOT_LOG_ROTATE_BYTES) fs.renameSync(file, `${file}.1`); }
  catch (error) { if (error?.code !== "ENOENT") throw error; }
  const stream = fs.createWriteStream(file, { flags: "a", mode: 0o600 });
  stream.on("error", (error) => warn(`Could not write ${file}: ${error?.message ?? error}`));
  return { file, stream };
}

// `pca logs` for a bot that runs (or ran) locally: tail the file pca run keeps.
function localLogs(name, { follow, tail }) {
  const file = botLogPath(name);
  if (!fs.existsSync(file)) fail(`No local log for "${name}" yet — it appears after the first  pca run ${name}.\nFor a deployed bot, pass --host <ssh>.`);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  process.stdout.write(lines.slice(-tail).map((l) => `${l}\n`).join(""));
  if (!follow) return;
  step("Following (Ctrl-C to stop)…");
  let offset = fs.statSync(file).size;
  const poll = () => {
    let size;
    try { size = fs.statSync(file).size; } catch { return; }
    if (size < offset) offset = 0; // rotated: start over on the new file
    if (size > offset) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
        process.stdout.write(buf);
      } finally { fs.closeSync(fd); }
      offset = size;
    }
  };
  setInterval(poll, 500);
}

// Run a local command (ssh/rsync/scp), streaming progress; optionally capture stdout.
function runLocal(cmd, args, { capture = false } = {}) {
  return spawnSync(cmd, args, { encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit" });
}

// Direct engines deploy as a single self-contained container. The transport
// runs as root solely to hold the signing seed and state; its spawned agent is
// dropped to the image's `node` user and can only write its workspace/home.
// Keep each global CLI exact, rather than resolving the moving npm `latest`
// tag during every deploy.
const DEPLOY_ENGINES = {
  echo:     { pkg: null },
  claude:   { pkg: "@anthropic-ai/claude-code@2.1.220" },
  codex:    { pkg: "@openai/codex@0.144.1" },
  opencode: { pkg: "opencode-ai@1.17.18" },
  kimi:     { pkg: "@moonshot-ai/kimi-code@0.31.1" },
};
const KEY_FLAGS = { ANTHROPIC_API_KEY: "anthropic-key", OPENAI_API_KEY: "openai-key", OPENROUTER_API_KEY: "openrouter-key", GEMINI_API_KEY: "gemini-key", GROQ_API_KEY: "groq-key", KIMI_API_KEY: "kimi-key" };

// A T3ams process can emit BOT_LISTENING before its websocket is connected or
// before it has rebuilt its retained inbox/workspace subscriptions. Keep the
// readiness check inside the container: it authenticates to the loopback-only
// bridge with the container's token, without exposing either the port or token
// on the VPS. The endpoint's `healthy` signal combines chain connectivity, an
// installed retained route set, and the transport's ingress-refresh heartbeat.
const t3amsBotHealthcheck = (transport) =>
  transport === "t3ams"
    ? `    healthcheck:\n      test: ["CMD", "node", "-e", "const port=process.env.BOT_BRIDGE_PORT||'8799';fetch('http://127.0.0.1:'+port+'/health',{headers:{authorization:'Bearer '+(process.env.BOT_BRIDGE_TOKEN||'')},signal:AbortSignal.timeout(4000)}).then(async(r)=>{let h;try{h=await r.json()}catch{process.exit(1);return}process.exit(r.ok&&h?.healthy===true&&h.transport==='t3ams'?0:1)}).catch(()=>process.exit(1))"]\n      interval: 5s\n      timeout: 5s\n      retries: 3\n      start_period: 20s\n`
    : "";

// This waits on the healthcheck above rather than on a log line. Keep the
// final logs in the command output so a failed deploy remains diagnosable.
const t3amsHealthWaitCommand = (container, tail = 30) =>
  `status=unknown; for i in $(seq 1 45); do status="$(docker inspect --format '{{.State.Health.Status}}' ${container} 2>/dev/null || true)"; [ "$status" = healthy ] && break; sleep 2; done; echo "T3AMS_BOT_HEALTH=$status"; docker logs --tail ${tail} ${container} 2>&1; [ "$status" = healthy ]`;

async function cmdDeploy(name, flags) {
  if (!name) fail("Usage: pca deploy <name> --host <ssh-target> [--harness openclaw|hermes] [--model <m>] [--allowed-tools <read,write,bash,web,subagents>] [--tool-scope workspace|container] [--media-analyzer] [--dry-run]");
  const host = flags.host ? sshTarget(flags.host) : null;
  if (!host) fail(`--host <ssh-target> is required, e.g.  pca deploy ${name} --host root@1.2.3.4`);
  const cfg = readConfig(name);
  if (!fs.existsSync(secretPath(name))) fail(`No secret found for "${name}".`);
  const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
  const transport = configuredTransport(cfg);
  const mediaAnalyzerEnabled = flags["media-analyzer"] === true;
  const toolPolicyFlagUsed = flags["allowed-tools"] != null || flags["tool-scope"] != null;
  const suppliedKeyFlag = Object.values(KEY_FLAGS).find((key) => flags[key] != null);
  if (suppliedKeyFlag) {
    fail(`--${suppliedKeyFlag} is no longer accepted: API keys are not injected into autonomous agents. Authenticate the selected CLI or framework through its own persistent credential store instead.`);
  }
  if (cfg.brain === "bridge") {
    if (mediaAnalyzerEnabled) {
      fail("--media-analyzer requires a T3ams direct-engine deployment (claude, codex, opencode, or kimi); bridge bots own their attachment runtime.");
    }
    if (toolPolicyFlagUsed) {
      fail("--allowed-tools and --tool-scope require a built-in direct engine (claude, codex, opencode, or kimi); bridge bots own their agent runtime.");
    }
    const harness = flags.harness ? String(flags.harness).toLowerCase() : null;
    if (harness !== "openclaw" && harness !== "hermes") {
      fail(`"${name}" is a bridge-mode bot — pick which agent framework drives it:\n  pca deploy ${name} --host ${host} --harness openclaw   (fully headless if the server has Claude creds)\n  pca deploy ${name} --host ${host} --harness hermes     (one interactive codex login after deploy)`);
    }
    return deployHarnessStack(name, cfg, secret, flags, host, harness);
  }
  const spec = DEPLOY_ENGINES[cfg.brain];
  if (!spec) fail(`deploy supports echo/claude/codex/opencode/kimi and --harness openclaw|hermes for bridge bots.\nFor "${cfg.brain}", set it up manually — see docs/guide/harnesses.md.`);
  const personaFile = ensurePersonaFile(name, cfg.brain);
  if (mediaAnalyzerEnabled && (transport !== "t3ams" || !spec.pkg)) {
    fail("--media-analyzer requires a T3ams direct-engine deployment (claude, codex, opencode, or kimi); it has no effect for echo or bridge bots.");
  }
  if (!fs.existsSync(path.join(HERE, "node_modules")) || !fs.existsSync(path.join(HERE, ".papi"))) {
    fail(`bot-core dependencies missing. Run:  (cd ${HERE} && npm ci)  then retry.`);
  }
  if (spec.pkg && Object.keys(KEY_FLAGS).some((key) => process.env[key])) {
    warn("Provider API keys from this shell are intentionally not copied into the container. Use the deployed CLI's OAuth login instead.");
  }
  if (!cfg.registered) warn(`"${name}" isn't confirmed on the network yet — people can't message it until it is (pca info ${name}).`);

  const cn = containerName(`pca-${name.replace(/\./g, "-")}`);
  const base = remoteDir(flags["remote-dir"] ?? `pca-bots/${name}`);
  const sshOpts = ["-o", "ConnectTimeout=10", "-o", "BatchMode=yes"];
  const deployToolPolicy = requestedDirectToolPolicy(cfg.brain, flags, "deploy");

  // Verify the SDK before generating any deployment credentials or touching
  // the VPS. A dry run remains inspectable, but reports an import failure that
  // would block the real deployment.
  if (flags["dry-run"] === true) await warnForT3amsSdkDeployPreflight(transport);
  else await requireT3amsSdkForDeploy(transport);

  // Generate env + compose + Dockerfile locally, then (unless dry-run) ship & launch.
  const bridgeToken = configuredBridgeToken(cfg);
  const mediaAnalyzerToken = mediaAnalyzerEnabled ? ensureMediaAnalyzerToken(name, cfg) : null;
  const bridgePort = bridgePortFor(cfg);
  const entrypoint = entrypointForTransport(transport);
  const transportEnv = t3amsEnvironment(cfg, transport);
  const envLines = [
    envLine("BOT_SEED_HEX", secret.seedHex),
    envLine("BOT_ENDPOINT", cfg.endpoint),
    ...Object.entries(networkEnvironment(cfg)).map(([key, value]) => envLine(key, value)),
    envLine("BOT_BRAIN", cfg.brain),
    envLine("BOT_TRANSPORT", transport),
    ...Object.entries(transportEnv).map(([key, value]) => envLine(key, value)),
    envLine("BOT_ALLOWED_PEERS", cfg.allow.join(",")),
    envLine("BOT_USERNAME", cfg.username ?? ""),
    envLine("BOT_STATE_DIR", "/state"),
    envLine("BOT_AI_WORKSPACE", "/workspace"),
    envLine("BOT_BRIDGE_PORT", bridgePort),
    envLine("BOT_BRIDGE_TOKEN", bridgeToken),
  ];
  if (mediaAnalyzerEnabled) {
    envLines.push(
      envLine("BOT_T3AMS_MEDIA_ANALYZER_URL", "http://media-analyzer:8798/v1/analyze"),
      envLine("BOT_T3AMS_MEDIA_ANALYZER_TOKEN", mediaAnalyzerToken),
      envLine("BOT_T3AMS_MEDIA_ANALYZER_HTTP_HOSTS", "media-analyzer"),
    );
  }
  for (const [key, value] of Object.entries(fileDeliveryEnvironment(cfg))) {
    envLines.push(envLine(key, value));
  }
  const deployModel = flags.model != null ? flagValue(flags.model, "model") : cfg.model;
  if (deployModel) envLines.push(envLine("BOT_AI_MODEL", deployModel));
  if (DIRECT_BRAIN_CLIS.has(cfg.brain)) {
    for (const [key, value] of Object.entries(modelPolicyEnvironment(cfg))) {
      envLines.push(envLine(key, value));
    }
  }
  if (spec.pkg) {
    for (const [key, value] of Object.entries(toolPolicyEnvironment(deployToolPolicy))) {
      envLines.push(envLine(key, value));
    }
  }
  if (flags["greet-owner"] === true) envLines.push("BOT_GREET=1");
  if (flags.greetToHex) envLines.push(envLine("BOT_GREET_TO", flags.greetToHex));
  if (spec.pkg) {
    envLines.push(
      "BOT_AI_AGENT_UID=1000",
      "BOT_AI_AGENT_GID=1000",
    );
  }

  // echo needs no CLI; direct engines get a fixed CLI image. Keep the bot as
  // root so it can read `/state`, then let agent-runtime setuid to node.
  const dockerfile = spec.pkg
    ? `FROM ${NODE_IMAGE}\nRUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep && rm -rf /var/lib/apt/lists/*\nRUN npm install --global --no-audit --no-fund ${spec.pkg} && npm cache clean --force\nRUN mkdir -p /home/node /workspace /state && chown -R 1000:1000 /home/node /workspace && chmod 700 /home/node /workspace /state\nENV HOME=/home/node\nWORKDIR /app\nCMD ["node", "${entrypoint}"]\n`
    : null;
  const mediaDependsOn = mediaAnalyzerEnabled
    ? "    depends_on:\n      media-analyzer:\n        condition: service_healthy\n"
    : "";
  const botHealthcheck = t3amsBotHealthcheck(transport);
  const engineSecurityOptions = "      - no-new-privileges:true\n";
  const engineService = spec.pkg
    ? `  bot:\n    build: ./image\n    user: "0:0"\n    init: true\n    read_only: true\n    pids_limit: 256\n    mem_limit: 2g\n    cpus: "2.0"\n    security_opt:\n${engineSecurityOptions}    tmpfs:\n      - /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777\n    container_name: ${cn}\n    restart: unless-stopped\n${mediaDependsOn}${LOG_OPTS}    working_dir: /app\n    env_file:\n      - ./bot.env\n    volumes:\n      - ./app:/app:ro\n      - ./state:/state\n      - ./workspace:/workspace\n      - ./home:/home/node\n${botHealthcheck}    command: ["node", "${entrypoint}"]\n`
    : `  bot:\n    image: ${NODE_IMAGE}\n    user: "1000:1000"\n    init: true\n    read_only: true\n    pids_limit: 128\n    mem_limit: 512m\n    cpus: "1.0"\n    security_opt:\n      - no-new-privileges:true\n    tmpfs:\n      - /tmp:rw,noexec,nosuid,nodev,size=128m,mode=1777\n    container_name: ${cn}\n    restart: unless-stopped\n${mediaDependsOn}${LOG_OPTS}    working_dir: /app\n    env_file:\n      - ./bot.env\n    volumes:\n      - ./app:/app:ro\n      - ./state:/state\n${botHealthcheck}    command: ["node", "${entrypoint}"]\n`;
  const mediaContainer = mediaAnalyzerEnabled ? containerName(`${cn}-media`) : null;
  // This service has no bot state, workspace, OAuth home, host port, or Docker
  // socket. Its `media.env` is intentionally provisioned by the operator on
  // the VPS and never read or overwritten by pca deploy.
  const mediaService = mediaAnalyzerEnabled
    ? `  media-analyzer:\n    image: ${NODE_IMAGE}\n    user: "1000:1000"\n    init: true\n    read_only: true\n    pids_limit: 64\n    mem_limit: 512m\n    cpus: "1.0"\n    cap_drop:\n      - ALL\n    security_opt:\n      - no-new-privileges:true\n    tmpfs:\n      - /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777\n    container_name: ${mediaContainer}\n    restart: unless-stopped\n${LOG_OPTS}    working_dir: /app\n    env_file:\n      - ./media.env\n      - ./media-token.env\n    volumes:\n      - ./app:/app:ro\n    healthcheck:\n      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8798/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]\n      interval: 30s\n      timeout: 5s\n      retries: 3\n      start_period: 10s\n    command: ["node", "media-analyzer.mjs"]\n`
    : "";
  const compose = `services:\n${engineService}${mediaService}`;
  if (spec.pkg) {
    const summary = toolPolicySummary(deployToolPolicy);
    const enforcement = toolPolicyEnforcement(cfg.brain, deployToolPolicy);
    note(`Tool policy: ${summary.capabilities}; scope=${summary.scope}.`);
    note(`Enforcement: ${enforcement.detail}.`);
    if (enforcement.kind === "process-boundary" && deployToolPolicy.capabilities.includes("bash")) {
      warn("Bash runs inside this bot's container; workspace scope still applies to native file tools.");
    }
  }

  if (flags["dry-run"] === true) {
    console.log(`\n--- ${base}/docker-compose.yml ---\n${compose}`);
    if (dockerfile) console.log(`--- ${base}/image/Dockerfile ---\n${dockerfile}`);
    console.log(`--- ${base}/bot.env (secrets hidden) ---\n${redactEnv(envLines.join("\n"))}`);
    if (mediaAnalyzerEnabled) {
      console.log(`--- ${base}/media-token.env (secrets hidden) ---\n${redactEnv(envLine("MEDIA_ANALYZER_TOKEN", mediaAnalyzerToken))}`);
      note("Before a real deploy, create a mode-0600 media.env on the VPS with ANTHROPIC_API_KEY and MEDIA_ANALYZER_MODEL. pca never reads or overwrites that file.");
    }
    note(`\nDry run — nothing deployed.`);
    return;
  }

  step(`Checking ${host}…`);
  const pf = runLocal("ssh", [...sshOpts, host, "docker version --format '{{.Server.Version}}' && docker compose version --short"], { capture: true });
  if (pf.status !== 0) fail(`Can't reach ${host} or Docker isn't available there.\n${(pf.stderr || "").trim()}`);
  ok(`Connected — Docker ${(pf.stdout || "").trim().replace(/\n/g, " / ")}`);

  // The transport owns /state and runs as root. Only the spawned agent gets
  // the node-owned workspace and OAuth home; it cannot read the signing seed.
  const remoteBase = shellQuote(base);
  if (mediaAnalyzerEnabled) {
    // Create the parent before credential preflight. The credentials themselves
    // remain operator-provisioned on the VPS and are never read by this CLI.
    const mediaBase = runLocal("ssh", [...sshOpts, host, `mkdir -p ${remoteBase} && chmod 700 ${remoteBase}`], { capture: true });
    if (mediaBase.status !== 0) {
      fail(`Could not securely prepare ${base} on ${host} for --media-analyzer.`);
    }
    // Do not inspect the credentials file: its API key must never transit the
    // local CLI or stdout. We only prove the operator provisioned a regular,
    // nonempty file before generating a compose service that depends on it.
    const mediaEnv = runLocal("ssh", [...sshOpts, host,
      `test -f ${remoteBase}/media.env && test ! -L ${remoteBase}/media.env && test -s ${remoteBase}/media.env && test "$(stat -c %a ${remoteBase}/media.env)" = 600`], { capture: true });
    if (mediaEnv.status !== 0) {
      fail(`--media-analyzer requires a regular, nonempty mode-0600 ${base}/media.env on ${host}. Create it there with ANTHROPIC_API_KEY and MEDIA_ANALYZER_MODEL; pca never reads or overwrites this file.`);
    }
  }
  await provisionTestnetFileAllowance(name, cfg);
  const prepareVolumes = spec.pkg
    ? `mkdir -p ${remoteBase}/app ${remoteBase}/state ${remoteBase}/workspace ${remoteBase}/home ${remoteBase}/image && chown -R root:root ${remoteBase}/state && chmod 700 ${remoteBase}/state && chown -R 1000:1000 ${remoteBase}/workspace ${remoteBase}/home && chmod 700 ${remoteBase}/workspace ${remoteBase}/home`
    : `mkdir -p ${remoteBase}/app ${remoteBase}/state ${remoteBase}/image && chown -R 1000:1000 ${remoteBase}/state && chmod 700 ${remoteBase}/state`;
  const prep = runLocal("ssh", [...sshOpts, host, prepareVolumes]);
  if (prep.status !== 0) fail("Could not prepare the remote bot directories.");
  if (personaFile) {
    // PERSONA.md is operator-owned. Seed a missing remote template, but never
    // replace edits already made in the persistent deployment workspace.
    const stagedPersona = `${base}/workspace/.PERSONA.md.pca-template`;
    const remotePersona = `${base}/workspace/PERSONA.md`;
    const copyPersona = runLocal("scp", [...sshOpts, personaFile, `${host}:${stagedPersona}`]);
    if (copyPersona.status !== 0) fail("Could not copy the bot persona template.");
    const installPersona = runLocal("ssh", [...sshOpts, host,
      `if [ ! -e ${shellQuote(remotePersona)} ]; then mv ${shellQuote(stagedPersona)} ${shellQuote(remotePersona)}; else rm -f ${shellQuote(stagedPersona)}; fi; chown 1000:1000 ${shellQuote(remotePersona)}; chmod 600 ${shellQuote(remotePersona)}`]);
    if (installPersona.status !== 0) fail("Could not install the bot persona template.");
  }
  step("Uploading bot-core (code + dependencies)…");
  const rs = runLocal("rsync", ["-az", "--delete",
    "--exclude", "bots/", "--exclude", "*.log", "--exclude", "*.bak*", "--exclude", ".git",
    "-e", `ssh ${sshOpts.join(" ")}`, `${HERE}/`, `${host}:${base}/app/`]);
  if (rs.status !== 0) fail("Upload (rsync) failed.");
  ok("Uploaded");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-deploy-"));
  fs.writeFileSync(path.join(tmp, "bot.env"), `${envLines.join("\n")}\n`, { mode: 0o600 });
  if (mediaAnalyzerEnabled) {
    fs.writeFileSync(path.join(tmp, "media-token.env"), `${envLine("MEDIA_ANALYZER_TOKEN", mediaAnalyzerToken)}\n`, { mode: 0o600 });
  }
  fs.writeFileSync(path.join(tmp, "docker-compose.yml"), compose);
  if (dockerfile) fs.writeFileSync(path.join(tmp, "Dockerfile"), dockerfile);
  const scpFiles = [path.join(tmp, "bot.env"), path.join(tmp, "docker-compose.yml")];
  if (mediaAnalyzerEnabled) scpFiles.push(path.join(tmp, "media-token.env"));
  const cp = runLocal("scp", [...sshOpts, ...scpFiles, `${host}:${base}/`]);
  const dockerCp = dockerfile
    ? runLocal("scp", [...sshOpts, path.join(tmp, "Dockerfile"), `${host}:${base}/image/`])
    : null;
  fs.rmSync(tmp, { recursive: true, force: true });
  if (cp.status !== 0 || dockerCp?.status !== 0) fail("Copying config (scp) failed.");
  // scp applies the remote umask, so fail closed unless every generated secret
  // is mode 0600 before Compose is allowed to start a container with it.
  const remoteSecretFiles = [`${remoteBase}/bot.env`];
  if (mediaAnalyzerEnabled) remoteSecretFiles.push(`${remoteBase}/media-token.env`);
  const secureSecrets = runLocal("ssh", [...sshOpts, host,
    `chmod 600 ${remoteSecretFiles.join(" ")} && ${remoteSecretFiles.map((file) => `test "$(stat -c %a ${file})" = 600`).join(" && ")}`], { capture: true });
  if (secureSecrets.status !== 0) fail("Could not secure generated deployment secret files.");

  if (dockerfile) {
    step("Building the agent image (first run pulls the CLI — a few minutes)…");
    const build = runLocal("ssh", [...sshOpts, host, `cd ${base} && docker compose -p ${cn} build`]);
    if (build.status !== 0) fail("docker compose build failed.");
  }
  step("Starting the container…");
  const up = runLocal("ssh", [...sshOpts, host, `cd ${base} && docker compose -p ${cn} up -d --force-recreate --remove-orphans`]);
  if (up.status !== 0) fail("docker compose up failed.");

  // Remember where this bot lives so `pca stop/logs/status` don't need --host.
  cfg.deploy = { host, dir: base, container: cn, at: new Date().toISOString() };
  saveConfig(name, cfg);

  step(transport === "t3ams" ? "Waiting for authenticated T3ams health and subscriptions…" : "Waiting for the bot to come online…");
  const wait = runLocal("ssh", [...sshOpts, host,
    transport === "t3ams"
      ? t3amsHealthWaitCommand(cn)
      : `for i in $(seq 1 20); do docker logs ${cn} 2>&1 | grep -q BOT_LISTENING && break; sleep 2; done; docker logs --tail 30 ${cn} 2>&1`], { capture: true });
  const logs = wait.stdout || "";
  const botReady = transport === "t3ams"
    ? wait.status === 0 && /T3AMS_BOT_HEALTH=healthy/.test(logs)
    : /BOT_LISTENING/.test(logs);
  if (botReady) {
    ok(`"${name}" is live on ${host} (container ${cn}).`);
    console.log();
    if (transport === "t3ams") {
      console.log("Message it in T3ams:");
      printT3amsReachLine(cfg);
    } else {
      console.log("Message it in the Polkadot app:");
      printReachLine(cfg.account, cfg.registration?.method === "fee" ? null : cfg.username);
    }
    console.log();
    note(`Logs:  ssh ${host} 'docker logs -f ${cn}'`);
    if (mediaAnalyzerEnabled) {
      const mediaWait = runLocal("ssh", [...sshOpts, host,
        `for i in $(seq 1 20); do status="$(docker inspect --format '{{.State.Health.Status}}' ${mediaContainer} 2>/dev/null || true)"; [ "$status" = healthy ] && break; sleep 1; done; docker inspect --format 'MEDIA_ANALYZER_HEALTH={{.State.Health.Status}}' ${mediaContainer} 2>&1; docker logs --tail 10 ${mediaContainer} 2>&1`], { capture: true });
      if (/MEDIA_ANALYZER_HEALTH=healthy/.test(mediaWait.stdout || "")) {
        ok(`Attachment analysis worker is live (container ${mediaContainer}).`);
        note(`Worker logs: ssh ${host} 'docker logs -f ${mediaContainer}'`);
      } else {
        warn("Bot is live, but the attachment analysis worker did not report ready. Check its logs; normal chat replies remain available.");
        console.log((mediaWait.stdout || "").split("\n").slice(-10).join("\n"));
      }
    }
    note(`Stop:  pca stop ${name}`);
    if (spec.pkg) {
      const login = cfg.brain === "opencode" ? "opencode auth login" : `${cfg.brain} login`;
      note(`Model login (once): ssh ${host} 'docker exec -it --user 1000:1000 ${cn} ${login}'`);
    }
  } else {
    warn(transport === "t3ams"
      ? "Container started, but it did not become healthy with a connected T3ams chain and active subscriptions. Recent logs:"
      : "Container started, but I didn't see BOT_LISTENING. Recent logs:");
    console.log(logs.split("\n").slice(-15).join("\n"));
    note(`Check:  ssh ${host} 'docker logs -f ${cn}'`);
  }
}

// Deploy a bridge-mode bot + its agent framework as a two-container compose
// stack — the exact topologies validated in production (see docs/guide/harnesses.md).
// openclaw: fully headless if the server has Claude CLI creds (seeded into the
// container's non-root home — no root override needed). hermes: everything but
// the interactive codex login.
async function deployHarnessStack(name, cfg, secret, flags, host, harness) {
  const pluginSrc = path.join(HERE, "..", `${harness}-plugin`, "polkadot");
  if (!fs.existsSync(pluginSrc)) fail(`Plugin not found at ${pluginSrc} — deploy needs the full repo checkout.`);
  if (!fs.existsSync(path.join(HERE, "node_modules")) || !fs.existsSync(path.join(HERE, ".papi"))) {
    fail(`bot-core dependencies missing. Run:  (cd ${HERE} && npm ci)  then retry.`);
  }
  if (!cfg.registered) warn(`"${name}" isn't confirmed on the network yet — people can't message it until it is (pca info ${name}).`);
  const cn = containerName(`pca-${name.replace(/\./g, "-")}`);
  const hn = containerName(`pca-${name}-${harness}`);
  const base = remoteDir(flags["remote-dir"] ?? `pca-bots/${name}`);
  const sshOpts = ["-o", "ConnectTimeout=10", "-o", "BatchMode=yes"];
  const allow = cfg.allow;
  const model = flags.model != null ? flagValue(flags.model, "model") : "claude-cli/claude-sonnet-4-6";
  if (/[\0\r\n]/.test(model)) fail("--model cannot contain a newline or NUL byte.");
  const transport = configuredTransport(cfg);
  if (flags["dry-run"] === true) await warnForT3amsSdkDeployPreflight(transport);
  else await requireT3amsSdkForDeploy(transport);
  const bridgePort = bridgePortFor(cfg);
  const bridgeToken = configuredBridgeToken(cfg);
  const bridgeUrl = `http://bot:${bridgePort}`;
  const entrypoint = entrypointForTransport(transport);
  const transportEnv = t3amsEnvironment(cfg, transport);

  const botEnv = [
    envLine("BOT_SEED_HEX", secret.seedHex),
    envLine("BOT_ENDPOINT", cfg.endpoint),
    ...Object.entries(networkEnvironment(cfg)).map(([key, value]) => envLine(key, value)),
    envLine("BOT_BRAIN", "bridge"),
    envLine("BOT_TRANSPORT", transport),
    ...Object.entries(transportEnv).map(([key, value]) => envLine(key, value)),
    envLine("BOT_ALLOWED_PEERS", allow.join(",")),
    envLine("BOT_USERNAME", cfg.username ?? ""),
    envLine("BOT_STATE_DIR", "/state"),
    envLine("BOT_BRIDGE_PORT", bridgePort), // keep in sync with bridgeUrl/status
    envLine("BOT_BRIDGE_TOKEN", bridgeToken),
    ...Object.entries(fileDeliveryEnvironment(cfg)).map(([key, value]) => envLine(key, value)),
    // The harness container reaches the bridge over the compose network, so the
    // bridge must bind beyond loopback here (no ports are published to the host).
    `BOT_BRIDGE_HOST=0.0.0.0`,
    ...(flags["greet-owner"] === true ? ["BOT_GREET=1"] : []),
    ...(flags.greetToHex ? [envLine("BOT_GREET_TO", flags.greetToHex)] : []),
  ].join("\n");
  // State mounts at top-level /state, NOT nested under the read-only ./app:ro
  // mount — Docker cannot create a mountpoint inside a read-only bind.
  const botHealthcheck = t3amsBotHealthcheck(transport);
  // A T3ams harness should not start consuming bridge work before the bot has
  // connected to the chain and installed its subscriptions. Polkadot-app
  // deployments use their normal start-only dependency.
  const harnessBotDependency = transport === "t3ams"
    ? "    depends_on:\n      bot:\n        condition: service_healthy\n"
    : "    depends_on: [bot]\n";
  const botService = `  bot:\n    image: ${NODE_IMAGE}\n    user: "1000:1000"\n    container_name: ${cn}\n    restart: unless-stopped\n${LOG_OPTS}    working_dir: /app\n    volumes:\n      - ./app:/app:ro\n      - ./state:/state\n    env_file:\n      - ./bot.env\n${botHealthcheck}    command: ["node", "${entrypoint}"]\n`;

  const files = { "bot.env": `${botEnv}\n` };  // path (relative to base) -> content
  let compose, setup, afterUp;
  if (harness === "openclaw") {
    compose = `services:\n${botService}\n  openclaw:\n    build: ./image\n    container_name: ${hn}\n    restart: unless-stopped\n${LOG_OPTS}    env_file:\n      - ./gateway.env\n    volumes:\n      - ./openclaw-home:/home/node\n      - ./plugin:/plugin:ro\n${harnessBotDependency}    command: ["openclaw", "gateway"]\n`;
    files["image/Dockerfile"] = `FROM ${NODE_IMAGE}\nRUN npm install --global --no-audit --no-fund openclaw@2026.6.11 @anthropic-ai/claude-code@2.1.220 && npm cache clean --force\nENV HOME=/home/node\nWORKDIR /home/node\nUSER node\nCMD ["openclaw", "gateway"]\n`;
    files["gateway.env"] = `${envLine("OPENCLAW_GATEWAY_TOKEN", randomBytes(32).toString("base64url"))}\n${envLine("POLKADOT_BRIDGE_TOKEN", bridgeToken)}\n`;
    // Runs inside the one-off setup container (home volume mounted) after `models set`
    // has created the config; merges in gateway mode + our channel.
    const channel = transport === "t3ams"
      // T3ams deliveries are addressed to a workspace-channel session,
      // not an owner's account ID. bot-core has already authenticated and
      // allowlisted the actual T3ams sender, so do not make OpenClaw's
      // DM-only gate reject that channel key a second time.
      ? { enabled: true, bridgeUrl, dmPolicy: "open", allowFrom: ["*"] }
      : allow.length
      ? { enabled: true, bridgeUrl, dmPolicy: "allowlist", allowFrom: allow }
      : { enabled: true, bridgeUrl, dmPolicy: "open", allowFrom: ["*"] };
    files["openclaw-home/setup-config.cjs"] = `const fs = require("fs");
const p = "/home/node/.openclaw/openclaw.json";
const j = JSON.parse(fs.readFileSync(p, "utf8"));
j.gateway = { ...(j.gateway ?? {}), mode: "local" };
j.channels = { ...(j.channels ?? {}), polkadot: ${JSON.stringify(channel)} };
fs.writeFileSync(p, JSON.stringify(j, null, 2));
fs.chmodSync(p, 0o600);
console.log("openclaw config ok");
`;
    setup = `set -e
cd ${base}
chown -R root:root plugin 2>/dev/null || true
mkdir -p openclaw-home/.claude
if [ -f openclaw-home/.claude/.credentials.json ]; then
  # Keep the container's own (possibly OAuth-refreshed) token — re-copying the
  # host's original would clobber a rotated token and break auth on redeploy.
  echo CREDS_KEPT
elif [ -f "$HOME/.claude/.credentials.json" ]; then
  cp "$HOME/.claude/.credentials.json" openclaw-home/.claude/
  [ -f "$HOME/.claude.json" ] && cp "$HOME/.claude.json" openclaw-home/.claude.json
  chmod 700 openclaw-home/.claude
  echo CREDS_SEEDED
else
  echo NO_CREDS
fi
chown -R 1000:1000 openclaw-home 2>/dev/null || true
docker compose -p ${cn} build openclaw >/dev/null 2>&1 && echo IMAGE_BUILT
docker compose -p ${cn} run --rm openclaw sh -lc ${shellQuote(`openclaw plugins install --link /plugin >/dev/null; openclaw models set ${shellQuote(model)} >/dev/null; node /home/node/setup-config.cjs; rm -f /home/node/setup-config.cjs`)} 2>&1 | tail -2
`;
    afterUp = (creds) => {
      if (!creds) {
        warn("No Claude creds found on the server (~/.claude/.credentials.json) — the gateway is up but the model can't answer.");
        note(`Fix: log in on the server once (claude login), then rerun: pca deploy ${name} --host ${host} --harness openclaw`);
      }
    };
  } else {
    const hermesAccess = transport === "t3ams"
      ? "      - POLKADOT_ALLOW_ALL_USERS=1\n"
      : `      - POLKADOT_ALLOWED_USERS=${allow.join(",")}\n`;
    compose = `services:\n${botService}\n  hermes:\n    image: ${HERMES_IMAGE}\n    container_name: ${hn}\n    restart: unless-stopped\n${LOG_OPTS}    command: ["gateway", "run"]\n    env_file:\n      - ./hermes.env\n    environment:\n      - HERMES_UID=0\n      - HERMES_GID=0\n      - POLKADOT_BRIDGE_URL=${bridgeUrl}\n${hermesAccess}    volumes:\n      - hermes-data:/opt/data\n      - ./plugin:/opt/data/plugins/polkadot:ro\n${harnessBotDependency}\nvolumes:\n  hermes-data:\n`;
    files["hermes.env"] = `${envLine("POLKADOT_BRIDGE_TOKEN", bridgeToken)}\n`;
    setup = `cd ${base}\nchown -R root:root plugin 2>/dev/null || true\necho SETUP_OK`;
    afterUp = () => {
      console.log();
      warn("Hermes needs a one-time model login (interactive, can't be automated):");
      note(`ssh ${host} 'docker exec -it ${hn} hermes auth add openai-codex --type oauth --no-browser'`);
      note(`then set the model in the hermes config — see docs/guide/harnesses.md (gpt-5.5 / openai-codex).`);
    };
  }
  files["docker-compose.yml"] = compose;

  if (flags["dry-run"] === true) {
    for (const [rel, content] of Object.entries(files)) {
      console.log(`\n--- ${base}/${rel} ---\n${redactEnv(content)}`);
    }
    console.log(`\n--- remote setup ---\n${setup}`);
    note("Dry run — nothing deployed.");
    return;
  }

  await provisionTestnetFileAllowance(name, cfg);

  step(`Checking ${host}…`);
  const pf = runLocal("ssh", [...sshOpts, host, "docker version --format '{{.Server.Version}}' >/dev/null && echo docker-ok"], { capture: true });
  if (pf.status !== 0) fail(`Can't reach ${host} or Docker isn't available there.\n${(pf.stderr || "").trim()}`);
  ok("Connected");

  const remoteBase = shellQuote(base);
  const prep = runLocal("ssh", [...sshOpts, host,
    `mkdir -p ${remoteBase}/app ${remoteBase}/state ${remoteBase}/plugin ${remoteBase}/image ${remoteBase}/openclaw-home && chown -R 1000:1000 ${remoteBase}/state && chmod 700 ${remoteBase}/state`]);
  if (prep.status !== 0) fail("Could not prepare the remote harness directories.");
  step("Uploading bot-core + plugin…");
  const rs1 = runLocal("rsync", ["-az", "--delete", "--exclude", "bots/", "--exclude", "*.log", "--exclude", "*.bak*", "--exclude", ".git",
    "-e", `ssh ${sshOpts.join(" ")}`, `${HERE}/`, `${host}:${base}/app/`]);
  const rs2 = runLocal("rsync", ["-az", "--delete", "-e", `ssh ${sshOpts.join(" ")}`, `${pluginSrc}/`, `${host}:${base}/plugin/`]);
  if (rs1.status !== 0 || rs2.status !== 0) fail("Upload (rsync) failed.");
  ok("Uploaded");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pca-deploy-"));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, { mode: rel.endsWith(".env") ? 0o600 : 0o644 });
  }
  fs.writeFileSync(path.join(tmp, "setup.sh"), setup);
  const cp = runLocal("rsync", ["-az", "-e", `ssh ${sshOpts.join(" ")}`, `${tmp}/`, `${host}:${base}/`]);
  fs.rmSync(tmp, { recursive: true, force: true });
  if (cp.status !== 0) fail("Copying config failed.");

  step(`Setting up ${harness} (image build — first run takes a few minutes)…`);
  const su = runLocal("ssh", [...sshOpts, host, `bash ${base}/setup.sh`], { capture: true });
  const setupOut = (su.stdout || "").trim();
  if (su.status !== 0) fail(`Remote setup failed:\n${setupOut.split("\n").slice(-5).join("\n")}`);
  const credsSeeded = /CREDS_SEEDED|CREDS_KEPT/.test(setupOut);
  ok(`Setup done${/IMAGE_BUILT/.test(setupOut) ? " (image built)" : ""}`);

  step("Starting the stack…");
  const up = runLocal("ssh", [...sshOpts, host, `cd ${base} && docker compose -p ${cn} up -d --force-recreate --remove-orphans`]);
  if (up.status !== 0) fail("docker compose up failed.");
  cfg.deploy = { host, dir: base, container: cn, harness, at: new Date().toISOString() };
  saveConfig(name, cfg);

  step(transport === "t3ams" ? "Waiting for authenticated T3ams health and subscriptions…" : "Waiting for the bot to come online…");
  const wait = runLocal("ssh", [...sshOpts, host,
    transport === "t3ams"
      ? t3amsHealthWaitCommand(cn, 5)
      : `for i in $(seq 1 25); do docker logs ${cn} 2>&1 | grep -q BOT_LISTENING && break; sleep 2; done; docker logs --tail 5 ${cn} 2>&1`], { capture: true });
  const stackReady = transport === "t3ams"
    ? wait.status === 0 && /T3AMS_BOT_HEALTH=healthy/.test(wait.stdout || "")
    : /BOT_LISTENING/.test(wait.stdout || "");
  if (stackReady) {
    ok(`"${name}" is live on ${host} (${cn} + ${hn}).`);
    console.log();
    if (transport === "t3ams") {
      console.log("Message it in T3ams:");
      printT3amsReachLine(cfg);
    } else {
      console.log("Message it in the Polkadot app:");
      printReachLine(cfg.account, cfg.registration?.method === "fee" ? null : cfg.username);
    }
    afterUp(credsSeeded);
    console.log();
    note(`Logs:   pca logs ${name} -f   (bridge)  ·  ssh ${host} 'docker logs -f ${hn}'  (${harness})`);
    note(`Status: pca status ${name}   ·  Stop: pca stop ${name}`);
  } else {
    warn(transport === "t3ams"
      ? "Stack started, but the bot did not become healthy with a connected T3ams chain and active subscriptions. Recent logs:"
      : "Stack started, but the bot didn't report BOT_LISTENING. Recent logs:");
    console.log((wait.stdout || "").split("\n").slice(-6).join("\n"));
  }
}

// Resolve the ssh target + container for a deployed bot: --host wins, else the
// deploy metadata saved by `pca deploy`.
function deployTarget(name, flags) {
  const cfg = readConfig(name);
  const hostValue = flags.host ? flags.host : cfg.deploy?.host;
  const host = hostValue ? sshTarget(hostValue) : null;
  const cn = containerName(cfg.deploy?.container ?? `pca-${name.replace(/\./g, "-")}`);
  const dir = cfg.deploy?.dir ? remoteDir(cfg.deploy.dir) : null;
  if (!host) fail(`"${name}" hasn't been deployed (no saved host). Deploy it, or pass --host <ssh>.`);
  return { cfg, host, cn, dir };
}
const SSH_OPTS = ["-o", "ConnectTimeout=10", "-o", "BatchMode=yes"];

function cmdLogs(name, flags) {
  const follow = flags.follow === true || flags.f === true;
  const rawTail = flags.tail ?? 100;
  if (typeof rawTail === "boolean" || String(rawTail).trim() === "") fail("--tail requires an integer from 1 to 10000.");
  const tail = Number(rawTail);
  if (!Number.isInteger(tail) || tail < 1 || tail > 10_000) fail("--tail must be an integer from 1 to 10000.");
  const cfg = readConfig(name);
  if (!flags.host && !cfg.deploy?.host) return localLogs(name, { follow, tail });
  const { host, cn } = deployTarget(name, flags);
  step(`Logs for "${name}" on ${host}${follow ? " (following — Ctrl-C to stop)" : ""}…`);
  // stdio inherit so -f streams live and Ctrl-C ends it.
  spawnSync("ssh", [...SSH_OPTS, ...(follow ? ["-t"] : []), host,
    `docker logs ${follow ? "-f " : ""}--tail ${tail} ${cn}`], { stdio: "inherit" });
}

const healthLine = (h) => {
  if (h.transport === "t3ams") {
    const health = h.healthy
      ? c("healthy", "32")
      : c(h.ok ? "unhealthy (ingress is not fresh)" : "unhealthy (not reaching the network)", "31");
    return `${h.username || "(no username)"} · ${health}`;
  }
  const chain = h.ok
    ? c("reaching the network", "32")
    : c(`not reaching the network (last ok ${Math.round((h.lastPollAgoMs ?? 0) / 1000)}s ago)`, "31");
  return `${h.username || "(no username)"} · ${chain}`;
};

const warnForRuntimeVersion = (health) => {
  if (health?.transport !== "t3ams") return;
  const reported = typeof health.version === "string" ? health.version.trim() : "";
  if (!reported) {
    warn(`The running bot does not report a version and predates versioned T3ams health. Restart or redeploy it with pca ${BOT_CORE_VERSION}.`);
  } else if (reported !== BOT_CORE_VERSION) {
    warn(`The running bot reports pca ${reported}, but this CLI is ${BOT_CORE_VERSION}. Redeploy it to keep the transport and SDK contract in sync.`);
  }
};

async function cmdStatus(name, flags) {
  const cfg = readConfig(name);
  await noteNewerRelease();
  const chain = await chainRegistration(name, cfg);
  const chainLine = () => {
    if (chain.state === "unregistered") return;
    note(`registration: ${chainStatusLine(name, chain)}`);
    if (chain.state === "gone") process.exitCode = 1;
  };
  const hostValue = flags.host ? flags.host : cfg.deploy?.host;
  const host = hostValue ? sshTarget(hostValue) : null;
  const port = bridgePortFor(cfg);
  const bridgeToken = configuredBridgeToken(cfg);
  const auth = { authorization: `Bearer ${bridgeToken}` };
  if (!host) {
    // Not deployed: a locally running bot's bridge binds loopback, so its
    // /health endpoint is the status source.
    step(`Status of "${name}" (local)…`);
    let h = null;
    try {
      h = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth, signal: AbortSignal.timeout(4000) }).then((r) => r.json());
    } catch { /* nothing listening */ }
    if (!h) {
      warn(`"${name}" isn't running here (nothing on port ${port}).`);
      note(`Start it:  pca run ${name}   ·  or deploy it: pca deploy ${name} --host <ssh>`);
      chainLine();
      process.exitCode = 1;
      return;
    }
    if (h.error === "unauthorized") {
      warn(`The local bridge on port ${port} predates bridge authentication. Restart it with: pca run ${name}`);
      process.exitCode = 1;
      return;
    }
    if (String(h.account ?? "").toLowerCase() !== String(cfg.account ?? "").toLowerCase()) {
      warn(`Port ${port} is serving a different bot (${h.username || h.account || "unknown"}), not "${name}".`);
      process.exitCode = 1;
      return;
    }
    ok(`"${name}" is running locally.`);
    note(healthLine(h));
    warnForRuntimeVersion(h);
    chainLine();
    return;
  }
  const cn = containerName(cfg.deploy?.container ?? `pca-${name.replace(/\./g, "-")}`);
  step(`Status of "${name}" on ${host}…`);
  const healthProbe = `fetch("http://127.0.0.1:${port}/health",{headers:{authorization:"Bearer "+(process.env.BOT_BRIDGE_TOKEN||"")},signal:AbortSignal.timeout(4000)}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(()=>process.stdout.write("NO_HEALTH"))`;
  const r = runLocal("ssh", [...SSH_OPTS, host,
    `docker ps --filter name=^/${cn}$ --format '{{.Status}}' | head -1; ` +
    // Probe inside the bot container so neither the port nor bridge secret is
    // exposed on the remote host. The container already has its own token.
    `docker exec ${shellQuote(cn)} node -e ${shellQuote(healthProbe)} 2>/dev/null; echo; ` +
    `docker logs --tail 1 ${cn} 2>&1 | grep -oE '"event":"[A-Z_]+"' | tail -1`], { capture: true });
  const [statusLine = "", health = "", lastEvent = ""] = (r.stdout || "").trim().split("\n");
  if (!statusLine) { warn(`Container ${cn} is not running on ${host}.`); chainLine(); return; }
  ok(`${cn}: ${statusLine}`);
  if (health.startsWith("{")) {
    try {
      const parsed = JSON.parse(health);
      if (parsed.error === "unauthorized") warn("Bridge authentication failed. This deployment predates bridge tokens; rerun pca deploy to rotate it.");
      else {
        note(healthLine(parsed));
        warnForRuntimeVersion(parsed);
      }
    } catch { /* ignore */ }
  } else if (health) note(`health: ${health}`);
  if (lastEvent) note(`last event: ${lastEvent}`);
  chainLine();
}

function cmdStop(name, flags) {
  const { host, cn, dir } = deployTarget(name, flags);
  step(`Stopping "${name}" (${cn}) on ${host}…`);
  // Prefer `compose down` (removes the network too) when we know the dir; fall back to rm -f.
  const cmd = dir ? `cd ${dir} && docker compose -p ${cn} down` : `docker rm -f ${cn}`;
  const r = runLocal("ssh", [...SSH_OPTS, host, cmd], { capture: true });
  if (r.status === 0) ok(`Stopped "${name}".`);
  else fail(`Could not stop "${name}" (exit ${r.status}).`);
}

// Deferred T3ams pinning. A private T3ams bot parks the first DM request from
// an allowlisted account that has no verified signing-key pin yet (the
// transport writes it to t3ams-state.json in the bot dir). `pca trust <bot>`
// lists those parked keys; the operator compares one against the key the
// account holder's own T3ams device shows, then approves it — which writes the
// pin to config.json. The next `pca run` replays the parked handshake.
const t3amsAccountXid = (accountHex) => createHash("sha256")
  .update(Buffer.concat([Buffer.from("bcts:xid:v2:acct:"), Buffer.from(accountHex, "hex")]))
  .digest("hex");

function readT3amsPendingTrust(name) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(botDir(name), "t3ams-state.json"), "utf8"));
    const pending = raw?.t3ams?.pendingTrust;
    return isRecord(pending) ? pending : {};
  } catch { return {}; }
}

async function cmdTrust(args) {
  const [name, owner, keyArg] = args;
  const cfg = readConfig(name);
  if (configuredTransport(cfg) !== "t3ams") fail(`"${name}" is not a T3ams bot — signing-key approval only applies to --transport t3ams.`);
  if (cfg.allow.length === 0) fail(`"${name}" is a public bot; it has no allowlist to pin keys for.`);
  const pins = {};
  for (const [account, key] of Object.entries(isRecord(cfg.t3amsTrustedSigningKeys) ? cfg.t3amsTrustedSigningKeys : {})) {
    pins[toAccountHex(account)] = normalizeT3amsSigningKey(key, `T3ams signing key for ${account}`);
  }
  const pending = readT3amsPendingTrust(name);

  if (owner == null) {
    let pendingShown = 0;
    for (const account of cfg.allow) {
      const label = cfg.allowLabels[account] ?? shortAllowEntry(account);
      if (pins[account] != null) { ok(`${label} — signing key pinned`); continue; }
      const entries = (pending[t3amsAccountXid(account)] ?? []).filter((entry) => typeof entry?.keyHex === "string");
      if (entries.length === 0) {
        step(`${label} — no pin and no pending request yet. Run the bot and have them DM it in T3ams first.`);
        continue;
      }
      step(`${label} — pending DM request${entries.length > 1 ? "s" : ""}:`);
      for (const entry of entries) {
        const when = Number(entry.at) > 0 ? ` (received ${new Date(Number(entry.at)).toISOString()})` : "";
        note(`key ${entry.keyHex}${when}`);
        pendingShown += 1;
      }
    }
    if (pendingShown > 0) {
      console.log();
      console.log("Compare a key with the one shown in that person's own T3ams app before approving.");
      console.log(`Approve:  pca trust ${name} <owner> <key-or-first-12+-chars>`);
      if (pendingShown > 1) warn("More than one key is pending — if you didn't expect that, approve only the one the account holder confirms.");
    }
    return;
  }

  const account = await resolvePeer(owner, cfg);
  if (!cfg.allow.includes(account)) fail(`${owner} isn't on "${name}"'s allowlist.`);
  if (keyArg == null) fail(`Which key? List the pending requests first:  pca trust ${name}`);
  const wanted = String(keyArg).trim().replace(/^0x/i, "").toLowerCase();
  if (!/^[0-9a-f]{12,}$/.test(wanted)) fail("Give the pending key, or at least its first 12 hex characters.");
  if (pins[account] != null) {
    if (pins[account].startsWith(wanted)) { ok(`${owner}'s signing key is already pinned.`); return; }
    fail(`${owner} already has a different pinned key. Key rotation is deliberate: verify the new key out of band, edit t3amsTrustedSigningKeys in ${configPath(name)}, and restart the bot.`);
  }
  const matches = (pending[t3amsAccountXid(account)] ?? [])
    .filter((entry) => typeof entry?.keyHex === "string" && entry.keyHex.startsWith(wanted));
  if (matches.length === 0) fail(`No pending request from ${owner} matches that key. List them with:  pca trust ${name}`);
  if (matches.length > 1) fail("That prefix matches more than one pending key — paste more of it.");
  const key = normalizeT3amsSigningKey(matches[0].keyHex, `T3ams signing key for ${owner}`);
  saveConfig(name, { ...cfg, t3amsTrustedSigningKeys: { ...(isRecord(cfg.t3amsTrustedSigningKeys) ? cfg.t3amsTrustedSigningKeys : {}), [account]: key } });
  ok(`Pinned ${owner}'s T3ams signing key.`);
  note(`Restart the bot (pca run ${name}) — the parked request replays and the chat opens.`);
}

function runT3amsDoctorEnginePreflight(cfg) {
  const runner = resolveEngine(cfg.brain);
  if (runner == null) return { ok: false, reason: `no direct runner exists for ${cfg.brain}` };
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pca-t3ams-doctor-engine-"));
  try {
    const args = runner.buildArgs({
      prompt: "Reply with exactly OK.",
      model: cfg.model ?? null,
      policy: DEFAULT_TOOL_POLICY,
      workingDirectory: workspace,
    });
    const runnerEnv = typeof runner.buildEnvironment === "function"
      ? runner.buildEnvironment({ policy: DEFAULT_TOOL_POLICY, workingDirectory: workspace })
      : {};
    const result = spawnSync(runner.command, args, {
      cwd: workspace,
      env: { ...process.env, ...runnerEnv },
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error?.code === "ENOENT") return { ok: false, reason: `${runner.command} is not installed` };
    if (result.error?.code === "ETIMEDOUT") return { ok: false, reason: `${runner.command} did not finish within 60 seconds` };
    if (result.error != null) return { ok: false, reason: `${runner.command} could not start` };
    if (result.status !== 0) return { ok: false, reason: `${runner.command} exited with status ${result.status ?? "unknown"}` };
    return { ok: true };
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

const doctorFailure = (label, detail, remediation) => {
  console.log(`${c("✗", "31")} ${label}: ${detail}`);
  note(`Remediation: ${remediation}`);
};
const doctorSkipped = (label, detail) => console.log(`${c("–", "90")} ${label}: ${detail}`);

async function cmdT3amsDoctor(name, flags) {
  const cfg = readConfig(name);
  if (configuredTransport(cfg) !== "t3ams") {
    fail(`"${name}" is not a T3ams bot. Doctor applies only to bots created with --transport t3ams.`);
  }
  if (flags.as != null && flags["seed-hex"] != null) {
    fail("Use only one doctor identity flag: --as <account-seed-hex> or --seed-hex <account-seed-hex>.");
  }
  const suppliedSeed = flags.as ?? flags["seed-hex"] ?? null;
  const probeSeed = suppliedSeed == null
    ? randomBytes(32)
    : seedFromHex(flagValue(suppliedSeed, flags.as != null ? "as" : "seed-hex"));
  let failures = 0;
  let bcts = null;

  console.log(`${c(name, "1")} T3ams doctor`);
  const sdk = await inspectT3amsSdkForDeploy("t3ams");
  if (sdk.ok) {
    bcts = await import("@t3ams/bcts");
    ok("SDK present and protocol contract matches");
  } else {
    failures += 1;
    doctorFailure("SDK contract", sdk.message, "Run pca t3ams setup <path-to-t3ams-spa>, then retry.");
  }

  const namespace = cfg.t3amsNamespace == null ? "" : normalizeT3amsNamespace(cfg.t3amsNamespace);
  if (namespace === "") {
    warn("Namespace: unscoped topics are configured; this is invisible to namespaced T3ams app deployments.");
    note("Remediation: find Settings → Debug → topic context in the app and recreate the bot with --t3ams-namespace <ns>.");
  } else {
    ok(`Namespace configured: ${namespace}`);
  }

  if (DIRECT_BRAIN_CLIS.has(cfg.brain)) {
    const engine = runT3amsDoctorEnginePreflight(cfg);
    if (engine.ok) {
      ok(`OAuth/model preflight completed through ${cfg.brain}${cfg.model ? ` (${cfg.model})` : ""}`);
    } else {
      failures += 1;
      doctorFailure(
        "OAuth/model preflight",
        engine.reason,
        `Refresh the ${cfg.brain} CLI login and verify${cfg.model ? ` model "${cfg.model}"` : " its default model"}, then retry.`,
      );
    }
  } else {
    doctorSkipped("OAuth/model preflight", `${cfg.brain} does not use a direct engine CLI`);
  }

  let botSeed = null;
  try {
    const secret = JSON.parse(fs.readFileSync(secretPath(name), "utf8"));
    botSeed = seedFromHex(secret.seedHex);
  } catch (error) {
    failures += 1;
    doctorFailure("Loopback proof", "the bot's local secret is unavailable", `Restore ${secretPath(name)} from backup before probing this identity.`);
  }

  let loopbackBlocked = botSeed == null || bcts == null;
  if (bcts == null && botSeed != null) {
    failures += 1;
    doctorFailure("Loopback proof", "the SDK contract prerequisite failed", "Repair the local T3ams SDK, then retry.");
  }
  if (!loopbackBlocked && cfg.allow.length > 0 && suppliedSeed == null) {
    failures += 1;
    loopbackBlocked = true;
    doctorFailure(
      "Loopback proof",
      "the bot is allowlisted, so a throwaway identity will be rejected",
      "Rerun with --as <account-seed-hex> for an allowlisted identity.",
    );
  }
  if (!loopbackBlocked && cfg.allow.length > 0) {
    const probeMaterial = deriveT3amsIdentityFromSeed(probeSeed);
    const probeAccount = probeMaterial.accountIdHex.slice(2).toLowerCase();
    if (!cfg.allow.includes(probeAccount)) {
      failures += 1;
      loopbackBlocked = true;
      doctorFailure(
        "Loopback proof",
        `the supplied doctor identity (${probeMaterial.accountIdHex}) is not allowlisted`,
        "Use --as with the 32-byte seed for an account already on this bot's allowlist.",
      );
    } else {
      const pins = configuredT3amsTrustedSigningKeys(cfg, "t3ams");
      const probeIdentity = bcts.restoreIdentity(probeMaterial.signingPrivateKey, probeMaterial.agreementPrivateKey);
      const probeSigningKey = Buffer.from(probeIdentity.signingPublicKey.taggedCborData()).toString("hex");
      if (pins[probeAccount] !== probeSigningKey) {
        failures += 1;
        loopbackBlocked = true;
        doctorFailure(
          "Loopback proof",
          "the supplied doctor's signing identity does not match the allowlisted account's verified T3ams key",
          "Use the seed for the pinned T3ams identity, or verify and update the account's signing-key pin before retrying.",
        );
      }
    }
  }

  if (!loopbackBlocked) {
    try {
      await runT3amsLoopbackProbe({
        bcts,
        endpoints: peopleEndpointsFor(cfg.endpoint, cfg.networkProfile),
        namespace,
        botAccountIdHex: cfg.account,
        botSeed,
        probeSeed,
      });
      ok("Loopback proof received the bot's signed dmAccept with its agreementPubKey");
    } catch (error) {
      failures += 1;
      if (error?.code === "T3AMS_DOCTOR_ALLOWANCE_REQUIRED") {
        doctorFailure(
          "Loopback proof",
          "doctor identity needs statement allowance",
          "Run against a funded account with --seed-hex <account-seed-hex> (or the equivalent --as flag).",
        );
      } else if (error?.code === "T3AMS_DOCTOR_TIMEOUT") {
        doctorFailure(
          "Loopback proof",
          error.message,
          "Start or restart the bot, confirm its endpoint and namespace match this config, then retry.",
        );
      } else {
        doctorFailure(
          "Loopback proof",
          String(error?.message ?? error),
          "Check the configured Statement Store endpoint and the bot logs, then retry.",
        );
      }
    }
  }

  console.log();
  if (failures === 0) {
    console.log(`${c("PASS", "32")} T3ams doctor: all hard checks passed.`);
  } else {
    console.log(`${c("FAIL", "31")} T3ams doctor: ${failures} hard check${failures === 1 ? "" : "s"} failed.`);
    process.exitCode = 1;
  }
}

// T3ams bots need the local @t3ams/bcts SDK, which is not on public npm — it
// is built inside a T3ams SPA checkout and installed into bot-core as a
// tarball. This automates that dance (build → pack → install → verify) so the
// manual four-step recipe in the docs becomes one command.
async function cmdT3ams(args, flags = {}) {
  const [sub, spaPath, ...extra] = args;
  if (sub === "doctor") {
    if (!spaPath || extra.length > 0) fail("Usage: pca t3ams doctor <bot> [--as <account-seed-hex>]");
    await cmdT3amsDoctor(spaPath, flags);
    return;
  }
  if (sub !== "setup") fail(`Unknown t3ams subcommand "${sub ?? ""}". Use: pca t3ams setup <path-to-t3ams-spa> or pca t3ams doctor <bot>`);
  if (Object.keys(flags).length > 0) fail("pca t3ams setup does not accept doctor identity flags.");
  if (!spaPath) fail("Where is your T3ams SPA checkout? Use: pca t3ams setup <path-to-t3ams-spa>");
  if (extra.length > 0) fail("Usage: pca t3ams setup <path-to-t3ams-spa>");
  const root = path.resolve(String(spaPath));
  // Accept the SPA root or the bcts package dir itself.
  const bctsDir = [path.join(root, "packages", "bcts"), root].find((dir) => {
    try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "@t3ams/bcts"; }
    catch { return false; }
  });
  if (!bctsDir) fail(`${root} doesn't look like a T3ams SPA checkout (expected packages/bcts to hold the @t3ams/bcts package).`);
  // The SPA is an npm workspace: the bcts build tool is hoisted to the
  // workspace root. Ask for an installed checkout instead of mutating it.
  const wsRoot = path.basename(path.dirname(bctsDir)) === "packages" ? path.dirname(path.dirname(bctsDir)) : bctsDir;
  if (!fs.existsSync(path.join(wsRoot, "node_modules")) && !fs.existsSync(path.join(bctsDir, "node_modules"))) {
    fail(`That checkout has no dependencies installed yet. Run (cd ${wsRoot} && npm install) once, then re-run this command.`);
  }

  step("Building the T3ams SDK (@t3ams/bcts)…");
  const build = spawnSync("npm", ["run", "build"], { cwd: bctsDir, encoding: "utf8" });
  if (build.status !== 0) {
    const tail = `${build.stdout ?? ""}\n${build.stderr ?? ""}`.trim().split("\n").slice(-12).join("\n  ");
    fail(`The @t3ams/bcts build failed:\n  ${tail}`);
  }

  const packDir = fs.mkdtempSync(path.join(os.tmpdir(), "pca-bcts-"));
  try {
    const pack = spawnSync("npm", ["pack", "--pack-destination", packDir], { cwd: bctsDir, encoding: "utf8" });
    const tarballName = (pack.stdout ?? "").trim().split("\n").at(-1);
    if (pack.status !== 0 || !tarballName?.endsWith(".tgz")) {
      fail(`Could not pack @t3ams/bcts: ${(pack.stderr ?? "").trim().split("\n").at(-1) ?? "npm pack failed"}`);
    }

    step("Installing it into bot-core…");
    // --no-save on purpose: the tarball isn't retrievable from the registry, so
    // recording it as a dependency would break npm ci for everyone else.
    // --ignore-scripts: the tarball is already built, and one of its
    // dependencies (@blockchaincommons/dcbor) ships an install-time script that
    // references a file missing from its own package, which aborts the install.
    const install = spawnSync(
      "npm",
      ["--prefix", HERE, "install", "--no-save", "--package-lock=false", "--ignore-scripts", path.join(packDir, tarballName)],
      { encoding: "utf8" },
    );
    if (install.status !== 0) {
      const tail = (install.stderr ?? "").trim().split("\n").slice(-6).join("\n  ");
      fail(`Could not install the SDK into ${HERE}:\n  ${tail}`);
    }
  } finally {
    fs.rmSync(packDir, { recursive: true, force: true });
  }

  // Importing is the real requirement (same check deploy uses): a packed SDK
  // whose transitive dependency fails to load must fail here, not at run time.
  const check = await inspectT3amsSdkForDeploy("t3ams");
  if (!check.ok) fail(check.message);
  const version = JSON.parse(fs.readFileSync(path.join(HERE, "node_modules", "@t3ams", "bcts", "package.json"), "utf8")).version;
  ok(`T3ams SDK ready (@t3ams/bcts ${version}). pca run and pca deploy will pick it up from here.`);
  note("Re-run this command after updating the T3ams checkout, or after npm ci in bot-core.");
}

function usage() {
  console.log(`pca — Polkadot Chat Agents

  pca create <botname> [--brain echo|claude|codex|opencode|kimi|bridge] [--transport polkadot-app|t3ams] [--owner <your username or address>] [--public] [--network devnet] [--username name]
  pca register <name> [--again]        finish/retry registration; --again re-registers a bot the chain forgot
  pca register <name> --paid [--yes]   register by paying the People chain's fee (no backend, no dotNS name)
                                       (a reset or a migration; the old number is tried first, then a new one)
  pca run <name> [--model <m>] [--allowed-tools <read,write,bash,web,subagents|all>] [--tool-scope workspace|container] [--greet-owner] [--greet <who>]
                                       start the bot locally (foreground)
  pca deploy <name> --host <ssh>       ship it to a server and run it in Docker
  pca logs <name> [-f] [--tail N]      tail a bot's logs (local bot.log, or the deployed container)
  pca status <name>                    is the bot running + healthy, and still registered on the chain?
  pca stop <name>                      stop a deployed bot
  pca delete <name> --yes              delete a local bot (destroys its key — irreversible)
  pca list                             list your bots
  pca project <name> [add <alias> <path> | rm <alias>]   projects a direct-engine bot can work in
                                       (in chat: /project <alias>[@branch] — branches get isolated git worktrees)
  pca model <name> [show|set|allow|lock|open]            inspect or set a direct bot's model policy
  pca storage <name> [status|grant|recover]  check, provision, or recover a private named-testnet file allowance
  pca t3ams setup <path-to-t3ams-spa>  build + install the local T3ams SDK (once, before the first T3ams bot)
  pca t3ams doctor <name>              prove SDK, engine login, namespace, and live bot reachability
  pca trust <name> [<owner> <key>]     list a T3ams bot's pending first-contact keys, or approve one
  pca info <name>                      show address + how to message it

create flags:
  --transport <name> select the message transport: polkadot-app (default) or t3ams
  --owner <who>    lock the bot to you — your app username (myname.42 or realname.dot), address, or 0x hex (recommended)
  --allow a,b      allowlist several owners (usernames/addresses/hex, comma-separated)
  --t3ams-peer-key owner=hex[,owner=hex]
                   pre-verified tagged-CBOR signing-key pin for a private T3ams owner; without it,
                   that owner's first DM waits for a one-time "pca trust" approval
  --t3ams-display-name <name>
                   name shown by a T3ams bot (defaults to its registered username)
  --t3ams-auto-accept-workspaces
                   allow public T3ams workspace enrollment; private bots default to allowed inviters
  --t3ams-no-auto-accept-workspaces
                   disable automatic T3ams workspace enrollment, including for private bots
  --public         let anyone message it (required to leave a paid bot open)
  --username <u>   network username base if different from the bot name (6+ lowercase letters)
  --digits <NN>    request a specific username number (mybot.NN); omit to auto-assign a free one
  --model <m>      pin the AI model, passed to the brain CLI's own model flag
                   (e.g. claude-haiku-4-5-20251001); saved to the bot, --model on run/deploy overrides
  --greet-owner    (run/deploy) the bot opens the chat with its allowlisted owner(s) on first start — proof of life
  --greet <who>    (run/deploy) the bot opens a chat with this username or address (comma-separate several), once ever; access is unchanged
  --no-register    create the identity locally without registering (finish later with pca register)
  --wait <secs>    how long to wait for on-chain confirmation (default 180)
  --network <ep>   target People network: devnet (default), paseo, sandbox (the local sandbox from pcs up), or a compatible full wss:// endpoint. Private named-testnet bots get automatic file-delivery setup and local allowance provisioning.
  --sandbox-url <u> with --network sandbox: the sandbox control API (default: the daemon pcs up started, or PCA_SANDBOX_URL)

Products Devnet registration is automatic: pca obtains a backend bearer session
by proving possession of the bot's own wallet key. No phone or credential is
needed while Devnet's attestation gate remains in development mode.
If an operator later enables hard attestation, a single-use voucher can be supplied:
  read -s PCA_IDENTITY_VOUCHER
  export PCA_IDENTITY_VOUCHER
PCA_IDENTITY_TOKEN may instead supply an already-issued backend bearer token.
Paseo remains available explicitly with --network paseo.

model controls:  show current policy  ·  set <model> pins the default model  ·  allow <a,b>
  restricts chat-side switching  ·  lock disables it  ·  open permits it only for allowlisted bots

deploy flags:  --host root@1.2.3.4 (required)  ·  --harness openclaw|hermes (bridge bots)  ·  --model <m>  ·  --allowed-tools <read,write,bash,web,subagents|all>  ·  --tool-scope workspace|container  ·  --media-analyzer  ·  --dry-run
  Needs Docker on the server + SSH access. Direct engines (echo/claude/codex/opencode/kimi)
  deploy with root-only transport state and a non-root agent CLI, with a persistent
  /workspace the agent works in; bridge bots deploy a two-container stack. Direct
  agents start with no tools. --allowed-tools accepts portable lowercase
  capabilities: read (inspect files), write (edit files; includes read), and
  bash (run commands; includes read and write). --tool-scope workspace keeps
  native file tools in the selected project; container grants those tools the
  non-root agent account's container-visible files. Bash always runs inside
  the bot container, so a workspace-scoped policy still uses the container as
  its Bash boundary. Every direct bot starts no-tools, including public Claude,
  Codex, OpenCode, and Kimi bots. Inbound attachments are staged per turn and become
  readable when the read capability is enabled. Alternatively,
  --media-analyzer adds an isolated API-only photo/document worker; provision
  its remote media.env with a provider API key and model first. The deploy output
  gives the one-time OAuth login command for direct engines; logs/status/stop reuse
  the saved host (override with --host).

Brains:  echo (test)  ·  claude/codex/opencode/kimi (direct agent engines — verbatim prompts,
  native session resume, tools in a container; opencode reaches many providers via
  --model provider/model)  ·  bridge (hand off to an agent harness)

Bots live in ${BOTS_DIR} (override with PCA_BOTS_DIR).`);
}

// Which flags each command accepts. A flag not on the list is almost always a
// typo (--modle) or a misplaced flag (--greet-owner on create) — and silently
// ignoring it means the user believes a setting took effect when it didn't.
const COMMAND_FLAGS = {
  create: ["brain", "transport", "owner", "allow", "t3ams-peer-key", "t3ams-namespace", "t3ams-display-name", "t3ams-auto-accept-workspaces", "t3ams-no-auto-accept-workspaces", "public", "network", "sandbox-url", "endpoint", "backend", "username", "digits", "model", "port", "wait", "no-register"],
  register: ["username", "digits", "wait", "again", "new-number", "paid", "yes"],
  run: ["model", "allowed-tools", "tool-scope", "greet-owner", "greet"],
  deploy: ["host", "harness", "anthropic-key", "openai-key", "openrouter-key", "gemini-key", "groq-key", "kimi-key", "allowed-tools", "tool-scope", "media-analyzer", "model", "dry-run", "remote-dir", "greet-owner", "greet"],
  logs: ["host", "follow", "f", "tail"],
  status: ["host"],
  stop: ["host"],
  delete: ["yes"],
  list: [], info: [], help: [], project: [], model: [], storage: ["yes"], t3ams: ["as", "seed-hex"], trust: [],
};

const { flags, positional } = parseFlags(process.argv.slice(2));
const [command, arg] = positional;
if (flags.help === true || flags.h === true) { usage(); process.exit(0); }
if (flags.version === true || flags.V === true || command === "version") {
  console.log(BOT_CORE_VERSION);
  await noteNewerRelease();
  process.exit(0);
}
{
  const known = COMMAND_FLAGS[command];
  if (known) {
    const bad = Object.keys(flags).filter((k) => !known.includes(k));
    if (bad.length) {
      fail(`Unknown flag${bad.length > 1 ? "s" : ""} for "${command}": ${bad.map((b) => `--${b}`).join(", ")}\n  Flags for ${command}: ${known.length ? known.map((f) => `--${f}`).join(", ") : "(none)"}`);
    }
  }
}
try {
  switch (command) {
    case "create": await cmdCreate(arg, flags); break;
    case "register": await cmdRegister(arg, flags); break;
    case "run": await resolveGreetTo(arg, flags); cmdRun(arg, flags); break; // spawns a child; manages its own exit
    case "deploy": await resolveGreetTo(arg, flags); await cmdDeploy(arg, flags); break;
    case "logs": cmdLogs(arg, flags); break;
    case "status": await cmdStatus(arg, flags); break;
    case "stop": cmdStop(arg, flags); break;
    case "delete": cmdDelete(arg, flags); break;
    case "list": cmdList(); break;
    case "project": cmdProject(positional.slice(1)); break;
    case "model": cmdModel(positional.slice(1)); break;
    case "storage": await cmdStorage(positional.slice(1), flags); break;
    case "t3ams": await cmdT3ams(positional.slice(1), flags); break;
    case "trust": await cmdTrust(positional.slice(1)); break;
    case "info": await cmdInfo(arg); break;
    case "help": usage(); break;
    default: usage(); if (command != null) process.exit(1);
  }
  // Commands that open chain WS clients (create/info/deploy) keep the event loop
  // alive after finishing; exit explicitly (honoring any failure exit code set
  // by the command). `run` is the exception — it stays.
  if (command !== "run") process.exit(process.exitCode ?? 0);
} catch (e) { fail(e instanceof Error ? e.message : String(e)); }
