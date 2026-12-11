# Porcini

Porcini indexes the Minswap DEX V2 liquidity pools on the local devnet. Every `POLL_INTERVAL` (default 5 minutes) it reads the pools through the Evolution SDK, decodes their datums, stores the snapshot in SQLite, and serves the data over HTTP.

It reads the deployment described in [`../spec/minswap-deployment.md`](../spec/minswap-deployment.md).

## Running

```bash
# terminal 1
just -f devnet/Justfile dev                  # the devnet; publishes INDEXER_URL to .env
just -f off-chain/Justfile minswap wallets   # once per devnet: fund the deployment wallets
just -f off-chain/Justfile minswap all       # once per devnet: deploy Minswap V2

# terminal 2, from the project root, any time
just -f porcini/Justfile dev                 # waits for the devnet, then starts on :3000
```

`dev` runs `scripts/wait-for-devnet.mjs` first. That script waits until `INDEXER_URL` is in the shared `.env` and the chain is producing blocks, so the two terminals can start in either order. `just -f porcini/Justfile start` skips the wait.

Without a running devnet or a deployment, runs are recorded as `skipped` with the reason. Porcini re-reads `.env` and the deployment on every run, so it picks them up when they appear and needs no restart.

**Note:** the deployment creates no pools (pool creation is outside the spec), so `/pools` stays empty until something creates one.

## Tests

```bash
just -f porcini/Justfile test     # vitest; the devnet integration test skips with no devnet
just -f porcini/Justfile build    # typecheck
just test-integration             # from the root: ephemeral devnet, includes Porcini's integration test
```

## Configuration

Set these in the environment or in `porcini/.env` (see `.env.example`).

| Var | Default | |
|---|---|---|
| `POLL_INTERVAL` | `5m` | ms (`300000`) or `30s` / `5m` / `1h`. Minimum 10s |
| `PORT` | `3000` | |
| `DB_PATH` | `./porcini.sqlite` | |
| `FUNGI_FI_DIR` | `..` | Project root |
| `INDEXER_URL`, `YACI_ADMIN_URL` | from `../.env` | Set them only to pin an endpoint |
| `DEVNET_WAIT_TIMEOUT` | none | Seconds `dev` waits for the devnet before giving up |

## HTTP API

| Route | Returns |
|---|---|
| `GET /health` | Interval, current connection, deployment status, last run, last successful run, next run time |
| `GET /pools` | `{ snapshot, pools }` from the latest successful snapshot |
| `GET /pools/:poolId` | One pool's latest state. `poolId` is the LP asset name; the full LP unit also works |
| `GET /pools/:poolId/history?limit=100` | That pool over time, newest first |
| `GET /snapshots?limit=50` | Recent runs, including `error` and `skipped` ones |
| `POST /refresh` | Runs a poll now, or waits for the one already running, and returns its snapshot |

Each pool includes:
- `assetA` and `assetB` (`lovelace` or policy ID + asset name hex)
- `reserveA`, `reserveB` and `totalLiquidity`, as strings so large integers stay exact
- the base fee numerators, over 10000
- `feeSharingNumerator` and `allowDynamicFee`
- the UTxO's `lovelace`, `outRef` and `address`
- `priceAInB` and `priceBInA`, in raw units with no token decimals applied
- the raw `datumCbor`

## How it works

- **`src/deployment.ts`**: reads `off-chain/minswap/deployed/devnet/script.json`. From it, it takes the LP policy ID, the pool NFT unit (`<lpPolicyId>4d5350`, "MSP") and the pool addresses.
- **`src/chain.ts`**: builds a provider-only Evolution SDK client, ported from `off-chain/src/node.ts` (live devnet genesis plus the Yaci Store fetch shim). Components share files, not code (AGENTS.md golden rule 5).
- **`src/pools.ts`**: fetches the UTxOs at each pool address and keeps those holding the pool NFT. It then decodes the inline `PoolDatum` (`vendor/minswap-dex-v2/lib/amm_dex_v2/types.ak`) and derives the pool ID with Minswap's `compute_lp_asset_name` (`utils.ak`; the test uses Minswap's own vector). It uses `getUtxos` plus a local filter, not `getUtxosWithUnit`, because the SDK treats a 404 there as "no UTxOs".
- **`src/poller.ts`**: runs once immediately, then `POLL_INTERVAL` after each run finishes. Runs never overlap.
- **`src/snapshot.ts`**: one run. It records `ok`, `error` or `skipped`, and rebuilds the client after a failure or a connection change, because the devnet's slot config changes when it restarts.
- **`src/db.ts`**: `node:sqlite` (Node 22.5+), with tables `snapshots` and `pool_states`. Big integers are stored as TEXT. Node prints an `ExperimentalWarning` for `node:sqlite`; it's harmless.
- **`src/server.ts`**: `node:http` with a small route table.
