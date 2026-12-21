---
prev:
  text: "Testing without a phone"
  link: "/guide/testing"
---

# Configuration reference

Every bot is configured through environment variables. `pca create`, `pca run`,
and `pca deploy` generate the common ones for you; the selected transport reads
its matching settings through its entry point — `bot-core/index.mjs` for the
default Polkadot-app transport, `bot-core/t3ams.mjs` for T3ams. This document
is the full operator reference, plus annotated `bot.env` examples. The
authoritative, always-current lists live in the runtime source; this page
mirrors them, and if it and the code disagree, the code wins.

- **Local runs** (`pca run`): the CLI builds the environment from the bot's
  `~/.pca/bots/<name>/config.json` + `secret.json` and passes it to the process.
- **Deployments** (`pca deploy`): the CLI writes a `bot.env` file (mode 0600) next
  to the compose stack on the server; the container reads it via `env_file`.

`bot.env` holds `BOT_SEED_HEX` - the root seed from which every key derives.
**Whoever has that file is the bot.** It is mode 0600 and gitignored; never
commit or log it. The agent CLI a direct-engine bot spawns is deliberately
*not* given this file. Its child environment is a scrubbed allowlist with the
seed and all secrets removed; see [Private & public bots](/guide/access) for
the security model. A local `secret.json` can also temporarily contain a
refreshable identity-backend session while a Devnet username claim is
incomplete; protect it to the same standard.

---

## Example: direct-engine bot (`claude` / `codex` / `opencode` / `kimi`)

As `pca deploy` generates it (container paths shown):

```sh
# bot.env — mode 0600, gitignored. Holds the signing seed = the identity.

# identity & network
BOT_SEED_HEX=0x2222…            # root mini-secret; wallet/chat/identifier keys derive from it (required)
BOT_NETWORK_PROFILE=devnet      # devnet (default) | paseo | polkadot; keeps matching off-chain services together
BOT_ENDPOINT=wss://people-paseo.rotko.net  # statement-store RPC node it polls & publishes to
BOT_USERNAME=codebot.61         # registered network username (display/search); cosmetic to the transport
BOT_ALLOWED_PEERS=40d4fd…,7015… # peer account hexes allowed to message it. EMPTY = public (anyone)

# brain
BOT_BRAIN=claude                # claude|codex|opencode|kimi (direct CLI) · bridge (external) · echo (test)

# state & workspace (paths inside the container)
BOT_STATE_DIR=/state            # session keys, dedup set, owed-reply journal, bot.pid, and saved peer files. Root-owned; survives restarts
BOT_AI_WORKSPACE=/workspace     # where the agent's tools run; persists across restarts (worktrees under .worktrees/)

# bridge (local HTTP control surface)
BOT_BRIDGE_PORT=8799            # port the bridge listens on
BOT_BRIDGE_TOKEN=Xk3…≥32chars   # shared secret; every bridge request must present it. MANDATORY (process exits without it)

# portable tool policy (direct engines)
BOT_AI_TOOL_CAPABILITIES=       # default: no tools; comma-separated read,write,bash,web,subagents
BOT_AI_TOOL_SCOPE=workspace     # workspace (default) | container
BOT_AI_AGENT_UID=1000           # spawned agent CLI is dropped to this uid — cannot read /state or the seed
BOT_AI_AGENT_GID=1000           # …and this gid (transport stays root solely to hold the seed)

# model policy
BOT_AI_MODEL=claude-sonnet-5    # (optional) pin the model passed to the CLI's own --model flag
BOT_AI_ALLOWED_MODELS=          # /model allowlist: empty = locked; "a,b" = only those switchable
BOT_AI_MODEL_SWITCHING=locked   # locked (default) | open. open = free /model switching; requires a peer allowlist
```

A direct-engine bot authenticates through its mounted OAuth home (`./home`) —
there is no provider key in `bot.env`. The agent CLI is spawned with a scrubbed
environment that strips every secret-shaped variable (including `*_API_KEY`), so
a direct engine cannot be given provider credentials through the environment;
log in the CLI once against the mounted home instead.

## Example: bridge bot (Hermes or OpenClaw)

```sh
BOT_SEED_HEX=0x…
BOT_NETWORK_PROFILE=devnet
BOT_ENDPOINT=wss://people-paseo.rotko.net
BOT_BRAIN=bridge                # hand each message to an external agent framework over the bridge
BOT_ALLOWED_PEERS=40d4fd…,7015…
BOT_USERNAME=hermesbot.01
BOT_STATE_DIR=/state
BOT_BRIDGE_PORT=8799
BOT_BRIDGE_TOKEN=…              # the harness container presents this to drive the bot
# T3ams only, optional: a distinct secret for framework-originated sends with
# no leased inbound turn (for example OpenClaw attached results).
BOT_BRIDGE_PROACTIVE_TOKEN=…
BOT_BRIDGE_HOST=0.0.0.0         # bind beyond loopback so the harness container can reach it (no host ports published)
```

No `BOT_AI_*`: a bridge bot's model, tools, and commands live in the harness.

---

## Deployment profiles

Choose the access model deliberately. Most personal and coding bots should be
private: anyone who can message a bot can spend model quota and direct its
tools. `pca create <name> --owner <address-or-username>` starts with that safer
model.

### Private bot: one or two trusted owners

Use an explicit allowlist and treat the bot like a remote development machine
shared only with those people. This is the practical profile when responsive
agents, workspace edits, model switching, and durable files matter more than
hostile-input resistance.

```sh
# One or two exact Polkadot account ids. Do not leave this empty.
BOT_ALLOWED_PEERS=<peer-hex-1>,<peer-hex-2>

# Trusted owners may select a model in chat. Do not also set
# BOT_AI_ALLOWED_MODELS: an empty value deliberately locks switching.
BOT_AI_MODEL_SWITCHING=open
BOT_AI_TOOL_CAPABILITIES=read,write
BOT_AI_TOOL_SCOPE=workspace
BOT_AI_MAX_CONCURRENT_TURNS=2
BOT_AI_MAX_QUEUED_TURNS=20

# Size durable files to the actual persistent /state volume.
BOT_FILE_MAX_BYTES=104857600
BOT_FILE_MAX_TOTAL_MB=2048
BOT_FILE_MAX_PEER_MB=1024
BOT_FILE_MAX_ENTRIES=4000
BOT_FILE_MAX_PEER_ENTRIES=2000

# Required for production attachment download. File delivery additionally needs
# an active Bulletin allowance for the derived account shown by /health.
BOT_HOP_ALLOWED_NODES=hop.example.org
BOT_HOP_UPLOAD_NODE=wss://hop.example.org
```

`BOT_AI_TOOL_CAPABILITIES=read,write` gives a direct agent the normal file
outcomes; `write` includes `read`. Add `bash` when the bot should run commands;
it includes both file capabilities.

- Workspace scope is the default native file-tool scope. Container scope
  deliberately grants the non-root agent account all of its container-visible
  files, including its OAuth home — the CLI retains that home so it can
  authenticate, and container-scoped native file tools and Bash can access it.
- Workspace scope applies to native file tools; Bash uses the agent process
  boundary in either scope. In a deployment that is the dedicated bot
  container; with `pca run`, it is the local process account.
- Every sender of a public bot can direct the policy the deployer chose.

For a production HOP configuration, pin the download and upload nodes you
trust, and provision its allowance through the appropriate operator flow. Keep
the bridge on loopback for a local run; in a generated framework deployment,
`BOT_BRIDGE_HOST=0.0.0.0` is only reachable on the private Compose network and
no bridge port is published.

### Public bot: deliberately bounded

A public bot has `BOT_ALLOWED_PEERS` unset or empty. It must assume arbitrary
prompts, attachment floods, repeated requests, and attempts to spend model or
storage capacity. Give it one narrow task, a pinned low-cost model, and a
read-only or disposable workspace. Claude, Codex, OpenCode, and Kimi use the same
portable direct-agent tool policy; this example leaves its conservative
no-tools default in place.

```sh
BOT_ALLOWED_PEERS=

# Public bots may expose only a small approved model set.
BOT_AI_MODEL=<pinned-low-cost-model>
BOT_AI_ALLOWED_MODELS=<pinned-low-cost-model>,<second-low-cost-model>
BOT_AI_TOOL_CAPABILITIES=
BOT_AI_TOOL_SCOPE=workspace
# This no-tools profile can answer text but cannot inspect staged file bytes.
# Enable work deliberately with --allowed-tools read,write plus a scope
# appropriate to the bot.
BOT_AI_MAX_CONCURRENT_TURNS=2
BOT_AI_MAX_QUEUED_TURNS=20
BOT_AI_MAX_OUTPUT_BYTES=262144

# Bound durable and temporary attachment storage per sender and globally.
BOT_FILE_MAX_BYTES=10485760
BOT_FILE_MAX_TOTAL_MB=256
BOT_FILE_MAX_PEER_MB=25
BOT_FILE_MAX_ENTRIES=200
BOT_FILE_MAX_PEER_ENTRIES=20
BOT_MEDIA_MAX_BYTES=10485760
BOT_MEDIA_MAX_TOTAL_MB=128
BOT_MEDIA_MAX_CONCURRENT_DOWNLOADS=1
BOT_MEDIA_DOWNLOAD_QUEUE_CAP=20
BOT_MEDIA_MAX_INFLIGHT_BYTES=33554432

# Required before a production bot can download attachment bytes. Use only
# trusted HOP host suffixes.
BOT_HOP_ALLOWED_NODES=<trusted-hop-host>

# Keep outbound HOP file delivery disabled. Named-testnet automatic grants
# intentionally do not apply to public bots; inbound /file put remains
# quota-bounded.
# BOT_HOP_UPLOAD_NODE=
```

