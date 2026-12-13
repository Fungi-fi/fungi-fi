# Devnet starting pools

> Specification of the Minswap DEX V2 pools the devnet starts with: copies of
> the largest mainnet pools, built from the test tokens
> ([`devnet-tokens.md`](devnet-tokens.md)). Devnet only. Code:
> `off-chain/minswap/devnet-pools.ts` (library), `off-chain/minswap/pools-config.ts`
> (makes and shows the list), and the `pools` step of `off-chain/minswap/deploy.ts`.

## Overview

Simulations should see the market mainnet LPs see: the same prices, the same
depth, so the same slippage, and the same fee settings, so the same yield per
trade. So the devnet's pools are not invented. Each one copies a mainnet pool
read from Koios by `calibrate.ts` ([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)):

- **ADA pools.** The largest mainnet ADA pools, by ADA reserve. Each pool's
  token is stood in for by a test token: TKN*n* copies the token of the *n*-th
  sampled ADA pool. The devnet pool has mainnet's reserves (in the smallest
  unit, so the price is the same), base fees and fee sharing.
- **Pools without ADA.** The largest mainnet pools that pair two tokens, by ADA
  value: twice the smaller side's value at its token's ADA-pool price. A
  token's ADA pool prices it only if it holds at least 10,000 ADA, so a thin
  pool can't make an obscure pair look large. Every token in these pairs gets
  an ADA pool too; a token not among the largest ADA pools gets the next test
  token index (TKN10 onwards). The devnet pool keeps mainnet's reserve and fee
  on its first side. Its second side is set at the price the two tokens' devnet
  ADA pools give, so the devnet opens with no arbitrage between pools. Mainnet
  itself is never quite arbitraged: the gap is printed and recorded per pool,
  and was under 1% for every pair in the current list.

Each pool is set up the way a mainnet pool is, in two transactions by two
parties:

1. **Create** (any wallet; here the liquidity provider). Minswap's factory
   requires equal base fees on both sides, no fee sharing and the dynamic fee
   off ([`minswap-create-pool.md`](minswap-create-pool.md)). The devnet pool is
   created at the base fee of mainnet's first side (for ADA pools, the ADA
   side).
2. **UpdatePoolFee** (the GlobalSetting's `pool_fee_updater`; on the devnet,
   account 0). Sets mainnet's base fees, which may differ per side (ADA/MIN:
   30/100), and mainnet's fee sharing. Every mainnet pool has fee sharing, so
   every devnet pool gets this transaction.
3. **UpdateDynamicFee** (`pool_dynamic_fee_updater`), only if the mainnet pool
   allows the dynamic fee. None does in the current snapshot.

## Actors

| Actor | Account | Role |
|---|---|---|
| Liquidity provider | 3 | Creates the pools and supplies their reserves. Receives the creator LP (`total_liquidity − 10`) of every pool |
| Admin | 0 | Holds `pool_fee_updater` and `pool_dynamic_fee_updater` in the devnet's GlobalSetting; signs the fee updates. On mainnet these are Minswap's keys |

