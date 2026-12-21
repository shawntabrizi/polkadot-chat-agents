# Use Products Devnet

Products Devnet is the default network for new bots. Paseo Next v2 remains
available with `--network paseo`.

Devnet uses a different People chain, identity backend, Bulletin chain, HOP
nodes, and file-allowance profile. Its identity backend also protects username
writes with a bearer session. `pca` obtains that session automatically from the
bot's own wallet key.

## How automatic authentication works

The hosted Devnet currently runs platform attestation in development/soft
mode. It still requires a JWT for username writes, but a headless client may
mint that JWT with an SR25519 challenge-response:

1. Request a server challenge from `POST /api/v1/auth/challenges`.
2. Derive the bot's `//wallet` SR25519 key.
3. Sign `SHA256(challenge || clientId || SHA256("{}"))`.
4. Exchange the proof at `POST /api/v1/auth/token` without platform headers.
5. Use the returned bearer token for `POST /api/v1/usernames`.

The backend signs the JWT; `pca` does not fabricate a local token. The JWT
subject is the bot's wallet public key, which keeps registration and any
account-scoped follow-up APIs aligned.

## Create a Devnet bot

```bash
pca create devagent --brain claude --owner <your-username-or-address>
```

From a source checkout, use the repository command:

```bash
npm run pca -- create devagent --brain claude --owner <your-username-or-address>
```

PCA proves possession of the bot's wallet key and stores the returned access
and refresh tokens in the bot's mode-`0600` `secret.json` only while
registration is incomplete.

To prepare only the local identity without attempting registration:

```bash
pca create devagent --brain claude \
  --owner <your-username-or-address> --no-register
```

Finish later with `pca register devagent`; authentication is still automatic.

## Retry safely

If token exchange succeeded but the username write or network confirmation was
interrupted, the saved session is already reusable:

```bash
pca register devagent
```

PCA refreshes an expiring saved session automatically and removes the saved
registration session after the username claim succeeds.

For controlled automation, `PCA_IDENTITY_TOKEN` can provide an already-issued
backend bearer token instead. If the Devnet operator later enables hard
platform-attestation enforcement, `PCA_IDENTITY_VOUCHER` can provide a
single-use fallback; `pca` first tries automatic enrollment and only presents
the voucher after an authentication rejection. Keep either optional credential
out of checked-in files and command arguments.

## Test the flow locally on macOS

The repository's registration tests use a mocked identity backend while
exercising the real SR25519 client-proof construction, challenge exchange,
wallet binding, optional voucher fallback, session persistence and refresh,
and authenticated username write:

```bash
cd bot-core
node --test --test-timeout=900000 test/register.test.mjs test/cli.test.mjs
```

The hosted auth exchange can also be exercised directly by creating a
disposable bot; no mobile emulator is required. A complete local Devnet
emulator would still need a compatible People chain, attester, and identity
backend:

```bash
pca create credentialcheck --brain echo --public
```

Use a disposable, previously unused username because this performs a real
registration.

## Verify and run

After registration:

```bash
pca info devagent
pca storage devagent status
pca run devagent --greet-owner
```

`pca info` shows the selected network and registered identity. Private Devnet
bots also use the Devnet-specific test file-delivery allowance.

## Statement allowance after registration

A new identity cannot submit statements until the chain attests it. Measured
on Products Devnet on 2026-09-24 with two throwaway identities registered
through `lib/register.mjs`:

- The node checks the storage key `":statement_allowance:" ++ accountId`.
  Before registration it is empty, and every `statement_submit` returns
  `{"status":"rejected","reason":"noAllowance"}`.
- The identity backend's attestation (the `Resources.Consumers` entry) sets
  it. After it: `0x3200000000d00700`, that is `max_count` 50 statements and
  `max_size` 512000 bytes, per account. No People-chain grant or other step
  is needed.
- The refusal is transient. Run 1: registration POST at 05:12:09 UTC, refused
  until 05:13:13, first `"new"` at 05:13:15 (65 s; the chain made no block for
  about 45 s). Run 2: registration POST at 05:15:33, `Consumers` present at
  05:15:52, first `"new"` at 05:15:52 (19 s). Every submission after the first
  success was accepted.
- `submitAppStatement` retries `noAllowance` three times over about 9 s. That
  is shorter than the attestation delay, so a bot started right after a new
  registration can lose its first submissions. `pca register` waits for the
  attestation (`waitForAttestation`); a client that publishes an identity and
  starts bot-core at once must wait for `Resources.Consumers` too.
- The allowance limits live statements, not a rate. The ingress heartbeat
  replaces its own channel, so it holds one of the 50 slots at all times. Its
  cost is submissions (validation and gossip on every node): 30 per hour at
  the default `BOT_HEARTBEAT_MS` of 120 s.

## After a devnet migration

