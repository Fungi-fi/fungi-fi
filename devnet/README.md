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
| `just test` | **Self-contained.** Spins up a throwaway devnet, runs the integration test and the off-chain and Porcini tests against it, then tears it down — one command, no `just dev` first. If `yaci-devkit` isn't installed, it skips and passes (so CI without it stays green). |
| `just dev` | Start a **persistent** devnet (for iterating on transactions with the off-chain `create`/`redeem`) and write its connection details into `../.env`. Long-running — Ctrl-C to stop. |
| `just full` | Start a **new** devnet with everything on it, and run it ([below](#everything-at-once)). Long-running — Ctrl-C stops all of it. |
| `just clean` | Stop the devnet and clear the connection details from `../.env`. |
| `just build` | No-op (a devnet has nothing to build). |

`just test` drives the devnet lifecycle in `scripts/devnet-test.sh` (start →
wait until the chain is advancing and the faucet can fund an address → run
`integration.test.mjs`, then the off-chain and Porcini tests → always tear down). `just dev` is only for interactive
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
4. deploys the three vaults ([`yieldStrategies.md`](../yieldStrategies.md)), and a first user
   (account 5) orders a deposit into each;
5. runs Porcini at its fast pace, one keeper for all of them, and simulated trading on the
   vaults' pools.

**The keeper agrees to everything that Porcini decides** (`vault keeper --yes`,
[`spec/vault.md`](../spec/vault.md#without-anyone-there)). The vaults invest once Porcini has
seen the pools for a few minutes. Porcini looks at each of them once a minute, and only moves a
position once its fees have paid for that ([why, and what it doesn't hold
back](../spec/porcini.md#earning-the-fees-first)). With the default deposit and rate that takes hours:
`--deposit 100000` makes it about ten times as fast, and `EARN_FIRST=false` before the command turns it off.

| Option | Default | |
|---|---|---|
| `--vaults` | `conservative,balanced,aggressive` | Which vaults to deploy. With fewer, there are fewer pools with trading |
| `--pools` | `TKN0,TKN1,TKN2,TKN3` | The ADA pools of the Balanced vault. At most 10. The other two have [their own](../off-chain/vault/vaults.ts) |
| `--rate` | 10 for each pool | Orders per minute, on all the vaults' pools together |
| `--deposit` | 10000 | The user's deposit into each vault in ADA, next to its own 1,000. 0: none |
| `--replace` | | Don't ask before a running devnet is replaced |

- **What was there before is kept, but no longer used.** The records of the last chain
  (`off-chain/minswap/deployed/devnet/`) and Porcini's database go to
  `off-chain/minswap/deployed/backup-<time>/`. The chain itself is replaced.
- **Ctrl-C** stops the keeper, lets the traders finish their orders, and stops the rest. A
  second one stops at once. The chain can't be continued after that.
- If a step of the setup fails, or the chain stops, everything is stopped. Porcini or the
  keeper may stop without the rest.
- **Logs** are in `devnet/logs/full/`. While it runs, `just vault status`, `just vault
  withdraw` (with `--vault <id>` for another than Balanced) and `just minswap-simulate status` work from another terminal, in `off-chain/`.
  `just vault scenario` has its own traders, so run `just minswap-simulate stop` first.

## How off-chain connects to it

`just dev` writes the standard connection keys into the shared `../.env`:

```
INDEXER_URL=http://localhost:8080/api/v1/
INDEXER_PORT=8080
YACI_ADMIN_URL=http://localhost:10000
```

The other components read `INDEXER_URL` and, when it is set, talk to this local
devnet with Evolution SDK's Blockfrost provider, with the genesis from `YACI_ADMIN_URL`
and a few fixes for Yaci Store's answers (`off-chain/src/node.ts`). When it is blank they
use a public network: off-chain and Porcini through Blockfrost (`BLOCKFROST_PROJECT_ID`) or
Demeter (`DEMETER_API_KEY`), and the web app through Blockfrost or Koios. This is the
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

## Funding test wallets

Inside the running devnet shell you can top up any address:

```
devnet:default> topup addr_test1... 1000
```

or fund programmatically from off-chain via the admin API at `YACI_ADMIN_URL`
(`topupOnDevnet(provider, address, ada)` in `off-chain/src/node.ts`; the amount is in ADA).

## Extending the test

`integration.test.mjs` is dependency-free (Node's built-in `fetch`). It checks
that the indexer serves the latest block and that the on-chain blueprint (if
built) loads. Grow it into real deploy/spend round-trips as your protocol takes
shape — add a `package.json` and a richer test runner if you outgrow plain Node.
