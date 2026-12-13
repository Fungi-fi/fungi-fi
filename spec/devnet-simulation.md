# Devnet trading simulation

> Specification of the devnet's trading simulator. Random trader wallets swap
> on one or more Minswap DEX V2 pools, and the devnet batcher fills their orders, so the
> pools see steady activity like mainnet pools. Devnet only. Code:
> `off-chain/minswap/trade-sim.ts` (the decisions, pure) and
> `off-chain/minswap/simulate.ts` (CLI and service).

## Overview

The simulator runs two loops against one ADA/token pool (ADA/TKN0 by default), or
several (`--token TKN0,TKN1`):

- **Traders.** Orders arrive as a Poisson process, 20 a minute by default. At
  each arrival a random trader places one random swap order
  ([`minswap-swap.md`](minswap-swap.md)). A trader can chain several orders
  without waiting for confirmations.
- **Batcher.** Every 2 s it reads the pool's pending orders. It fills those it
  can in one batch ([`minswap-liquidity.md`](minswap-liquidity.md)), waits for
  the batch to confirm, and reads the pool again.

The orders and batches are the same transactions the CLIs build.

## Actors

| Actor | Account | Role |
|---|---|---|
| Traders | 5 to 19 ([`devnet-traders.md`](devnet-traders.md)) | Place swap orders and cancel their own stale ones. Each trades from what it holds on chain |
| Batcher | 1 | Fills orders. It must be a batcher in the GlobalSetting |
| fungi-fi protocol wallet | 4 | Not used |

## Trades

For each order (`drawTrade`):

1. **Trader:** chosen uniformly among the traders that are not building a
   transaction and have fewer than `--chain` (3) orders in flight. If every
   trader is waiting, the arrival is dropped.
   - With several pools, the order is for one of them, chosen uniformly. `--rate` is for all
     pools together.
2. **Value:** a whole number of ADA, drawn log-uniformly from 5 to 2,000.
3. **Direction:** the trader buys the token with probability
   `clamp(0.5 − 5·ln(price/anchor), 0.1, 0.9)`. The anchor is that pool's price
   when the run starts.
   - The direction leans back toward the starting price, as arbitrage keeps a
     mainnet pool near the market price. A 1% rise in price gives about a 5%
     lean toward selling.
   - `--no-anchor` makes every trade 50/50, so the price takes a random walk.
   - `--trend up` makes 9 trades in 10 buys, and `--trend down` sells, so the price runs away.
   - A trader with none of the token buys.
4. **Amount:** what the value is worth at the pool's spot price.
   - It is capped at half of the trader's holding on the input side.
   - A buy also leaves the trader 50 ADA plus the order's 4 ADA overhead.
   - With nothing left to spend, the trader skips its turn.
5. **Slippage:** 0.5% (with probability 0.5), 1% (0.35) or 2% (0.15).
6. **The order:** `SwapExactIn`, not killable, no expiry, with the 2 ADA max
   batcher fee and 2 ADA for the output, as `minswap-liquidity swap` places it.
   It is quoted against the pool as the batcher last left it.

Draws come from mulberry32, seeded by `--seed` or by a fresh seed. The seed
fixes the sequence of draws. The run itself also depends on timing, because
which traders are free depends on confirmations.

## Chaining

An order transaction runs no Plutus script, so a trader's next order can spend
the change of one that is not yet confirmed:

- Each trader keeps its own UTxO set, read from the chain.
- It builds with `availableUtxos` set to that set.
- After submitting, it replaces the set with the SDK's
  `chainResult().available`, keeping only the outputs at its own address. That
  set includes the new change but not the order.

Once none of its orders is in flight, the trader reads its UTxOs from the
chain again. Any failed submit or confirmation does the same.

Batches are not chained. Each batch spends the pool UTxO the last one created,
after that batch has confirmed. Devnet blocks come every second (slot length
1 s, f = 1), so this costs a second or two per batch.

## Batches

The batcher's loop:

- **One batcher for all pools:** it's one wallet, so the pools get their batches one after
  the other, in one process. A failure on one pool doesn't keep the others waiting.
- **Which orders it sees:** every live swap, deposit, withdraw and zap-out order for its
  pools under the order script's payment credential, in reference order (`batch` in
  `minswap-liquidity.md`). This includes orders this run didn't place.
  - A mainnet batcher finds them through an indexer that answers queries by
    payment credential. The devnet's indexer answers that query with nothing,
    so the batcher also reads each trader's own order address (the order
    script with the trader's stake key) and merges the two.
  - It also reads the order address without a stake key, where the
    [vault](vault.md)'s orders wait. Those on pools that this run doesn't trade on get a batch of their own,
    after the others.
  - The first 3-minute run found no orders at all: it placed 55 and filled
    none.