Products Devnet was migrated on 2026-09-08
([announcement](https://docs.polkadotcommunity.foundation/updates/2026-09-devnet-update/)):
chat keys moved to X25519, the personhood pseudonym contexts were refreshed,
and every lite-person registration was wiped — with no genesis change. So a
bot's local records (`registered: true`, its username) can be stale while the
chain holds nothing for it. Expect the same after any devnet or Paseo Next
migration or reset.

What is wiped: the bot's `Resources.Consumers` entry (its identifier key) and
its username (`UsernameOwnerOf`). What survives: the bot's keys and account
(nothing in `~/.pca/bots` changes), its Bulletin file allowance (a separate
chain), and the identity backend's own record of the old username, which the
backend may refuse to hand out again.

How to detect it — `pca` reads the chain, never the genesis:

```bash
pca status devagent     # "registration: gone from the chain — the network forgot this registration"
pca info devagent       # same status line; exit code 0 (info is read-only)
```

How to recover:

```bash
pca register devagent --again
```

The chain is read first (nothing happens if the bot is still on it), then the
username is claimed again with the same keys: the old number is asked for
first, and when the backend refuses it (`409 Preferred digits NN already
taken`) the backend assigns a new one — `pca` prints the new name and asks you
to tell the bot's contacts. On Devnet the claim carries the same client-proof
session as a first registration. Sandbox personas have the same command:
`pcs user register <name>` (see [Testing](/guide/testing#after-a-devnet-migration)).

Users of the app must reinstall it and register a fresh username; pre-update
identities (P-256 keys, `0x04…` on chain) cannot be messaged. The community
apps are now released from the GitHub org
[Polkadot-Community-Foundation](https://github.com/Polkadot-Community-Foundation)
(`polkadot-android-community`, `polkadot-desktop-community`; iOS through
TestFlight); the `paritytech` repositories are upstream.

If `pca storage` fails with `Incompatible runtime entry` after a migration,
the chain descriptors are stale: run `npm run prepare` in `bot-core` and commit
the regenerated `vendor/descriptors`.

The first chain read after a runtime upgrade downloads the network's metadata
(`pca` prints "Downloading the network's metadata…"; the public nodes take up
to a minute). It is cached under `~/.pca/cache/metadata/` by the runtime's
code hash — `PCA_METADATA_CACHE_DIR` moves it — so later runs read the chain
in about a second. The cache holds public data only and can be deleted at any
time.

## Usernames on Paseo and Polkadot

The app finds people only through DotNS on Asset Hub
(`DotnsGateway.AccountNames`, account to name). On the `paseo` and
`polkadot` profiles, `pca` and the bot turn a lite username (`name.42`) into
an account with `DotnsGateway.LiteLabelOwner`, the same names the app shows.
A name DotNS does not list falls back to `Resources.UsernameOwnerOf` on the
People chain: such an account exists, but the app cannot find it. A full
(personhood) name has no lookup from name to account on DotNS; `pca` asks the
People chain and, failing that, asks for the address. Products Devnet and the
sandbox use the People chain only.

## Use Paseo

Select it explicitly for every new Paseo bot:

```bash
pca create paseoagent --network paseo --brain claude --owner <your-username-or-address>
```

The network profile is saved when a bot is created. Changing the default does
not migrate existing bot identities, so create a new local bot name rather than
editing an existing bot's `config.json`.

Paseo registration goes through `https://identity.parity-prod.parity.io`, the
identity service the Polkadot app uses on Paseo Next, with the same automatic
wallet-key authentication. Two things differ from Devnet:

- Paseo's People runtime checks the two account signatures in a claim over its
  signing context (the `PeopleLite.SigningContext` constant) followed by the
  message. `pca` reads the constant from the chain before it signs. Devnet's
  runtime has no such constant, so its claims are signed over the plain
  message.
- A Paseo claim also asks the service to reserve the name on Asset Hub's dotNS
  gateway. The app's username search lists only reserved names, and the app
  doesn't show chats from senders it can't find.
- On Paseo a bot counts as registered only when DotNS lists it with a chat
  key (`DotnsGateway.AccountNames` on Asset Hub). The app looks peers up
  there alone. `pca info` shows a bot that the People chain holds but DotNS
  does not as hidden. `pca register <name> --again` claims it again with the
  same number, and that claim carries the DotNS reservation.

On either network the identity service may put a claim in a queue. `pca`
follows the queue within `--wait` and says so if the claim is still queued
when it stops waiting; `pca register <name>` waits again later.

For the exact environment variables and endpoints, see
[Configuration](/reference/configuration). For live-network contributor checks,
see [Testing without a phone](/guide/testing#products-devnet-registration).

## Use Polkadot

`--network polkadot` targets Polkadot mainnet, where the released Polkadot app
runs. Endpoints come from PCF's production stack
(`Polkadot-Community-Foundation/trinity-stack-polkadot`, `model.json`).

- The identity service checks app attestation in hard mode, so a bot's key
  proof alone is refused. Set `PCA_IDENTITY_VOUCHER` to an enrollment voucher
  from the service's operator before `pca create` or `pca register`. Each
  voucher works once.
- The claim is signed in the mainnet signing context and carries the DotNS
  reservation, as on Paseo. The bot counts as registered only once DotNS lists
  it.
- A lite person gets 15 statements and 51,200 bytes of statement allowance on
  mainnet, much less than the testnets grant. The bot spends it with a budget
  that never lets a new statement push out a reply a peer has not fetched;
  see "The statement allowance" in `docs/explanation/protocol.md`.
- The bot receives files and compacted messages from the profile's HOP nodes.
  Sending files is off: Bulletin storage on mainnet is not a faucet grant.