For a public **T3ams** direct engine, `2` active turns and `20` queued turns are
runtime defaults when those variables are unset; the explicit values above make
the intended budget visible in deployment configuration. Authenticated `GET /health`
also exposes `direct.queue` for this open direct profile, so an operator can see
active, queued, and configured capacity without exposing it to chat users.

Those HOP settings are for the default transport. A public T3ams bot instead
uses the `BOT_T3AMS_ATTACHMENT_*` and `BOT_T3AMS_MEDIA_*` bounds below, plus an
explicit MIME policy such as `image/*,application/pdf` when broad file support
is not intended. T3ams does not inherit `BOT_HOP_ALLOWED_NODES`; set
`BOT_T3AMS_BULLETIN_RPC=` explicitly empty for metadata-only behavior when the
bot should never fetch or return attachment bytes.

Never mount a valuable host repository, credentials, a Docker socket, or a home
directory into a public bot. Use a dedicated VM or volume with disk quotas, a
low-privilege model account with spending limits, and firewall management ports.
Do not publish the authenticated bridge port. The deploy container and resource
limits help, but they cannot make a sensitive host mount or exposed bridge token
safe.

**Web egress guard (claude brain).** When `web` is granted, each turn gets its
own forward proxy on `127.0.0.1`, and the CLI runs with `HTTPS_PROXY`,
`HTTP_PROXY` and an empty `NO_PROXY`. The proxy resolves the host itself and
connects only to an address it checked. It refuses 127/8, 10/8, 172.16/12,
192.168/16, 169.254/16, 100.64/10, 0/8, multicast, ::1, fc00::/7, fe80::/10,
IPv4-mapped forms of these, the container's own addresses, and the bridge port
on any address. WebSearch runs at the model provider and opens no connection,
so a flag-level `PreToolUse` hook asks the same guard before each search. Both
share `BOT_WEB_TURN_BUDGET` and `BOT_WEB_DAILY_BUDGET`. Log events:
`BOT_WEB_FETCH` (peer, host, port, bytes), `BOT_WEB_SEARCH`, and
`BOT_WEB_BLOCKED` (peer, host or tool, reason: `private-address`,
`own-address`, `bridge-port`, `dns-failed`, `turn-budget`, `daily-budget`).
The model API host (`api.anthropic.com:443`) passes without a count. The guard
does not bound `bash`, and the `codex`, `opencode` and `kimi` brains do not use
it (`BOT_WEB_UNGUARDED`).

**Attachment staging.** A turn's attachments are copied to
`<staging root>/<peer>/<turn>/`, outside the workspace, and only that directory
is granted to the brain. pca deletes it when the turn ends, on success,
failure or `/stop`. In a deployed container, the staging root and each peer
directory are root-owned and mode 0711, so the agent cannot list them.

The dedicated bot container is the concrete isolation boundary. The transport
keeps the chat seed, session state, and bridge token in `/state`, inaccessible to
the non-root agent. Do not mount unrelated host repositories, credentials,
Docker sockets, or home directories into a public bot container.

---

## Reference

Defaults are what the code uses when the variable is unset. "gen" marks the
variables `pca deploy` writes into `bot.env` automatically.

### Identity & network

| Variable | Default | Purpose |
|---|---|---|
| `BOT_TRANSPORT` | `polkadot-app` | `polkadot-app` or `t3ams`. Set by `pca create --transport …`; selects the matching runner. **gen** |
| `BOT_SEED_HEX` | — (required) | Root mini-secret; all keys derive from it. **gen** |
| `BOT_NETWORK_PROFILE` | `devnet` when no custom endpoint is supplied | `devnet`, `paseo`, `polkadot`, or `sandbox`; selects the matching People descriptor, fallback RPCs, identity service, and Bulletin service. Empty means a compatible custom endpoint. `sandbox` is the local sandbox (`pcs up`): no fixed endpoints, `ws://` on loopback, and People-chain reads go to its control API. **gen** |
| `BOT_ENDPOINT` | Products Devnet People wss | Statement-store RPC node to poll and publish to. **gen** |
| `BOT_SANDBOX_URL` | — | With `BOT_NETWORK_PROFILE=sandbox` (required then): the sandbox control API that plays the People chain (identifier keys, username owners). **gen** |
| `BOT_USERNAME` | `""` | Registered network username (display/search only). **gen** |
| `BOT_PEER_IDENTIFIER_KEYS` | `""` | `peerhex=containerhex,…` — pin 65-byte RFC004 identifier-key containers; a cache in front of the People-chain (or sandbox) lookup for fixed fleets. |

Named profiles are deliberately complete rather than aliases for one RPC:

| Profile | People RPC | Identity backend | Bulletin / HOP |
|---|---|---|---|
| `devnet` (default) | `wss://people-paseo.rotko.net` (with the other Products Devnet community RPCs as fallbacks) | `https://polkadot-app.api.polkadotcommunity.foundation` | `wss://bullet.sik.rocks` plus the Products Devnet HOP node set |
| `paseo` | `wss://paseo-people-next-system-rpc.polkadot.io` | `https://identity.parity-prod.parity.io` | `wss://paseo-bulletin-next-rpc.polkadot.io` and the two `paseo-hop-next-*` nodes |
| `polkadot` | `wss://polkadot-people-rpc.polkadot.io` (Dwellir as fallback); DotNS reads on `wss://polkadot-asset-hub-rpc.polkadot.io` | `https://polkadot-app.api.pcf.network` (hard attestation: needs `PCA_IDENTITY_VOUCHER`) | `wss://bulletin-rpc.polkadot.io` and the seven HOP nodes of PCF's production stack (`trinity-stack-polkadot` `model.json`); receive only, no file sending |
| `sandbox` | the daemon's store node (`pcs up`, read at create time) | the daemon's control API | the daemon's HOP node (`ws://` on loopback; saved as `hopUrl`, written as `BOT_HOP_UPLOAD_NODE`/`BOT_HOP_ALLOWED_NODES`; the bot's upload signer is registered for the sandbox's Bulletin allowance) |

Devnet and Paseo registration normally need no environment credential: `pca` obtains a
challenge and proves possession of the bot's `//wallet` key to mint the
refreshable bearer session automatically. Two CLI-only override/fallback
variables are supported; neither is passed to a running or deployed bot:

| Variable | Default | Purpose |
|---|---|---|
| `PCA_IDENTITY_VOUCHER` | — | Single-use, base64-encoded 32-byte enrollment voucher for the selected backend. On `devnet` and `paseo` it is a fallback when automatic client-proof enrollment is refused by a hard attestation gate. On `polkadot` it is required: that service accepts no key proof, so `pca` redeems the voucher directly. One voucher per bot, from the service's operator. `pca` never saves it. |
| `PCA_IDENTITY_TOKEN` | — | Existing identity-backend bearer token for controlled automation; overrides automatic session acquisition. |
| `PCA_METADATA_CACHE_DIR` | `~/.pca/cache/metadata` | Where `pca`, the bot runtime and the sandbox cache each chain's runtime metadata (public, keyed by code hash). The public nodes take up to a minute to serve it; with the cache only the first run after a runtime upgrade pays. |

During Devnet or Paseo registration, `secret.json` temporarily stores the
automatically issued access and refresh tokens so `pca register <name>` can
retry or refresh without minting another session. The session is removed after
the username claim succeeds.

### Access control

| Variable | Default | Purpose |
|---|---|---|
| `BOT_ALLOWED_PEERS` | `""` | Comma-separated peer account hexes allowed to message the bot. **Empty = public** (anyone). Enforced before a message reaches any brain. **gen** |

### Brain

| Variable | Default | Purpose |
|---|---|---|
| `BOT_BRAIN` | `bridge` | `claude`\|`codex`\|`opencode`\|`kimi` (direct CLI), `bridge` (external harness), `echo` (test). **gen** |
| `BOT_ACK_TEXT` | "Connecting you to the agent…" (bridge) | First-contact acknowledgement text, sent next to the accept. Empty (the default for every other brain) sends the accept alone. |
| `BOT_GREET` | `0` | `1` = message allowlisted owners once on startup (proof of life). **gen when --greet-owner** |
| `BOT_GREET_TO` | — | Comma-separated peer account hexes to open a chat with once on startup (open or allowlisted bot; access is unchanged). **gen when --greet** |
| `BOT_GREET_TEXT` | auto | Custom greeting text. |

### State & durability

| Variable | Default | Purpose |
|---|---|---|
| `BOT_STATE_DIR` | (deploy: `/state`) | Persistent state dir: `session-state.json` (session keys, dedup set, owed-reply journal), `bot.pid`. Losing it orphans open conversations. **gen** |
| `BOT_MAX_SESSIONS` | 1000 | Cap on retained peer sessions. |
| `BOT_MAX_PEER_DEVICES` | 32 | Cap on device channels per peer. |
| `BOT_SESSION_IDLE_MS` | 30 days | Idle TTL after which a session is evicted. |
| `BOT_MAX_OWED_REPLIES` | 2000 | Cap on the crash-durable owed-reply backlog. |
| `BOT_MAX_OWED_BYTES` | 16 MB | Byte cap on that backlog. |