- **Which it fills (`selectFillable`):** orders are added greedily, in that
  order, while the batch still plans.
  - An order whose minimum the earlier ones push out of reach is left pending,
    as Minswap's batcher leaves it.
  - At most `--max-per-batch` (10) orders go in one batch. Batches of 5 to 40
    of the run's real pending swaps all built on the devnet: 40 orders came to
    6,556 bytes and a 2.04 ADA fee. The limit isn't the cause of a smaller
    batch.
- **When a batch won't build:** for the rest of the run, the cap is half the size of
  that batch. It counts as a failure, as does one order alone that won't build.
- **The batch itself:** `buildBatchTx` with the devnet's horizon-capped
  validity range, `vol_fees` None, and each order's full max batcher fee.

## Cancels

- **During the run:** a trader cancels its orders that are still pending after
  `--cancel-after` (5) minutes, as a user does when the price moved past their
  slippage. A trader cancels only when it has nothing in flight, so it builds
  from confirmed UTxOs.
- **At the stop,** the run drains:
  1. It places no new orders.
  2. The batcher keeps going until none of this run's orders is in flight or
     fillable, or for one minute at most.
  3. Then each trader cancels whatever is left of its own orders.

## Stopping

| How | Then |
|---|---|
| `--minutes M` (default 5), `--orders N` | Drain, cancel, summary |
| Ctrl-C or SIGTERM (`stop`) | The same. A second Ctrl-C exits at once, without draining |
| 10 failures in a row | The same, with exit code 1 |

## Records

All records are under `off-chain/minswap/deployed/devnet/simulator/`, so a wiped devnet removes them.

| File | Holds |
|---|---|
| `<runId>.jsonl` | One JSON event per line: `start` (seed, pool, price, growth index), `order`, `batch` (orders, skipped, price, fee), `cancel`, `error`, `stop` |
| `status.json` | The running summary, rewritten every 10 s |
| `service.json` | The service's pid, start time and arguments |
| `service.log` | The service's output, appended across runs |

`start`, `order`, `batch` and `stop` events name their `token`; `cancel` and `error` don't.
With several pools, the summary has the totals and then each pool's own (`pools` in
`status.json`). It covers:
- orders placed, filled and cancelled;
- buys and sells, and the volume in ADA;
- batches, and orders per batch;
- time from submitting an order to its batch confirming (median and p90);
- the price move;
- the pool's growth index over the run, which is the LP fee yield
  ([`minswap-lp-fees.md`](minswap-lp-fees.md)).

## Commands

| Command | Does |
|---|---|
| `just minswap-simulate run [options]` | Runs in the foreground; 5 minutes unless `--minutes`, `--orders` or `--forever` is given |
| `just minswap-simulate run --plan [--seed S]` | Prints 20 drawn trades against the live pool. Builds nothing |
| `just minswap-simulate start [options]` | The same run as a detached service (`--forever` unless a limit is given). Refuses if a service already runs |
| `just minswap-simulate stop` | SIGTERM, waits for the drain, prints the summary |
| `just minswap-simulate status` | Whether the service runs, and its `status.json` |
| `just minswap-simulate logs [-f]` | The last 40 lines of the service log |

A foreground `run` refuses to start while the service runs, because both would batch with account 1.

## Invariants

1. **Devnet only.** The simulator refuses any other network.
2. **Only the chosen pools.** Every order it places is for an ADA/token pool of `--token`.
3. **Only traders trade.** Orders come from accounts 5 to 19, and batches from
   account 1. The protocol wallet and the deployment accounts never place
   orders.
4. **No batch fails because of an order's minimum.** An order is batched only
   if the batch plans with it. The validator applies the same rules.
5. **Traders cancel only their own orders.** Every cancel is signed by the
   order's canceller key.

## Calibration and differences from mainnet

**Taken from mainnet** ([`minswap-lp-fees.md`](minswap-lp-fees.md), 46 sampled batches):
- `vol_fees` None;
- each order's full 2 ADA max batcher fee;
- a single pool per batch, as in 35 of the 46.

Mainnet batches averaged about one order each, because mainnet traffic per
pool is low compared with its 20 s blocks. Here the batch size follows the
rate: at 20 orders a minute with 2 s batches, a batch usually holds one or two.

**Not calibrated:**
- the size distribution of trades, the arrival rate and the slippage choices;
- the anchor, a stand-in for arbitrage against outside markets;
- multi-pool routing (11 of the 46 mainnet batches), and liquidity orders.

**Batches aren't chained.** Mainnet blocks are 20 s apart. Devnet blocks are 1 s apart, so a batcher that waits
for each confirmation keeps the same order-to-fill delay, about one or two
blocks.
