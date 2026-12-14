# Porcini

Porcini indexes the Minswap DEX V2 liquidity pools, on the local devnet or on preprod. Every `POLL_INTERVAL` (5 minutes by default, 1 minute with `just dev`) it reads the pools through the Evolution SDK, decodes their datums, stores the snapshot in SQLite, and serves the data over HTTP. From that, it [decides](#decisions) what the manager of fungi-fi's three vaults should do next in each.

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

`just minswap all` creates the devnet's 16 pools ([`../spec/devnet-pools.md`](../spec/devnet-pools.md)), so `/pools` fills on the first poll after it. Yields stay at zero until something trades: run `just -f off-chain/Justfile minswap-simulate start` ([`../spec/devnet-simulation.md`](../spec/devnet-simulation.md)).

### On preprod

Put one key in `porcini/.env` (gitignored): `BLOCKFROST_PROJECT_ID`, or `DEMETER_API_KEY`, which is used when only that one is set. Blockfrost closes preprod on 2026-12-30. Then:

```bash
just -f porcini/Justfile preprod               # polls preprod, serves on :3000
just -f porcini/Justfile report-preprod vault  # the vault, the decision, and why
```

- **It doesn't touch the devnet's settings.** The command picks the network, whatever the shared `.env` says. Porcini is also on preprod if `INDEXER_URL` is blank and `CARDANO_NETWORK=preprod` when it starts, and it stays there until it stops.
- **The pace is normal**, also with `just report`: it invests after an hour of history. Set `PACE` to change it.
- **Only larger pools are stored:** ADA pools with at least 10,000 ADA a side (`MIN_POOL_ADA`), which is half of what the strategy needs. On 2026-12-13 that was 33 of 493. Storing them all takes about 150 MB a day.
- **It has its own database**, `porcini-preprod.sqlite`.
- **It uses Minswap's own deployment**, from `vendor/minswap-dex-v2/deployed/preprod/script.json`, and the vaults on record in `off-chain/minswap/deployed/preprod/`: `vault.json` is the Balanced one. Neither comes with a clone: the project's [README](../README.md) says how to get [the first](../README.md#2-get-the-code-once) and [the second](../README.md#run-the-web-app-on-preprod).
- **Requests:** about 15 for each poll, and 6 for each look at a vault, which reads only the vault's own pools. After each poll it looks at every vault that is set up.
- One port serves one network. The keeper and the web app check the `network` in the answers, and don't use a Porcini that is on another one.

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
| `PACE` | `fast` with `just dev`, otherwise `normal` | How long Porcini looks before it acts: minutes, for tests, or days ([spec](../spec/porcini.md#pace)) |
| `POLL_INTERVAL` | `1m` if fast, `5m` if normal | ms (`300000`) or `30s` / `5m` / `1h`. Minimum 10s |
| `WINDOW`, `MIN_HISTORY`, `EXIT_WINDOW` | each strategy's own, from the pace | Set here, they're the same for all three strategies |
| `EARN_FIRST` | `true` if fast, `false` if normal | Leave a position by choice only once its fees have paid for the orders ([spec](../spec/porcini.md#earning-the-fees-first)) |
| `PORT` | `3000` | |
| `LISTEN_HOST` | `127.0.0.1` | This machine only. There's no authentication, and the vaults' keeper follows what is served |
| `DB_PATH` | `./porcini.sqlite`, or `./porcini-preprod.sqlite` | One file must not hold both networks |
| `FUNGI_FI_DIR` | `..` | Project root |
| `INDEXER_URL`, `YACI_ADMIN_URL` | from `../.env` | Set them only to pin an endpoint |
| `CARDANO_NETWORK` | from `../.env` | `preprod`, with `INDEXER_URL` blank, is preprod. Anything else is the devnet |
| `BLOCKFROST_PROJECT_ID`, `DEMETER_API_KEY` | none | For preprod, one of them. Never read from `../.env`, which is committed |
| `MIN_POOL_ADA` | `0`, or `10000` on preprod | Only ADA pools with this much ADA a side are stored. `0`: every pool |
| `DEVNET_WAIT_TIMEOUT` | none | Seconds `dev` waits for the devnet before giving up |

## HTTP API

| Route | Returns |
|---|---|
| `GET /health` | Network, interval, current connection (without the key), deployment status, last run, last successful run, next run time |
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

- **`src/deployment.ts`**: reads `off-chain/minswap/deployed/devnet/script.json`, or Minswap's own on preprod. From it, it takes the LP policy ID, the pool NFT unit (`<lpPolicyId>4d5350`, "MSP") and the pool addresses.
- **`src/chain.ts`**: builds a provider-only Evolution SDK client, ported from `off-chain/src/node.ts` (live devnet genesis plus the Yaci Store fetch shim; on preprod, Blockfrost's or Demeter's API). Components share files, not code (AGENTS.md golden rule 5).
- **`src/pools.ts`**: fetches the UTxOs at each pool address and keeps those holding the pool NFT. It then decodes the inline `PoolDatum` (`vendor/minswap-dex-v2/lib/amm_dex_v2/types.ak`) and derives the pool ID with Minswap's `compute_lp_asset_name` (`utils.ak`; the test uses Minswap's own vector). It uses `getUtxos` plus a local filter, not `getUtxosWithUnit`, because the SDK treats a 404 there as "no UTxOs". On preprod, decisions do use it, to read only the vault's pools.
- **`src/poller.ts`**: runs once immediately, then `POLL_INTERVAL` after each run finishes. Runs never overlap.
- **`src/snapshot.ts`**: one run. It records `ok`, `error` or `skipped`, and rebuilds the client after a failure or a connection change, because the devnet's slot config changes when it restarts.
- **`src/db.ts`**: `node:sqlite` (Node 22.13+, the first that has it without a flag), with tables `snapshots`, `pool_states` and `vault_stays` (when each vault entered and left a pool, for the [limit on round trips](../spec/porcini.md#the-limit-on-round-trips)). Big integers are stored as TEXT. Node prints an `ExperimentalWarning` for `node:sqlite`; it's harmless.
- **`src/server.ts`**: `node:http` with a small route table.

## Decisions

On top of the snapshots, Porcini decides what the manager should do next in each vault, with that vault's [strategy](../yieldStrategies.md): collect, settle, sell liquidity for withdrawals, move between pools, invest, or nothing. It never signs or submits anything. The rules are in [`../spec/porcini.md`](../spec/porcini.md).

```bash
just -f porcini/Justfile report vault --vault aggressive   # the vault, the decision, and why
curl localhost:3000/vaults/aggressive/decision             # the same, from the server
```

Without `--vault`, or with `/vault/decision`, it's the Balanced one. This needs a vault (`just -f off-chain/Justfile vault setup`). With a vault that was made before Porcini could read it, run `just -f off-chain/Justfile vault status` once. The server logs each vault's decision after each poll, when it changes. It needs no restart when a vault is added.

To carry the decisions out, run `just -f off-chain/Justfile vault keeper` next to the server. It asks before each transaction, unless it runs with `--yes` ([`../spec/vault.md`](../spec/vault.md#the-keeper)).

| Module | Does |
|---|---|
| `src/math.ts` | Minswap's arithmetic, ported from `off-chain/minswap/` with its test vectors |
| `src/quote.ts` | Exact swap, deposit, withdraw and zap-out quotes, with the same field names as off-chain's order plans |
| `src/yield.ts` | A pool's fee yield over a window: growth index, fee APY, price change, impermanent loss, net APY |
| `src/strategy.ts` | Ranks pools, allocates new ADA, and decides hold / exit / move. Caps per pool, a cash reserve, no move unless it pays for itself, and the token stop |
| `src/strategies.ts` | The settings and the pace of the three strategies: Conservative, Balanced and Aggressive |
| `src/vault-state.ts` | Reads the vault from chain: params, datum, returns, users' orders, price feeds |
| `src/vault.ts` | The vault's own maths, ported from `off-chain/vault/`: its NAV, its limits, what `settle` would fill |
| `src/decide.ts` | The next step for the vault's manager |
| `src/advisor.ts` | Puts these together for the server and the report |

| Route | Returns |
|---|---|
| `GET /pools/:poolId/quote/swap?direction=a-to-b\|b-to-a&amountIn=` | Swap quote |
| `GET /pools/:poolId/quote/deposit?amountA=&amountB=&slippageBps=` | Deposit quote |
| `GET /pools/:poolId/quote/withdraw?lp=` | Withdraw quote |
| `GET /pools/:poolId/quote/zap-out?lp=&want=a\|b` | Zap-out quote |
| `GET /pools/:poolId/yield?window=24h` | Yield over the window |
| `GET /strategies` | The three, with their settings and pace |
| `GET /strategies/rank?strategy=&window=24h` | Every pool, ranked, with the reasons a pool is left out |
| `GET /strategies/allocate?ada=10000&strategy=` | The deposits for that much new ADA |
| `GET /vaults` | The three ids, and whether each vault is on record |
| `GET /vaults/:id` | The vault as it is on chain now |
| `GET /vaults/:id/decision?window=24h&exitWindow=7d` | What its manager should do now, and why |
| `GET /vaults/:id/preview/deposit?amount=` | Shares a deposit would buy |
| `GET /vaults/:id/preview/withdraw?shares=` | ADA that shares would get |
| `GET /vault`, `/vault/decision`, `/vault/preview/…` | The same, of the Balanced vault |
| `GET /positions/report?poolId=&lp=&deposited=&since=` | Did a real position make money: fees, price effect, costs, profit, break-even |
| `GET /backtest?ada=&since=1h&strategy=&window=1h` | What following Porcini's advice at `since` would have earned by now |

The same reports print as plain text without the server: `just -f porcini/Justfile report pools | backtest … | position …` (`src/report-cli.ts`).

Amounts are lovelace or base units, returned as strings. A yield needs at least two snapshots in the window, and a pool must have an hour of history before Balanced and Aggressive use it, and 2 days before Conservative does. At the fast pace of `just dev` that's 3 and 6 minutes. To try this on the devnet, run the trading simulator as well (`just -f off-chain/Justfile minswap-simulate start`).

`strategy` and `:id` are `conservative`, `balanced` or `aggressive`, and `strategy` is `balanced` by default. `window` and `exitWindow` are those of the strategy's [pace](../spec/porcini.md#pace) by default: the routes above show Balanced's normal ones.