The liquidity provider's ADA comes from the faucet: the `pools` step tops the
wallet up to the reserves of every pool it is about to create, plus 4.5 ADA per
pool (the pool output's minimum) and 10 ADA per pool for fees and change. The
current list needs about 20.6 million ADA.

## The list

Made once by `pools-config.ts generate` from `calibration/mainnet.json` and
committed as `off-chain/minswap/devnet-pools.json`. Taking a new snapshot does
not change it; `generate --force` does. Snapshot of 2026-12-12:

| Devnet pool | Copies | Created at | Fees set to (A/B) | Fee sharing |
|---|---|---|---|---|
| ADA/TKN0 | ADA/NIGHT | 30 | 30/30 | 1666 |
| ADA/TKN1 | ADA/MIN | 30 | 30/100 | 3333 |
| ADA/TKN2 | ADA/USDM | 75 | 75/75 | 3666 |
| ADA/TKN3 | ADA/USDA | 30 | 30/30 | 1666 |
| ADA/TKN4 | ADA/SNEK | 100 | 100/100 | 3666 |
| ADA/TKN5 | ADA/STRIKE | 100 | 100/100 | 1666 |
| ADA/TKN6 | ADA/FLDT | 80 | 80/80 | 1666 |
| ADA/TKN7 | ADA/ASCEND | 100 | 100/100 | 1666 |
| ADA/TKN8 | ADA/Infinity Rising | 30 | 30/30 | 1666 |
| ADA/TKN9 | ADA/HOSKY | 50 | 50/50 | 1666 |
| ADA/TKN10 | ADA/USDCx | 185 | 185/125 | 1666 |
| TKN0/TKN4 | NIGHT/SNEK | 100 | 100/100 | 3666 |
| TKN0/TKN10 | NIGHT/USDCx | 30 | 30/30 | 1666 |
| TKN1/TKN2 | MIN/USDM | 30 | 30/30 | 1666 |
| TKN10/TKN5 | USDCx/STRIKE | 100 | 100/100 | 1666 |
| TKN0/TKN1 | NIGHT/MIN | 30 | 30/30 | 1666 |

Fees in the table follow mainnet's side order. On the devnet the factory sorts
a pair by policy id, so a pool without ADA may have its sides the other way
round; each fee stays with its token.

`devnet-pools.json` holds:

- `source`: the snapshot file and when it was fetched.
- `tokens`: for each test token index, the mainnet token it copies (label,
  policy id, token name).
- `pools`: per pool, its two sides (`"ada"` or a token index, the amount in
  the smallest unit as a string, and that side's target base fee), the
  creation fee, the fee sharing (or `null`), whether the dynamic fee is
  allowed, and `mirrors`: the mainnet pool's label, UTxO, LP name and
  reserves, with a note on the price gap for pools without ADA.

## Records

| File | Committed | Holds |
|---|---|---|
| `off-chain/minswap/devnet-pools.json` | yes | The list above |
| `off-chain/minswap/deployed/devnet/pools.json` | no, per chain | Per pool: LP name, the units of its two assets, the mainnet pool it copies, its starting reserves, `total_liquidity` and creator LP, and every confirmed `CreatePool`, `UpdatePoolFee` and `UpdateDynamicFee` transaction with its time |

The chain, not the record, decides what is left to do: the step looks each
pool up by its LP name.

## Transactions

The create-pool and UpdatePoolFee transactions are Minswap's, built by the same
code as `minswap-pool create` and `minswap-pool-admin update-fee`
([`minswap-create-pool.md`](minswap-create-pool.md), [`minswap-lp-fees.md`](minswap-lp-fees.md)).
One pool per transaction, as on mainnet. After each one the step waits until
the indexer shows its output before building the next, since each pool spends
a factory UTxO the previous pool may have replaced.

## Commands

| Command | Does |
|---|---|
| `just minswap-calibrate mainnet --save` | Read-only. Refreshes the snapshot, including the largest pools without ADA (`--top-pairs N`, default 5) and their tokens' ADA pools |
| `just minswap-pools-config [show]` | Prints the list, each pool's amounts and fees, and the ADA it needs. Offline |
| `just minswap-pools-config generate [--force]` | Writes `devnet-pools.json` from the snapshot, and adds any tokens it needs to `devnet-tokens.json` |
| `just minswap tokens` | Mints tokens added to `devnet-tokens.json` that this chain has not minted |
| `just minswap pools` | Funds the liquidity provider if needed, then creates each missing pool and sets its fees. Also part of `just minswap all`, after `tokens` |
| `just minswap check` | Per pool: exists, and has its target fees (`FAIL` otherwise); prints its reserves, which trading moves |

## Invariants

1. **Mainnet prices.** An ADA pool starts with mainnet's reserves, so the same
   price in the smallest unit. A pool without ADA starts at the price its two
   ADA pools imply.
2. **Mainnet fees.** After the step, every pool's base fees, fee sharing and
   dynamic-fee flag equal its mainnet original's, as recorded in the list.
3. **Nothing half-built for want of funds.** The step checks that the
   liquidity provider holds every token amount and, after any top-up, the ADA
   for all pools it is about to create, before it creates the first.
4. **Re-runnable.** A pool that exists with its target settings is skipped; one
   that exists with other settings gets only the fee update.
5. **Within supply.** `generate` refuses a list that needs more of a token than
   its initial supply. A token it adds gets a power of ten: at least
   10^15, and at least ten times what the pools need.

## Differences from mainnet

- **Protocol fee balance.** Mainnet pools hold fee sharing not yet withdrawn.
  Devnet pools start with none.
- **LP supply.** A mainnet pool's `total_liquidity` has grown past
  `√(reserve_a · reserve_b)` from fees. A devnet pool starts at exactly that
  value, so its LP is worth what its reserves are worth, with no history.
- **Decimals.** The test tokens all have 6 decimals in `devnet-tokens.json`.
  That is a label only; amounts are copied in the smallest unit, so prices
  match whatever the mainnet token's decimals are.
- **One LP.** Every devnet pool's LP is held by the liquidity provider; on
  mainnet it is spread across many wallets. That matters for no validator.
- **The snapshot ages.** Mainnet's reserves and ranking move (between the
  2026-12-11 and 2026-12-12 readings ADA/HOSKY replaced ADA/IAG as tenth).
  The list stays as generated until regenerated.
