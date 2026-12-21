# CLI commands

The `pca` command manages a bot's whole lifecycle. Install it with
`npm install -g polkadot-chat-agents` to use `pca <command>`. From a source
checkout, use the universal form `npm run pca -- <command> <args>`; it works for
every command, including `project`, `model`, and `storage`.

| Command | Purpose |
|---|---|
| `pca create <name>` | Generate an identity, register a username, and save the bot. |
| `pca register <name> [--again]` | Finish or retry registration for an existing bot. `--again` re-registers a bot the chain forgot (a testnet reset): it claims the same username again and reports what the identity backend did; `--new-number` or `--digits NN` when the backend refuses the old number. |
| `pca register <name> --paid [--username base.NN] [--yes]` | Register without the identity backend: the bot's account pays the People chain's registration fee (`PeopleLite.register_with_fee`). See [Paid registration](#paid-registration). |
| `pca run <name>` | Start the bot locally in the foreground. |
| `pca deploy <name> --host <ssh>` | Ship it to a Docker + SSH server and run it. |
| `pca logs <name> [-f] [--tail N]` | Tail a bot's logs: the local `~/.pca/bots/<name>/bot.log` that `pca run` keeps (rotated at 20 MB), or the deployed container's when the bot has a saved host. |
| `pca status <name>` | Is the bot running and healthy? (local or deployed) |
| `pca stop <name>` | Stop a deployed bot. |
| `pca delete <name> --yes` | Delete a local bot (destroys its key — irreversible). |
| `pca list` | List your bots. |
| `pca info <name>` | Show the address and how to message it. |
| `pca project <name> …` | Manage the project registry (`add`, `rm`). |
| `pca model <name> …` | Manage the `/model` switching policy (`allow`, `open`). |
| `pca storage <name> [status, grant, or recover]` | Inspect, provision, or recover a private named-testnet file allowance. |
| `pca t3ams setup <path>` | Build, install, and verify the local `@t3ams/bcts` SDK. |
| `pca t3ams doctor <name>` | Preflight the SDK/engine/namespace and prove live T3ams inbox reachability. |

## Common flags

| Flag | Applies to | Meaning |
|---|---|---|
| `--brain <b>` | create | `echo`, `claude`, `codex`, `opencode`, `kimi`, `bridge`. |
| `--owner <who>` | create | Lock to one account (username, SS58, or hex). |
| `--allow a,b` | create | Allowlist several accounts. |
| `--public` | create | Allow anyone to message it (required for a paid brain left open). |
| `--username <u>` / `--digits NN` | create | Network username base (six or more lowercase letters) / requested discriminator. Use a separate `--username` when the bot name has digits or hyphens other than its optional `.NN` suffix. |
| `--model <m>` | create, run, deploy | Pin the model (saved at create; overrides per run/deploy). |
| `--greet-owner` | run, deploy | Message allowlisted owners once on startup. |
| `--greet <who>` | run, deploy | Open a chat with this username (`name.42`, a DotNS name) or address once on startup; comma-separate several. Works on an open bot and does not change who may message it. On an allowlisted bot, each person must be on the allowlist. |
| `--network devnet` | create | Use Polkadot Products Devnet (the default). Username authentication and matching testnet file-delivery setup are automatic. |
| `--network paseo` | create | Use Paseo Next v2. Its People, identity, Bulletin, HOP, and storage settings remain available as a complete named profile. |
| `--no-register` | create | Create the identity locally; complete registration later with `pca register`. |
| `--wait <seconds>` | create, register | How long to wait for on-chain registration confirmation, including time the claim spends in the identity service's queue. |
| `--again` / `--new-number` | register | Re-register after a chain reset. The Paseo Next backend keeps the old username as assigned and refuses its number to a second claim (`409 Preferred digits NN already taken`), so `--new-number` lets it assign a fresh one; the account and keys do not change. |
| `--host <ssh>` | deploy, logs, status, stop | Target server (saved after first deploy). |
| `--harness openclaw or hermes` | deploy | Agent framework for a bridge bot. |
| `--allowed-tools <read,write,bash,web,subagents>` | run, deploy | Select exact lowercase portable direct-agent capabilities. `write` includes `read`; `bash` includes both. `web` grants search/fetch and is orthogonal — no `--tool-scope` bounds it. `subagents` grants delegation; a subagent inherits the parent's tool set, so it widens nothing by itself. |
| `--tool-scope workspace\|container` | run, deploy | Scope native file tools to the selected workspace (default) or deliberately to all files visible to the non-root agent account in its container. Bash uses the agent process boundary in either scope. |
| `--dry-run` | deploy | Print the generated files without deploying. |
| `--as <account-seed-hex>` | t3ams doctor | Probe an allowlisted bot as an already allowlisted and signing-key-pinned identity. |

Bots live in `~/.pca/bots/<name>/` (override with `PCA_BOTS_DIR`).

## T3ams doctor

`pca t3ams doctor <name>` checks the local SDK contract and, for a direct
Claude/Codex/OpenCode brain, runs one no-tools prompt through the configured
model to catch an expired CLI login. It warns about an unscoped namespace.
Finally it publishes a signed `dmMessageRequest` from an ephemeral identity and
requires the running bot's signed `dmAccept` with the expected agreement key
within 90 seconds. A hard failure makes the command exit non-zero.

For an allowlisted bot, pass `--as <account-seed-hex>` for an account already
on the allowlist whose derived T3ams signing key matches the bot's verified pin.
The alias `--seed-hex` is available when supplying a funded Statement Store
identity after an allowance failure. Both forms expose a secret in process
arguments; avoid shared shell history.

## Automatic Products Devnet registration

The Products Devnet identity backend requires a bearer token for username
writes. `pca` automatically obtains a server challenge, derives the bot's
`//wallet` SR25519 key, signs the backend client-proof payload, and exchanges
that proof for an access and refresh token:

```bash
pca create mycoolbot --brain claude --owner yourname.42
```

No phone or separately generated JWT is involved. The JWT subject is the bot's
wallet public key. `pca` persists the returned refreshable session in
`secret.json` only while registration is incomplete, so a retry reuses it:

```bash
pca register mycoolbot
```

`PCA_IDENTITY_TOKEN` accepts an already-issued bearer token for controlled
automation. `PCA_IDENTITY_VOUCHER` remains an optional single-use fallback if
the operator enables hard platform-attestation enforcement; it is not needed
for the current Devnet. Paseo remains available with `--network paseo`. See
[Use Products Devnet](/guide/devnet) for protocol and local testing details.

## Paid registration

`pca register <name> --paid` registers a bot with no identity backend and no
attester. The bot's own account calls `PeopleLite.register_with_fee` on the
People chain. In one block the bot becomes a lite person, publishes its chat
key, and gets the lite statement allowance.

```bash
pca create mycoolbot --network paseo --no-register
# send the fee plus about 1.1 PAS to the bot's address on Paseo Next People
pca register mycoolbot --paid
```

- **Fee.** The runtime sets it (75 PAS on Paseo Next, 75 DOT on Polkadot,
  checked 2026-12-18). It goes to the lite people pot and is not refunded.
  `pca` reads the limits, then dry-runs the real call (`DryRunApi`): the chain
  reports the fee it would move, the transaction fee, or its refusal. `pca`
  stops before it pays if the balance is too low or the chain would refuse.
  Polkadot's runtime reports the fee nowhere else.
- **Balance.** The fee, plus the existential deposit (the pallet keeps the
  account alive), plus the transaction fee.
- **Mainnet.** On `--network polkadot`, `pca` also needs `--yes`.
- **Limits.** Above a threshold of lite people, the network accepts only a few
  paid registrations per period (10 per day on both networks). `pca` shows how
  many are left.
- **Username.** The current runtimes claim a People-chain username `base.NN`
  in the same call (`--username`, or a free number is picked). A later runtime
  drops this field; `pca` reads the call's shape from the chain.
- **No DotNS name.** The DotNS gateway reserves names for attested
  registrations only. The app's search does not list a paid bot. People reach
  it by its link (`pca info <name>`), and `pca status` shows
  "live by link only".

Direct Claude, Codex, OpenCode, and Kimi runs and deployments start with no tools:
empty capabilities and workspace scope. The same portable policy is available
to public and allowlisted bots, so every sender of a public bot can direct
whatever capabilities its deployer selects.

- A `read`-capable turn can inspect its staged inbound attachment; a
  `write`-capable turn can produce a returnable file.
- Workspace scope applies to native file tools; Bash uses the agent process
  boundary.
- A deployment uses its dedicated bot container; local `pca run` uses the
  local process account, so treat it as a trusted-machine tool.

See [Private & public bots](/guide/access) for the trust boundary.

## Private named-testnet file allowance

For a private bot on the default Products Devnet profile or explicit Paseo
profile, `create`, `register`, and a non-dry-run `deploy` automatically check
the separate account that returns saved files and request an allowance from
the matching testnet when it is needed. Normal users do not need the Bulletin
Console.

`pca storage <name> status` is read-only. Run `grant` only when the status says
capacity is missing, low, or expired. After an interrupted or uncertain
submission, wait for any pending transaction, run `status`, then run `recover`.
`recover --yes` only clears the local guard after you have established that the
old transaction cannot finalize; it never submits another grant. See
[Files & storage](/guide/files) for the user workflow and boundaries.

For every runtime environment variable, see [Configuration](/reference/configuration).