For `BOT_TRANSPORT=t3ams`, `BOT_STATE_DIR` is also the private root for
`t3ams-state.json`, the encrypted-media cache, and the durable file vault. The
T3ams runner creates it with mode `0700`; do not share it with the agent
workspace or a host user, and encrypt or otherwise protect backups. A retained
T3ams ingress record can contain an attachment's Bulletin claim capability, so
the directory is sensitive even if no model session has been created.

### HTTP bridge (authenticated control surface)

| Variable | Default | Purpose |
|---|---|---|
| `BOT_BRIDGE_TOKEN` | — (required) | 32+ char shared secret; every request must present it (`Authorization: Bearer` or `x-bridge-token`). Process exits if unset/short. **gen** |
| `BOT_BRIDGE_PROACTIVE_TOKEN` | unset | T3ams bridge mode only: optional, distinct 32+ char outbound capability. An otherwise authenticated unleased `POST /send`, `/react`, or `/typing` must present it in `x-bridge-proactive-token`; it does not replace `BOT_BRIDGE_TOKEN`. |
| `BOT_BRIDGE_PORT` | 8799 | Port the bridge listens on. **gen** |
| `BOT_BRIDGE_HOST` | `127.0.0.1` | Bind address. Deploy sets `0.0.0.0` for harness stacks (compose network only). **gen for bridge** |
| `BOT_BRIDGE_BODY_MAX_BYTES` | 1000000 | Max request body. |
| `BOT_BRIDGE_TEXT_MAX_BYTES` | 128000 | Max `/send` text length. |
| `BOT_BRIDGE_FILE_MAX_BYTES` | `BOT_FILE_MAX_BYTES` | Max raw body accepted by `PUT /files/<chat>/<path>`. |
| `BOT_BRIDGE_LEASE_MS` | 300000 | Inbound-delivery lease duration (at-least-once handoff). |
| `BOT_BRIDGE_WAITER_CAP` | 100 | Max concurrent long-poll waiters. |
| `BOT_BRIDGE_DELIVERY_BATCH_CAP` | 32 | Max messages leased per `/inbound`. |
| `BOT_INBOUND_CAP` | 1000 | Bridge inbound queue depth. |

### Direct engine — model & reasoning

| Variable | Default | Purpose |
|---|---|---|
| `BOT_AI_MODEL` | `""` | Pin the model passed to the CLI's own model flag (opencode: a `provider/model` slug; kimi: a `config.toml` model alias). **gen when --model** |
| `BOT_AI_ALLOWED_MODELS` | `""` | `/model` allowlist. Empty = switching locked; `a,b` = only those. Always wins over `BOT_AI_MODEL_SWITCHING`. **gen (direct)** |
| `BOT_AI_MODEL_SWITCHING` | `locked` | `locked` \| `open`. `open` allows free `/model` switching but **requires a peer allowlist** (public bots must use an approved set instead; the process refuses `open` + public). **gen (direct)** |
| `BOT_AI_REASONING` | `""` | Default reasoning effort; `/reasoning` overrides per peer and is validated against the engine's levels — claude `--effort low\|medium\|high\|xhigh\|max`, codex `-c model_reasoning_effort=…`, opencode and kimi none. |
| `BOT_AI_CONTEXT` | `1` | `0` disables PCA's generated runtime-facts block for debugging. An operator-owned direct-engine `PERSONA.md` remains active. |
| `PCA_NO_UPDATE_CHECK` | unset | `1` stops `pca --version` and `pca status` from asking the npm registry whether a newer release exists (also skipped when `CI` is set). The note exists because npm's `min-release-age` cool-down silently installs an older version than `latest`. |

### Direct engine — tools, sandboxing & limits

| Variable | Default | Purpose |
|---|---|---|
| `BOT_AI_TOOL_CAPABILITIES` | `""` | Comma-separated portable direct-agent outcomes: `read`, `write`, `bash`, `web`, `subagents`. Empty disables tools; `write` includes `read`, and `bash` includes both. A public bot uses `read,web` only: never `write` or `bash`. **gen (run/deploy)** |
| `BOT_AI_TOOL_SCOPE` | `workspace` | `workspace` scopes native file tools to the current project and staged attachments. `container` deliberately grants native file tools all files visible to the non-root agent account. Bash uses the agent process boundary in either scope. **gen (run/deploy)** |
| `BOT_WEB_TURN_BUDGET` | 10 | `claude` brain with `web`: the most web fetches plus WebSearch calls in one turn. The next one is refused and logged as `BOT_WEB_BLOCKED` (`turn-budget`). |
| `BOT_WEB_DAILY_BUDGET` | 50 | `claude` brain with `web`: the most web fetches plus WebSearch calls for one peer in one UTC day, across turns (`daily-budget`). Kept in memory; a restart resets it. |
| `BOT_AI_AGENT_UID` / `BOT_AI_AGENT_GID` | unset | Drop the spawned agent to this uid/gid so it can't read `/state` or the seed. **gen (deploy: 1000)** |
| `BOT_AI_IDLE_TIMEOUT_MS` | 600000 | Kill a turn that has emitted nothing for this long (wedge backstop). |
| `BOT_AI_MAX_MS` | 3600000 | Hard per-turn wall-clock cap. |
| `BOT_AI_MAX_CONCURRENT_TURNS` | 4; public T3ams direct: 2 | Global cap on simultaneously-running agent turns. An explicit value always overrides the T3ams profile default. |
| `BOT_AI_MAX_QUEUED_TURNS` | 100; public T3ams direct: 20 | Global cap on queued turns before backpressure. An explicit value always overrides the T3ams profile default. |
| `BOT_AI_MAX_OUTPUT_BYTES` | 1000000 | Cap on captured agent output per turn. |
| `BOT_AI_CMD` / `BOT_AI_ARGS` | unset | Escape hatch: a custom CLI speaking claude-shaped stream-json (`BOT_AI_ARGS` is a JSON array; `__PROMPT__` is substituted). |

Each turn's token/cost usage from the CLI's result event is logged as
`BOT_AI_USAGE` and tallied in-memory for the `/usage` command.

Workspace scopes native file tools to the selected project and staged
attachments; Bash uses the agent process boundary in either scope. Container
scope deliberately exposes all files visible to the non-root agent account,
including its OAuth home. For `pca deploy`, the agent process is in the dedicated
bot container. For local `pca run`, Bash uses the local process account, so treat
it as a trusted-machine tool. Exact engine behavior varies, so use the deploy
report to inspect the generated command.

`pca run` and `pca deploy` both select a tool policy explicitly, so make it
part of the command or release script — omitting `--allowed-tools`
intentionally returns a direct bot to the no-tools default.

| Deploy selection | Effective capability |
|---|---|
| `--allowed-tools read` | inspect staged/workspace files |
| `--allowed-tools read,write` | normal file outcomes (`write` includes `read`) |
| `--allowed-tools read,write,bash` | files plus command execution |
| `--allowed-tools read,web` | **the public-bot profile:** read-only workspace and own staged attachments, plus web search/fetch through the egress guard (claude) |
| `--allowed-tools read,write,bash,web` | files, commands and web; `bash` makes egress unbounded. Never for a public bot |
| `--tool-scope workspace` | native file tools confined to the selected project and staged attachments |
| `--tool-scope container` | native file tools see everything the non-root agent account can |
| *(no tool flag)* | no-tools default, workspace scope |

The dedicated bot container is the concrete isolation boundary. The transport
keeps the chat seed, session state, and bridge token in `/state`, inaccessible to
the non-root agent. Do not mount unrelated host repositories, credentials,
Docker sockets, or home directories into a bot container.

### Direct engine — projects & workspace

| Variable | Default | Purpose |
|---|---|---|
| `BOT_AI_WORKSPACE` | `BOT_STATE_DIR/workspace` (deploy: `/workspace`) | Non-secret directory the agent works in, separate from state. A direct bot's operator-owned `PERSONA.md` lives here; PCA creates its commented template once and never overwrites it. **gen (direct)** |
| `BOT_AI_PROJECTS` | unset | JSON `{alias: dir}`. `/project <alias>[@branch]` then picks the turn cwd; branches get isolated git worktrees under `BOT_AI_WORKSPACE/.worktrees`. Set via `pca project`. |
| `BOT_AI_WORKTREES_DIR` | `BOT_AI_WORKSPACE/.worktrees` | Override the worktree root. |

For Codex, OpenCode, and Kimi, PCA normally owns a generated `AGENTS.md` in
the active workspace and identifies it with
`<!-- generated by pca: operator context -->`. An unmarked operator file is
never replaced: PCA writes `.pca/OPERATOR-CONTEXT.md`, logs
`BOT_AI_CONTEXT_FILE_SKIPPED`, and uses a first-prompt fallback for each fresh
session. Claude delivers the same facts through its system-prompt option.

### Bot info (`botinfo.json`)

