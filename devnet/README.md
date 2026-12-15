# Devnet — Yaci DevKit

[Yaci DevKit](https://devkit.yaci.xyz) runs a private Cardano **devnet** on your
machine: a local node plus the **Yaci Store** indexer, which exposes a
**Blockfrost-compatible API** (`http://localhost:8080/api/v1/`). You deploy and
exercise your contracts against it end-to-end — no public testnet, no real
funds. A built-in faucet tops up test wallets on demand.

It is a development/testing tool, never deployed, which is why it fills the
**devnet** role rather than infrastructure.

## Tasks

| Command | What it does |
|---|---|
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the integration test against it, then tears it down — one command, no `just dev` first. If `yaci-devkit` isn't installed, it skips and passes (so CI without it stays green). |
| `just dev` | Start a **persistent** devnet (for iterating on transactions with the off-chain `create`/`redeem`) and write its connection details into `../.env`. Long-running — Ctrl-C to stop. |
| `just full` | Start a **new** devnet with everything on it, and run it ([below](#everything-at-once)). Long-running — Ctrl-C stops all of it. |
| `just clean` | Stop the devnet and clear the connection details from `../.env`. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing and the faucet can fund an address → run
`integration.test.mjs` → always tear down). `just dev` is only for interactive
work where you want a devnet to stay up.

> **Every `yaci-devkit` command first kills the devnet that is running**, even
> `yaci-devkit --version`. So does `just test`, and with it the project's `just test`
> and `just test-integration`.

## Everything at once

```bash
just -f devnet/Justfile full     # from the project root
```

What to install first, and how to watch it and use the web app with it, is in the project's
[`README.md`](../README.md#run-everything-on-a-local-devnet).

One command, in one terminal (`scripts/full.mjs`):

1. builds the contracts, and the off-chain code that uses them;
2. starts a new chain, and waits until it makes blocks and the faucet works;
3. funds the wallets, deploys Minswap, mints the test tokens, creates the 16 pools and
   hands tokens to the 15 traders;
4. deploys the vault, and a first user (account 5) orders a deposit;
5. runs Porcini at its fast pace, the keeper, and simulated trading on the vault's pools.

**The keeper agrees to everything that Porcini decides** (`vault keeper --yes`,
[`spec/vault.md`](../spec/vault.md#without-anyone-there)). The vault invests once Porcini has
seen the pools for a few minutes.

| Option | Default | |
|---|---|---|
| `--pools` | `TKN0,TKN1,TKN2,TKN3` | The ADA pools with trading, which are also the vault's. At most 10 |
| `--rate` | 40 | Orders per minute, on all of them together |
| `--deposit` | 10000 | The user's deposit in ADA, next to the vault's own 1,000. 0: none |
| `--replace` | | Don't ask before a running devnet is replaced |

- **What was there before is kept, but no longer used.** The records of the last chain
  (`off-chain/minswap/deployed/devnet/`) and Porcini's database go to
  `off-chain/minswap/deployed/backup-<time>/`. The chain itself is replaced.
- **Ctrl-C** stops the keeper, lets the traders finish their orders, and stops the rest. A
  second one stops at once. The chain can't be continued after that.
- If a step of the setup fails, or the chain stops, everything is stopped. Porcini or the
  keeper may stop without the rest.
- **Logs** are in `devnet/logs/full/`. While it runs, `just vault status`, `just vault
  withdraw` and `just minswap-simulate status` work from another terminal, in `off-chain/`.
  `just vault scenario` has its own traders, so run `just minswap-simulate stop` first.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

Off-chain components read `INDEXER_URL` and, when it is set, talk to this local
devnet (MeshJS uses its `YaciProvider`); when it is absent they fall back to a
public provider (Demeter's Blockfrost-compatible API). Nothing about the off-chain code is
Yaci-specific — it just reacts to the presence of `INDEXER_URL`. This is the
interface contract's connection seam, owned by whichever component provisions a
local endpoint.

## Installing Yaci DevKit

`just dev` uses the npm-distributed CLI:

```bash
npm install -g @bloxbean/yaci-devkit
```

Prefer the Docker distribution? Download it and replace the last line of the
`dev` recipe with the devkit directory's `./bin/devkit.sh start`. See the
[DevKit docs](https://devkit.yaci.xyz/introduction) for both paths.

## Windows

The npm CLI only ships macOS-arm64 and Linux-x64 builds, so on Windows `just dev`
stops with `Unsupported platform: win32`. Use the Docker distribution instead
(same ports, same `../.env`):

1. Start Docker Desktop.
2. Download the release zip from https://github.com/bloxbean/yaci-devkit/releases
   and unzip it to `~/yaci-devkit` (or set `YACI_DEVKIT_HOME` to wherever you put it).
3. From Git Bash: `just -f devnet/Justfile dev-docker`. It writes `../.env` and
   opens the yaci-cli shell. There, type `create-node -o --start` on a fresh chain,
   or `start` on later runs. Yaci Store is on by default.
4. Check: `curl http://localhost:8080/api/v1/epochs/latest` returns JSON.
5. Stop: `exit` in the shell, then `just -f devnet/Justfile stop-docker` (stops
   the containers and blanks the vars in `../.env`).

If the zip unpacked into a nested `yaci-devkit-<version>/` folder, that's fine:
the recipes look one level down too.

`just test` and `just clean` drive the npm CLI, so they don't work on Windows.

## Funding test wallets

Inside the running devnet shell you can top up any address:

```
devnet:default> topup addr_test1... 1000
```

or fund programmatically from off-chain via the admin API at `YACI_ADMIN_URL`
(MeshJS: `await provider.addressTopup(address, lovelace)`).

## Extending the test

`integration.test.mjs` is dependency-free (Node's built-in `fetch`). It checks
that the devnet serves protocol parameters and that the on-chain blueprint (if
built) loads. Grow it into real deploy/spend round-trips as your protocol takes
shape — add a `package.json` and a richer test runner if you outgrow plain Node.