Spec 0008 bot info: the name, description, greeting and command menu that a
chat client shows for the bot. The file is `botinfo.json` in
`BOT_AI_WORKSPACE`, next to `PERSONA.md`. It is operator-owned: `pca create`
and `pca run` write it once with defaults, and never overwrite it. The bot
reads it for each send (on request accept and on `/start`), so an edit needs
no restart. See [the protocol page](../explanation/protocol.md#bot-info-spec-0008).

The seeded file for a direct-engine or bridge bot named `guide`:

```json
{
  "kind": 1,
  "name": "guide",
  "description": "A bot on Polkadot",
  "greeting": "Hello!",
  "commands": [
    { "name": "help", "description": "list these commands" },
    { "name": "reset", "description": "start a fresh session (forget our conversation so far)" },
    { "name": "stop", "description": "stop what I'm currently working on" },
    { "name": "model", "description": "show the active model" },
    { "name": "file", "description": "save, retrieve, list, or remove durable files" },
    { "name": "usage", "description": "show tokens and cost spent on this chat since my last restart" },
    { "name": "ping", "description": "check the bot is alive" }
  ]
}
```

| Field | Default | Rule |
|---|---|---|
| `kind` | `1` for `claude`, `codex`, `opencode`, `kimi`, `bridge`; `0` for `echo` | `0` bot, `1` agent (an AI acting for a person), `2` person-operated service |
| `name` | the bot name | 1 to 40 characters |
| `description` | `A bot on Polkadot` | up to 280 characters; clients show it under the name |
| `greeting` | `Hello!` | up to 280 characters; clients show it once; the bot also sends it as a text on `/start` |
| `commands` | the chat command catalog (the `/help` list); `[]` for `echo` | up to 32 of `{ "name", "description" }`; a name has 1 to 32 characters, no `/`, no spaces; a description up to 80 characters. Add the bot's own commands here. |
| `balance` | none | optional (spec 0008 v2): where a client reads "your balance with this bot". An object `{ "chainId", "contract", "selector", "decimals", "unit", "perReply", "label" }`: `chainId` is the genesis hash (0x + 64 hex), `contract` 0x + 40 hex, `selector` 0x + 8 hex (a view that takes the caller's address, such as `balanceOf(address)` = `0x70a08231`), `decimals` 0 to 255, `unit` 1 to 16 characters, `perReply` a decimal string in the same units as the returned value or `null`, `label` 1 to 40 characters. An unknown key is an error. The spec 0008 v3 `pending` is not a file key: a meter bot sets it on each send. |

- A missing field takes its default; a missing file means all defaults.
- An unknown field (a typo such as `greting`) or a value over a limit makes
  the file invalid: the bot logs `BOT_BOTINFO_INVALID` and sends no bot info.
- There is no `version` field. The bot keeps `{ hash, version }` in
  `botinfo.state.json` next to the file and adds 1 when the content changes.
  Do not edit that file.
- The commands the bot lists do not change what it answers. List a command
  only if the brain handles it.
- `pca deploy` does not upload `botinfo.json`. A deployed bot reads the file
  in its remote workspace, and uses the defaults when there is none.
- A direct engine with the `write` tool can edit files in its workspace,
  `botinfo.json` included.

### Transactions: meter, faucet and coin flip (spec 0007)

Both features are off unless their variables are set. See
[protocol: Transactions](../explanation/protocol.md#transactions-spec-0007).

| Variable | Default | Purpose |
|---|---|---|
| `BOT_METER_CONTRACT` | unset | 0x address (20 bytes) of a deployed Meter contract (`contracts/meter/`). With `BOT_METER_CHAIN`, turns on pay-as-you-go replies. The bot's wallet account must be the contract's operator and must hold funds for fees. Direct brains only (not `bridge`). |
| `BOT_METER_CHAIN` | unset | wss endpoint(s) of the chain that holds the contract, comma-separated (fallbacks after the first), e.g. `wss://asset-hub-paseo-rpc.n.dwellir.com,wss://sys.turboflakes.io/asset-hub-paseo`. |
| `BOT_METER_PRICE` | `1000000000` | Price of one reply in plancks (default 0.1 PAS). |
| `BOT_METER_BATCH_REPLIES` | `5` | Charge a user's pending debit in one extrinsic when this many metered replies are pending (1 = one charge per reply). |
| `BOT_METER_BATCH_MS` | `600000` | Charge a user's pending debit this long after the first pending reply (default 10 min), whatever the count. The bot also charges every pending debit on SIGINT/SIGTERM and before it refuses a reply. |
| `BOT_FAUCET_KEY` | unset | Turns on `/drip`. A derivation path of the **public** Substrate dev phrase (`bottom drive obey lake curtain smoke basket hold race lonely fit walk`), e.g. `//Alice`. Only dev-phrase accounts are acceptable: the value can never be a phrase or a seed, because anyone can ask a public faucet for funds. |
| `BOT_FAUCET_AMOUNT` (and `BOT_FAUCET_COOLDOWN_MS`, default 0 = no per-account cooldown) | `10000000000` | Plancks sent per drip (default 1 PAS). |
| `BOT_FAUCET_CHAIN` | devnet Asset Hub | wss endpoint(s) for the faucet transfers, comma-separated. |
| `BOT_FLIP_CONTRACT` | unset | 0x address (20 bytes) of a deployed Flip contract (`contracts/flip/`). Turns on the coin flip: every message is answered with a "Stake 0.5 PAS" `tx` button, and settlements are posted to both players as references. Use the `echo` brain; no brain turn runs. The bot signs nothing, so its wallet needs no funds. |
| `BOT_FLIP_CHAIN` | devnet Asset Hub | wss endpoint(s) of the chain that holds the Flip contract, comma-separated. |
| `BOT_DAO_CONTRACT` | unset | 0x address (20 bytes) of a deployed Dao contract (`contracts/dao/`; devnet Asset Hub: `0x073f0e29750b26286befd15619d24ee77e014d87`). Turns on DAO chat in v2 groups where the bot is an admin: `/propose <title> \| <amount> PAS to <username>` and `/proposals`. The bot signs `setMembers` and `propose`, so its wallet needs funds on the chain (the live proof spent 0.032 PAS for the account mapping, three members and one proposal). With the `echo` brain, other group messages get no answer. The bot refuses a `/propose` whose recipient's account has no Revive mapping (the payment would go to an address the person cannot reach) or whose amount is more than the group's treasury (see below). |
| `BOT_DAO_CHAIN` | devnet Asset Hub | wss endpoint(s) of the chain that holds the Dao contract, comma-separated. |
| `BOT_DAO_VOTING_SECS` | `86400` | Voting period of a new proposal, 30 s to 30 days. |
| `BOT_COLOR_SWATCH` | unset | `1` turns on colour swatches (the pcdcolor demo bot). In a DM, a message with a hex code (`#RRGGBB`, `#RGB`, or a bare 6-digit word that mixes digits and letters such as `ff8800`) is answered with a 512×512 PNG swatch, caption `#RRGGBB — <CSS name if known>`, and no brain turn. A PNG image (8-bit RGB or RGBA) or a JPEG image (decoded by `jpeg-js`) is answered with a swatch of its dominant colour, caption `Dominant #RRGGBB · average #RRGGBB`; other formats get a text reply. A brain answer that contains a hex code goes out as a swatch whose caption is `#RRGGBB — <the answer's **bold** name>` and the rest of the answer. The swatch is a spec 0012 attachment on Bulletin (one message; on devnet the bot needs `BOT_BULLETIN_AUTHORIZER=//Eve`); without Bulletin the caption goes out as text. Group turns are unchanged. |

#### DAO treasury: `fund()`

Execution pays from the group's treasury on the Dao contract, not from the
bot's wallet. Nobody fills it automatically:

1. Get the group key: `keccak256(<group id>)` (`daoGroupKey` in
   `bot-core/lib/revive-chain.mjs`).
2. Any account calls `fund(groupKey)` (selector `0xbf14c119`) with a value
   in PAS. The contract emits `Funded(groupId, from, amount)`.
3. `treasury(groupKey)` returns the balance. The bot reads it on each
   `/propose` and refuses an amount above it with the balance in the reply.

Vote stakes never go into the treasury. A recipient must have a Revive
mapping before a proposal to them: any contract call maps the account (for
example one message to the Meter bot). See the contract spec,
`docs/spec/contracts/dao.md` in polkadot-chat-desktop.

#### The `pcddao` demo persona

A group admin bot for DAO chat. Brain: `echo` (the DAO commands never reach
a brain, and `echo` stays quiet in the group). Environment:
`BOT_DAO_CONTRACT=0x073f0e29750b26286befd15619d24ee77e014d87` (devnet Asset
Hub); fund the bot's wallet (about 0.05 PAS covers the mapping, the member
list and a few proposals). Add the bot to a v2 group as an admin.

`workspace/PERSONA.md`:

```md
You are pcddao, the treasury clerk of a group chat. You run proposals on the
Dao contract. A member types /propose <title> | <amount> PAS to <username>;
you post the proposal with Vote yes and Vote no buttons and pin it. Members
stake 0.1 PAS to vote and get the stake back after the vote. When the vote
closes you post the result; anyone can press Execute on a passed proposal.
You never sign for a member. Be short and exact about amounts.
```

`workspace/botinfo.json`:

```json
{
  "kind": 0,
  "name": "pcddao",
  "description": "Group treasury votes on Polkadot: propose a payment, members stake to vote, anyone executes a passed proposal.",
  "greeting": "Add me to a group as an admin. Fund the group treasury, then type /propose <title> | <amount> PAS to <username>.",
  "commands": [
    { "name": "propose", "description": "<title> | <amount> PAS to <username>: propose a payment" },
    { "name": "proposals", "description": "list the open and passed proposals" },
    { "name": "help", "description": "list these commands" }
  ]
}
```

`/help` is answered by a direct engine (`claude`, `codex`, `opencode`,
`kimi`), not by `echo`. With `echo`, remove the `help` line (a listed command
must be one the bot answers).

The meter, faucet, coin flip and DAO use the chain's metadata directly (papi's
unsafe API), so no descriptors are generated for the chain. The meter's Top
up button and the coin flip's Stake button expire 10 minutes after they are
sent.

The `pcdmeter` hint, for example:

```json
"balance": {
  "chainId": "0xd6eec26135305a8ad257a20d003357284c8aa03d0bdb2b357ab0a22371e11ef2",
  "contract": "0x30b0c001431a1addb8c11a060ada4d6a7033cf21",
  "selector": "0x70a08231",
  "decimals": 18,
  "unit": "PAS",
  "perReply": "100000000000000000",
  "label": "with Meter"
}
```

### Replies & live replies

| Variable | Default | Purpose |
|---|---|---|
| `BOT_REPLY_CHUNK_BYTES` | 4000 | Long answers are split into parts ≤ this many UTF-8 bytes (paragraph/code-fence aware). |
| `BOT_THINKING_TEXT` | "🤔 One moment — thinking…" | Placeholder text; empty disables it. |
| `BOT_THINKING_AFTER_MS` | 5000 | Post the placeholder if no reply within this delay. While the `botinfo` or the `typing` extension is on (`botinfo` is on by default), the client shows its own "working" state, so the delay is at least 20000 and the first frame is the progress status instead of `BOT_THINKING_TEXT` (spec 0005). |
| `BOT_LIVE_EDIT_MIN_MS` / `BOT_LIVE_EDIT_MAX_MS` | 3000 / 15000 | Live-edit throttle (escalating). |
| `BOT_LIVE_HEARTBEAT_MS` | 5000 | Typing refresh and elapsed-clock frame cadence; stays below the T3ams client's 6-second typing expiry. |
| `BOT_LIVE_ACK_TIMEOUT_MS` | 60000 | Give up gating edits on the peer's ACK after this. |
| `BOT_LIVE_FINAL_ACK_WAIT_MS` | 10000 | Wait for the placeholder ACK before finalizing. |
| `BOT_LIVE_PROGRESS` | `1` | `0` = placeholder and terminal status line only (no per-tool progress frames). |
| `BOT_LIVE_TTL_MS` | 600000 | A placeholder never finalized resolves to a timeout note. |
| `BOT_LIVE_TIMEOUT_TEXT` | auto | That timeout note's text. |
| `BOT_COMPACTION_LOST_TEXT` | auto | The note sent to a peer when a compacted-messages entry (RFC 0002) cannot be loaded within 24 h. |
| `BOT_GROUP_FULL_TEXT` | a short notice naming the group | The DM the group's owner and admins get when the account's statement allowance is full of direct chats and the node refuses group statements (at most once per group every 6 h). `{group}` is replaced by the group's name. |
| `BOT_OUTBOUND_ACK_GRACE_MS` | 60000 | How long an un-ACKed statement holds the channel slot before a queued one takes over. |
| `BOT_PROTOCOL_EXTENSIONS` | all but `typing` | Protocol extensions the bot may send; each goes only to a peer whose every device listed its kind in `capabilities` (spec 0013): `deleted` (RFC-0003), `buttons` (spec 0006), `typing` and `seen` (spec 0005), `botinfo` (spec 0008), `txref` (spec 0007 transaction references), `groups` (spec 0009 fan-out groups; off = every group kind is ignored). Unset = every one except `typing` (a bot does not send typing: each signal is one Statement Store submission, and the client shows a local "working" state for a known bot); `none` = none, and the bot sends no capabilities (a baseline client, as a phone); a comma list = only those named (the only way to turn `typing` on). With `buttons` off, or to a peer that did not list buttons, buttons go out as a numbered text list. Receiving every extension is always on. |
| `BOT_LOG_LEVEL` | unset | `debug` also prints debug events (`BOT_RECEIVED_TYPING`, `BOT_RECEIVED_SEEN`), marked `level: "debug"`. |

T3ams uses the same placeholder, progress, final-wait, timeout, and chunk
settings. Unlike the default transport, it has native typing, edit, and reaction
operations, so every placeholder, live edit, typing signal, and reaction is a
Statement Store publish. Keep `BOT_LIVE_EDIT_MIN_MS` conservative for the
available allowance and submit queue. `BOT_LIVE_ACK_TIMEOUT_MS` is not used by
the T3ams runner because its edit protocol does not use the default transport's
peer-ACK gate.

### Attachments (HOP)

| Variable | Default | Purpose |
|---|---|---|
| `BOT_HOP_ALLOWED_NODES` | `""` | Comma-separated trusted host suffixes. **Required for production downloads** (empty rejects all in prod). |
| `BOT_MEDIA_MAX_BYTES` | 32 MB | Max single attachment size. |
| `BOT_MEDIA_MAX_TOTAL_MB` | 512 | Media-store total cap. |
| `BOT_MEDIA_TTL_HOURS` | 48 | Downloaded-blob TTL. |
| `BOT_MEDIA_MAX_CONCURRENT_DOWNLOADS` | 2 | Concurrent HOP downloads. |
| `BOT_MEDIA_DOWNLOAD_QUEUE_CAP` | 100 | Download queue depth. |
| `BOT_MEDIA_MAX_INFLIGHT_BYTES` | max(2 x single-file cap + 4 MiB, 64 MiB) | Reserved in-memory budget across attachment downloads. |
| `BOT_HOP_TIMEOUT_MS` | 120000 | Per-download deadline floor. The deadline and each claim's timeout grow with the bytes at 16 KB/s (a 2 MB entry gets 125 s); `HOP_DOWNLOADED` logs the effective rate. |
| `BOT_HOP_RPC_FRAME_MAX_BYTES` | 4.5 MB | Max HOP RPC frame. |
| `BOT_HOP_ALLOW_INSECURE` | `0` | Tests only: permit `ws://` and IP-literal hosts. The `sandbox` profile permits them by itself (its HOP node is on loopback). |
| `BOT_HOP_UPLOAD_NODE` | `""` | Operator-pinned HOP endpoint for returning files. It must match `BOT_HOP_ALLOWED_NODES` in production and needs an active Bulletin allowance. |
| `BOT_HOP_UPLOAD_TIMEOUT_MS` | 120000 | Whole-upload deadline. |

### Attachments (Bulletin, spec 0012)

Kind-250 attachments are on by default on the `devnet` and `paseo` profiles
(the profile's Bulletin node and gateway); the `sandbox` profile has none
unless `BOT_BULLETIN_ENDPOINT` is set. Downloads share the HOP limits above
(`BOT_MEDIA_*`). See [Files & storage](/guide/files#bulletin-attachments-spec-0012).

| Variable | Default | Purpose |
|---|---|---|
| `BOT_BULLETIN_ENDPOINT` | the profile's Bulletin node | Bulletin RPC node for stores and `bitswap_v1_get`. Its genesis must match the profile. |
| `BOT_BULLETIN_GATEWAY` | the profile's IPFS gateway | HTTPS prefix ending in `/ipfs/`; the last fetch source. |
| `BOT_BULLETIN_AUTHORIZER` | `""` | Named testnets only: a public dev key path (for example `//Eve`) that grants the bot's `//allowance//bulletin//chat` account when its authorization runs short. Refused on any other chain. |
| `BOT_BULLETIN_BUDGET_MB` | 64 | Uploaded ciphertext per UTC day (ledger in `BOT_STATE_DIR/bulletin-budget.json`). |
| `BOT_BULLETIN_BUDGET_TXS` | 100 | Bulletin store transactions per UTC day. |

### Durable files

`/file put <path>` saves exactly one same-message attachment in the sender's
private vault. `/file ls`, `/file info`, `/file rm`, and `/file get` use that
same peer namespace. The authenticated bridge can manage the same vault with
`GET/PUT/DELETE /files/<chat_id>[/<path>]`; `POST /send` accepts only its
`file_path`, never an arbitrary host path.

| Variable | Default | Purpose |
|---|---|---|
| `BOT_FILE_MAX_BYTES` | 50 MB | Largest individual durable file. |
| `BOT_FILE_MAX_TOTAL_MB` | 1024 | Global durable-vault capacity. |
| `BOT_FILE_MAX_ENTRIES` | 2000 | Global durable-vault entry cap. |
| `BOT_FILE_MAX_PEER_MB` | min(256 MB, global cap), raised to the file cap if needed | Capacity available to one chat peer. |
| `BOT_FILE_MAX_PEER_ENTRIES` | min(500, global cap) | Entry cap for one chat peer. |

Outbound `/file get` and bridge `file_path` delivery use HOP (`hop_submit`)
with the derived `//allowance//bulletin//chat` signer. The deployed
`BOT_SEED_HEX` can derive and use that account, but it cannot safely mint a
production allowance: the People-chain claim requires the original
mnemonic-derived Bandersnatch person proof and a live `AsResources`
transaction extension. Keep that proof off the VPS. `/health` reports the
allowance account and whether an upload node is configured.

### Named-testnet file delivery

For a private bot on Products Devnet (the default), `pca` automatically writes:

```sh
BOT_HOP_UPLOAD_NODE=wss://bullet.sik.rocks
BOT_HOP_ALLOWED_NODES=bullet.sik.rocks,bulletin-paseo.tservices.es,bullet.tunastaking.eu
```

The explicit `--network paseo` profile writes the Paseo settings
instead:

```sh
BOT_HOP_UPLOAD_NODE=wss://paseo-hop-next-0.polkadot.io
BOT_HOP_ALLOWED_NODES=paseo-hop-next-0.polkadot.io,paseo-hop-next-1.polkadot.io
```

On a successful normal `pca create`, `pca register`, or non-dry-run `pca deploy`,
the local CLI asks the selected profile's public Bulletin testnet faucet to
provision the derived account. It leaves sufficient capacity alone, refreshes
an allowance near expiry, and requests a bounded allocation only when capacity
is missing or low. No Console visit is needed for normal onboarding, and the
action never sends the bot mnemonic or a production person proof to the faucet.
The derived SS58 account shown by `pca info <bot>` is the target, not the bot's
main chat wallet, and faucet availability and quota remain testnet operator
policy.

Use `pca storage <bot> status` to inspect the result. Run `grant` only if the
status says capacity is missing, low, or expired. Each attempt writes a local
recovery-guard marker, keyed to the derived allowance account, immediately
before a transaction is submitted; a timeout or interruption leaves the marker
in place permanently, blocking another grant so an allocation with an unknown
effective state cannot consume a second finite allowance. Wait for any pending
transaction, then run `status` and `pca storage <bot> recover`. `recover --yes`
clears only that guard after you know the old transaction cannot finalize; it
does not submit a faucet transaction, so run `grant` separately if needed.

The [Bulletin Console Faucet](https://paritytech.github.io/polkadot-bulletin-chain/authorizations?tab=faucet)
is an operational fallback, not a normal onboarding step. After using it, check
`status` and run `recover` if a local guard remains. Public bots and
arbitrary `wss://` endpoints are intentionally excluded from automatic
provisioning. Production allocation remains an explicit local operator flow.

### T3ams transport setup

You need Node.js 22+ and a selected brain (`--brain echo` works for a pure
transport check). Create a T3ams bot with `pca create <name> --transport t3ams`
(the flag writes `BOT_TRANSPORT=t3ams`).

#### The local BCTS SDK

The runner needs the local T3ams BCTS SDK (`@t3ams/bcts`) in
`bot-core/node_modules`; it is deliberately loaded only by the T3ams runner, so
ordinary bots do not need it. The package is **not published on public npm** —
do not run `npm install @t3ams/bcts`. Install it from a T3ams SPA checkout with
one command:

```sh
pca t3ams setup <path-to-t3ams-spa>
```

This builds `packages/bcts` inside the checkout, packs it, installs the tarball
into `bot-core` with `--no-save` (deliberate: it avoids recording a dependency
npm cannot retrieve from the public registry), and verifies the SDK imports.
Keep `bot-core/node_modules/@t3ams/bcts` present when running `pca deploy` —
deployment uploads that local dependency with the transport. Re-run the command
when the local BCTS source changes (then redeploy) and after `npm ci` in
`bot-core`.

For a local development run only, `BOT_T3AMS_BCTS_MODULE` can point at an
importable ESM build instead. A remote deployment must package the SDK with
`bot-core`, not point at an arbitrary path on the deployer's machine.

T3ams supports DMs and workspace channels, including threads, live replies,
media, and files. Native ad-hoc T3ams groups are not supported yet; use a
workspace channel for a shared bot conversation.

#### Signing-key pins

Private T3ams bots accept a person's first contact only against a verified
signing-key pin. The pin is required because an account-derived T3ams XID does
not cryptographically prove ownership of a device's Ed25519 signing key, and
current T3ams account discovery has no global account-to-device-key resolver.
The pin value is the hex encoding of that identity's
`signingPublicKey.taggedCborData()`. Do not learn or rotate a private pin from
a chat message or invitation.

A pin can be established two ways:

- **Deferred (default):** create the bot without `--t3ams-peer-key`. The
  transport parks an unpinned allowlisted account's first contact (their DM
  request, or the accept answering the bot's `--greet-owner`) — nothing from that
  account is accepted or answered — and logs `T3AMS_TRUST_PENDING` with the
  presented key. `pca trust <bot>` lists the
  parked keys; compare one against the key shown in the account holder's own
  T3ams app (a separate trusted channel, not the chat itself), then approve it
  with `pca trust <bot> <owner> <key>`. The approval writes the pin to the
  bot's mode-0600 `config.json`; on the next start the parked handshake
  replays and the pairing completes. Parked state is bounded (only allowlisted
  accounts park; a few keys per account) and survives restarts.
- **Up front:** record a key you have already verified out of band with
  `--t3ams-peer-key` at create time; first contact then needs no approval
  step.

If a person rotates their T3ams signing device, verify the replacement key out
of band, update `t3amsTrustedSigningKeys` in the bot's mode-0600
`config.json`, and restart or redeploy the bot. Private bots intentionally
reject silent rekeys.

#### Public admission

Use `--public` only when deliberately exposing the selected AI brain to
arbitrary senders. Public bots do not auto-accept workspace invitations by
default; pass `--t3ams-auto-accept-workspaces` only when enrollment by
arbitrary public senders is intended, and `--t3ams-no-auto-accept-workspaces`
to disable automatic enrollment even for an allowlisted bot. A deliberately
public bot uses first-contact TOFU only after that explicit enrollment opt-in.

Public admission state is bounded by default: 128 remembered DM peers, eight
workspaces, 32 new DM pairings per hour, and four new workspace enrollments
per hour. Fresh public entries are not evicted; inactive entries become
eligible after the one-hour admission window. Keep the defaults unless a
capacity review supports changing them.

| Variable | Default | Purpose |
|---|---|---|
| `BOT_T3AMS_BCTS_MODULE` | `@t3ams/bcts` | SDK module to import. A custom path is for a local development run only. |
| `BOT_T3AMS_DISPLAY_NAME` | registered username | Name shown in T3ams. |
| `BOT_T3AMS_TRUSTED_SIGNING_KEYS` | `{}` | JSON map of allowlisted account IDs to verified tagged-CBOR signing public keys. An allowlisted account without one has its first contact parked for `pca trust` approval. |
| `BOT_T3AMS_AUTO_ACCEPT_WORKSPACES` | private: `1`; public: `0` | Whether valid workspace invitations are accepted automatically. Enable it for a public bot only after a capacity review. |
| `BOT_T3AMS_PUBLIC_PEER_CAP` | 128 | Remembered public DM peers. |
| `BOT_T3AMS_PUBLIC_WORKSPACE_CAP` | 8 | Remembered public workspaces. |
| `BOT_T3AMS_PUBLIC_PEER_ADMISSIONS_PER_HOUR` | 32 | New public DM pairings admitted per hour. |
| `BOT_T3AMS_PUBLIC_WORKSPACE_ADMISSIONS_PER_HOUR` | 4 | New public workspace enrollments admitted per hour. |
| `BOT_T3AMS_KNOWN_CHAT_CAP` | public TOFU: `BOT_T3AMS_PUBLIC_PEER_CAP`; otherwise 500 | Bound on persisted known chats and native-agent session state. Active durable ingress items are protected until they finish. |
| `BOT_T3AMS_TOPIC_NAMESPACE` | `""` (unscoped) | Statement-store topic namespace, saved by `pca create --t3ams-namespace <ns>` and emitted by `pca run`/`pca deploy`. It MUST match the T3ams app deployment your peers use (the app derives it from its host: `app.example.dot` → `app`; check Settings → Debug → topic context). A mismatch makes the bot deaf: peers' handshakes land on topics it never watches. |

### T3ams media and file vault

T3ams has a separate encrypted Bulletin/HOP path. It does **not** inherit the
default transport's `BOT_HOP_ALLOWED_NODES`, `BOT_HOP_UPLOAD_NODE`, or
`BOT_MEDIA_*` settings. A T3ams attachment contains an encrypted `hop:`
capability, never a generic web URL; the transport keeps its claim ticket
private — it is never returned in a bridge item or logged — and exposes only an
opaque bridge media handle.

| Variable | Default | Purpose |
|---|---|---|
| `BOT_T3AMS_ATTACHMENT_MAX_BYTES` | 25 MiB | Per-attachment maximum. It may be narrowed but not raised above 25 MiB. |
| `BOT_T3AMS_ATTACHMENT_MAX_COUNT` | 8 | Maximum attachments accepted from one rich-text message. Set `0` to reject them; 16 is the hard cap. |
| `BOT_T3AMS_AGENT_OUTPUT_MAX_ARTIFACTS` | `BOT_T3AMS_ATTACHMENT_MAX_COUNT` | Maximum top-level regular files a direct Claude/Codex/OpenCode turn may return through `PCA_OUTPUT_DIR`. Set `0` to disable generated-file delivery; 16 is the hard cap. |
| `BOT_T3AMS_AGENT_OUTPUT_MAX_TOTAL_BYTES` | min(64 MiB, count × attachment cap), at least one attachment cap | Cumulative byte budget for all generated files from one direct turn; 512 MiB is the hard cap. |
| `BOT_T3AMS_AGENT_OUTBOX_MAX_ENTRIES` | min(1024, max(16, `128 ×` artifact count)) | Global count cap for private generated-file snapshots waiting for upload. |
| `BOT_T3AMS_AGENT_OUTBOX_MAX_BYTES` | max(per-turn artifact cap, min(512 MiB, `8 ×` per-turn cap)) | Global byte cap for generated-file snapshots waiting for upload (up to 4 GiB). |
| `BOT_T3AMS_REPLY_OUTBOX_MAX_ENTRIES` | 128 | Global cap for incomplete durable direct-agent final replies. |
| `BOT_T3AMS_REPLY_OUTBOX_MAX_BYTES` | max(one reply, min(128 MiB, `32 ×` one reply)) | Global serialized-byte cap for incomplete durable direct-agent final replies (up to 4 GiB). |
| `BOT_T3AMS_ATTACHMENT_MAX_DURATION_MS` | 604800000 (7 days) | Maximum declared audio/video duration accepted as attachment metadata. Set `0` to permit only a zero duration; 31 days is the hard cap. |
| `BOT_T3AMS_ATTACHMENT_MIME_TYPES` | `*/*` | Comma-separated admission policy. Exact MIME types (for example `image/png`) and `type/*` patterns (for example `image/*`) narrow the broad default. |
| `BOT_T3AMS_BULLETIN_RPC` | Selected named profile (`wss://bullet.sik.rocks` on default Devnet) | Trusted T3ams Bulletin RPC for encrypted downloads and uploads. `--network paseo` selects `wss://paseo-bulletin-next-rpc.polkadot.io`; set explicitly empty for metadata-only mode. |
| `BOT_T3AMS_HOP_ALLOW_INSECURE` | `0` | `1` permits insecure `ws://` only for a local test mock. |
| `BOT_T3AMS_HOP_TIMEOUT_MS` | 120000 | Whole encrypted download/upload deadline. |
| `BOT_T3AMS_HOP_RPC_FRAME_MAX_BYTES` | 4.5 MB | Largest accepted Bulletin/HOP RPC frame. |
| `BOT_T3AMS_MEDIA_TTL_HOURS` | 48 | TTL of the private downloaded-media cache below `BOT_STATE_DIR/media`. |
| `BOT_T3AMS_MEDIA_MAX_TOTAL_MB` | 512 | Total media-cache capacity. |
| `BOT_T3AMS_MEDIA_MAX_CONCURRENT_DOWNLOADS` | 2 | Maximum concurrent encrypted downloads. |
| `BOT_T3AMS_MEDIA_MAX_INFLIGHT_BYTES` | max(64 MiB, `2 × attachment cap + 4 MiB`) | Reservation for active download/decrypt work. It cannot be below one allowed attachment's requirement. |
| `BOT_T3AMS_MEDIA_DOWNLOAD_QUEUE_CAP` | 100 | Queued attachment-download limit. |
| `BOT_T3AMS_BRIDGE_MEDIA_REF_CAP` | `max(256, min(100000, BOT_INBOUND_CAP × attachment count))` | Maximum process-local opaque media handles exposed to the bridge. |
| `BOT_T3AMS_BRIDGE_MEDIA_REF_TTL_MS` | 3600000 | Lifetime of an opaque bridge media handle; fetching it renews its short TTL. |
| `BOT_BRIDGE_FILE_MAX_BYTES` | `BOT_FILE_MAX_BYTES` | Maximum raw `PUT /files` bridge upload. For T3ams it cannot exceed the durable-file and attachment caps. |

### Optional isolated photo and document analysis

Attachment retrieval and attachment understanding are deliberately separate.
Without a `read` capability, a direct bot receives metadata only and must not
claim it read a staged photo or document. That remains the no-tools default for
a bot with an OAuth home.

`pca deploy <bot> --media-analyzer` is available for a T3ams direct engine. It
adds a separate API-only `media-analyzer` container. The transport passes it
only bounded, HOP-verified bytes and receives a bounded summary, which is
marked as **untrusted attachment-derived data** in the brain prompt. The worker
does not mount the bot seed, `/state`, `/workspace`, OAuth home, bridge token,
or a host port; it is the only container with the provider API key.

Enabling analysis sends supported attachment bytes and the accompanying user
request to the configured Anthropic API. Do not turn it on for content that
must stay entirely on the VPS.

Supported semantic inputs are JPEG/PNG/GIF/WebP images, PDFs, UTF-8 plain
text/Markdown/CSV/TSV/XML/RTF/JSON/NDJSON, and common Office XML files
(`.docx`, `.xlsx`, `.pptx`). Office files go through a bounded ZIP/XML text
projection, never a shell or desktop converter. Audio/video, legacy Office
binaries, archives, and arbitrary binary files still transfer as normal
downloadable T3ams attachments but remain metadata-only to the brain.

Two further bounds keep the provider call small:

- Plain-text and Office projections are capped at 256 KiB before the provider
  call, even when the encrypted attachment itself is within the larger file
  limit.
- Images above 40 megapixels, encrypted PDFs, and PDFs with more than 50
  visible page markers are metadata-only too.

| Transport variable | Default | Purpose |
|---|---|---|
| `BOT_T3AMS_MEDIA_ANALYZER_URL` | unset | Exact worker endpoint, normally `http://media-analyzer:8798/v1/analyze`. Set together with the token; both empty disables analysis. |
| `BOT_T3AMS_MEDIA_ANALYZER_TOKEN` | unset | 32+ character worker capability. `pca deploy --media-analyzer` generates it and writes it to `bot.env`; never pass it to an agent. |
| `BOT_T3AMS_MEDIA_ANALYZER_HTTP_HOSTS` | `media-analyzer` | Comma-separated hosts permitted for an `http:` worker URL. Use HTTPS for a non-internal endpoint. |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_FILES` | 4 | Maximum semantic-analysis files per message (1–8). |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_FILE_BYTES` | 7 MiB | Per-file semantic-analysis cap (up to 12 MiB). Larger attachments remain downloadable but are not copied to the worker. |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_TOTAL_BYTES` | 12 MiB | Cumulative semantic-analysis cap (at least the per-file cap; up to 16 MiB). |
| `BOT_T3AMS_MEDIA_ANALYZER_TIMEOUT_MS` | 90000 | Worker wait (1 s–10 min). Failure falls back to metadata-only rather than failing the chat turn. |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_PROMPT_BYTES` | 12288 | User request bytes copied to the worker. |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_SUMMARY_BYTES` | 6144 | Maximum worker summary bytes copied to the brain. |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_CONCURRENT` | 1 | Maximum in-flight provider analyses before the direct-agent queue (1–8). |
| `BOT_T3AMS_MEDIA_ANALYZER_MAX_QUEUED` | 20 | Bounded waiting analyses (0–1000); a full queue falls back to metadata-only. |
| `BOT_T3AMS_MEDIA_ANALYZER_SENDER_CAP` | 4 | Durable analyses available to one authenticated sender in its refill window. |
| `BOT_T3AMS_MEDIA_ANALYZER_SENDER_WINDOW_MS` | 3600000 | Sender-token refill window (1 s–31 days). |
| `BOT_T3AMS_MEDIA_ANALYZER_GLOBAL_CAP` | 30 | Durable analyses available to the bot in its refill window. |
| `BOT_T3AMS_MEDIA_ANALYZER_GLOBAL_WINDOW_MS` | 3600000 | Global-token refill window (1 s–31 days). |
| `BOT_T3AMS_MEDIA_ANALYZER_SENDER_BUCKET_CAP` | 1000 | Maximum remembered sender buckets; least-recent/stale buckets are evicted. |

Before a supported attachment leaves the transport, the bot durably records a
rate reservation and a `submitted` marker. `/stop`, edits, and deletes abort
the worker request. If a process dies after submission but before the result is
saved, a recovery attempt stays metadata-only rather than uploading that
attachment a second time.

`deploy` creates a separate `media-token.env` with the worker capability. It
never creates, reads, prints, uploads, or overwrites the VPS's `media.env`.
Before the first deployment, create that mode-`0600` file in the remote bot
directory with the provider key and an API model name:

```sh
# On the VPS, make the remote bot directory private, then use an editor or
# secret manager to create its media.env. Keep the provider key out of CI.
install -d -m 700 <remote bot directory>
# <remote bot directory>/media.env — pca never reads it
ANTHROPIC_API_KEY=...
MEDIA_ANALYZER_MODEL=<an available Anthropic API model>
chmod 600 <remote bot directory>/media.env
```

The worker accepts matching `MEDIA_ANALYZER_MAX_*` limits plus
`MEDIA_ANALYZER_MAX_TOKENS` and `MEDIA_ANALYZER_TIMEOUT_MS`; keep them no larger
than the transport limits. Its container needs outbound HTTPS for the provider.
Use a host firewall or egress proxy if that must be narrowed to a specific
provider endpoint.

The same `BOT_FILE_MAX_BYTES`, `BOT_FILE_MAX_TOTAL_MB`, `BOT_FILE_MAX_ENTRIES`,
`BOT_FILE_MAX_PEER_MB`, and `BOT_FILE_MAX_PEER_ENTRIES` settings bound the
T3ams conversation vault. A T3ams DM and channel have separate vaults; one
channel's members intentionally share that channel vault. `/file put` requires
one successfully retrieved attachment. For T3ams, `BOT_FILE_MAX_BYTES` defaults
to the attachment limit and cannot exceed it. `/file get` and bridge `file_path`
delivery upload a fresh encrypted attachment; they never accept an arbitrary
host path.

For a direct brain, bot-core creates a fresh private `PCA_OUTPUT_DIR` for a
turn only when generated-file delivery is enabled. The agent may write bounded,
top-level regular files there; bot-core uploads them as new native T3ams
attachments and removes the directory after handoff. Nested files and symlinks
are ignored, and generated files must satisfy the same attachment size and MIME
policy as any other outbound file.

Delivery is durable. Before any upload or final-answer statement, bot-core
persists the generated-file snapshot and every final-reply chunk in a private
durable turn outbox. A normal delivery retry drains that exact turn rather
than regenerating an image, document, or answer; it also reuses a persisted
Bulletin reference after upload. If Bulletin upload, attachment count, or
generic-file MIME delivery is disabled, `PCA_OUTPUT_DIR` is withheld so text
replies cannot be trapped behind an undeliverable artifact.

Bulletin upload and Statement Store submission do not provide a transactional
cross-service idempotency key. A process loss after a remote statement succeeds
but before local journal progress is flushed can therefore yield one
at-least-once duplicate on recovery; ordinary delivery retries drain the
durable completed turn without rerunning the model.

Bulletin capacity is separate from the Statement Store allowance that pays for
text, live edits, typing, and reactions. Before enabling outbound T3ams files,
provision and monitor the T3ams Bulletin upload allowance independently. The
default transport's `pca storage` named-testnet faucet flow does not preflight
or grant that T3ams allowance.

The bridge token authorizes access to cached media and every file in every
conversation vault, so do not publish the bridge port or inject that token
into an untrusted agent process.

In T3ams bridge mode, regular outbound `/send`, `/react`, and `/typing`
requests remain bound to their active inbound `delivery_id` and `lease_id`.
`BOT_BRIDGE_PROACTIVE_TOKEN` is a separate opt-in for a framework action that
has no inbound lease at all (such as a generic attached result). It must be a
different random secret, is required in the `x-bridge-proactive-token` header
in addition to normal bridge authentication, and never makes a stale supplied
lease valid. Leave it unset unless that explicit proactive behavior is needed.

### T3ams channels and direct-brain sessions

T3ams channels remain mention-gated: ordinary unmentioned traffic does not
start a model turn. These settings can make a later explicit mention more useful
without turning the bot into an always-on listener.

| Variable | Default | Purpose |
|---|---|---|
| `BOT_T3AMS_CHANNEL_CONTEXT` | `0` | `1` retains a bounded, in-memory snapshot of earlier authenticated channel text for a later explicit mention. It is never a standalone prompt. |
| `BOT_T3AMS_CHANNEL_CONTEXT_TTL_MS` | 1800000 | Context retention time. `0` expires a record immediately. |
| `BOT_T3AMS_CHANNEL_CONTEXT_MAX_CHATS` | 128 | Channel conversations retained in memory. |
| `BOT_T3AMS_CHANNEL_CONTEXT_MAX_RECORDS` / `MAX_BYTES` | 16 / 8192 | Per-channel record and text budgets. |
| `BOT_T3AMS_CHANNEL_CONTEXT_MAX_RECORD_BYTES` | 2048 | Largest retained message. |
| `BOT_T3AMS_CHANNEL_CONTEXT_MAX_RECORDS_PER_SENDER` / `MAX_BYTES_PER_SENDER` | 4 / 2048 | Fairness limits for one sender. |
| `BOT_T3AMS_CHANNEL_CONTEXT_MAX_TOTAL_BYTES` | 262144 | Process-wide passive-context memory budget. |
| `BOT_T3AMS_CHANNEL_CONTROL_ROLE` | `admin` | Minimum role for direct-brain channel/thread session commands: `admin` allows owners/admins, `mod` includes moderators, `all` allows any authenticated channel member. |

Top-level prompts share the channel session; a reply thread has its own native
session. Normal mentioned prompts and `/stop` remain usable by channel members;
`/stop` targets the current thread/conversation. The role gate applies only to
direct-brain session-changing commands such as `/reset`, `/model`, `/reasoning`,
and `/project`; it does not control a bridge framework's own command vocabulary.

### T3ams message-operation reconciliation

Edits and deletes are authenticated retained operations: workspace channels
carry them on dedicated ops routes, while DM operations share the DM message
channel and are discriminated by expression. The
bot keeps a bounded persisted index so a retained edit or deletion can arrive before
the message carrier: an edit updates not-yet-dispatched work and channel
context, while a deletion removes queued work and stops an in-flight direct
turn. It cannot retract a response that was already published before the bot
received the operation. Reactions and typing are not model prompts.

| Variable | Default | Purpose |
|---|---|---|
| `BOT_T3AMS_MESSAGE_LIFECYCLE_MAX_RECORDS` | max(1024, `4 × BOT_INBOUND_CAP`) | Bound for recently seen message/edit/delete state. |
| `BOT_T3AMS_MESSAGE_LIFECYCLE_TTL_MS` | 21600000 (6 hours) | Retention for that reconciliation state; `0` expires it immediately. |
| `BOT_T3AMS_MESSAGE_LIFECYCLE_MAX_BYTES` | 8 MiB | Aggregate persisted lifecycle-state budget; oldest records are evicted before it grows beyond this limit. |
| `BOT_T3AMS_SUBSCRIPTION_CAP` | 1024 | Maximum active T3ams subscriptions. A known DM uses one route; messages and edit/delete/reaction operations share its channel. |
| `BOT_T3AMS_SUBSCRIPTION_REFRESH_MS` | 120000 (2 min) | Retained-subscription refresh cadence. Tune only when the Statement Store and VPS have been sized for the resulting replay traffic. |
| `BOT_T3AMS_INGRESS_CALLBACK_CAP` | 128 | Queued subscription callbacks. A defensive limit, not a traffic target. |
| `BOT_T3AMS_SUBMIT_QUEUE_CAP` | 128 | Queued outbound submissions. A full queue (or an exhausted allowance) leaves the prompt in the durable journal and retries with backoff; restore publishing allowance to resume those replies. |

### Ingress (poll / subscribe)

| Variable | Default | Purpose |
|---|---|---|
| `BOT_SUBSCRIBE` | `1` | `0` = poll-only (disable subscription ingress). |
| `BOT_POLL_MS` | 2000 | Poll cadence when subscription is unhealthy/disabled. |
| `BOT_SWEEP_MS` | 30000 | Reconciliation sweep cadence while subscription is healthy. |
| `BOT_HEARTBEAT_MS` | 120000 | Subscription liveness heartbeat interval. Each heartbeat is one Statement Store submission (30 per hour at the default). |
| `BOT_QUERY_TIMEOUT_MS` | 15000 | Deadline for every chain query/submit. |
| `BOT_IDENTIFIER_RETRY_MS` | 600000 | How long a chat request whose sender has no identifier key yet is held. The lookup is retried at 5 s, 10 s, 20 s, 40 s, 60 s, then every 60 s; the request is dropped (`BOT_OPENER_NO_IDENTIFIER`) when the window closes. |
| `BOT_REQUEST_LOOKBACK_DAYS` / `BOT_REQUEST_FUTURE_DAYS` | 7 / 2 | Opener request-topic day window. |
| `BOT_TOPIC_BATCH` | 16 | Topics per `matchAny` query batch. |
| `BOT_DISPATCH_CONCURRENCY` | 4 | Global keyed-dispatcher worker budget. |
| `BOT_DISPATCH_QUEUE_CAP` | 1000 | Dispatcher queue depth. |
| `BOT_DISPATCH_INPUT_CAP` | `BOT_DISPATCH_QUEUE_CAP` | Maximum statements accepted from one ingress batch before excess are deferred for resend/sweep. |
| `BOT_WORK_CAP` | 20 | Per-peer in-flight work cap (backpressure). |

---

## Model-switching policy, resolved

The `/model` command's behavior comes from two variables (resolved in
`resolveModelPolicy`, `bot-core/lib/commands.mjs`):

1. `BOT_AI_ALLOWED_MODELS` set (non-empty) → **restricted** to that list, regardless of anything else.
2. `BOT_AI_ALLOWED_MODELS=""` (explicitly empty) → **locked**.
3. Otherwise `BOT_AI_MODEL_SWITCHING=open` **and** the bot has a peer allowlist → **open** (any model).
4. Otherwise → **locked** (the default).

Rationale: an allowlisted bot only talks to trusted peers, so open switching is
safe if the operator opts in; a public bot must never allow unrestricted
switching (a stranger could select an expensive model on the owner's quota), so
`open` + public is refused at startup. Manage it with
`pca model <bot> allow a,b` or `pca model <bot> open`.
