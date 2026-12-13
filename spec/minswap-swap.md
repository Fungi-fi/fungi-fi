# Minswap DEX V2: swapping

> Specification of how fungi-fi builds a Minswap DEX V2 swap, on the local
> devnet and on Minswap's own preprod and mainnet deployments. The contracts
> are Minswap's, unchanged, vendored at `vendor/minswap-dex-v2`; the rules
> below are what `lib/amm_dex_v2/order_validation.ak` (`validate_swap_exact_in`,
> `compare_swap_output_value`), `pool_validation.ak`
> (`get_trading_fee_numerator`) and `math.ak` (`calculate_amount_out`,
> `calculate_earned_fee_in`) enforce. A swap uses the same order → batch path
> as liquidity, so the cancel and batch transactions, the order address, the
> GlobalSetting rules and the input-index rule are those of
> [`minswap-liquidity.md`](minswap-liquidity.md) and are not repeated here.
> Code: `off-chain/minswap/` (`liquidity.ts`, `data.ts`, `txs.ts` section 6,
> `liquidity-orders.ts`).

## Overview

A swap is an order, like a deposit:

1. **Order** (the wallet): lock exactly the amount to pay, in one pool asset,
   at the order script, with a `SwapExactIn` step naming the direction and the
   least the wallet will accept in the other asset.
2. **Batch** (a whitelisted batcher): spend the pool and the order, pay the
   output to the wallet, and recreate the pool with its new reserves. The same
   batch can also carry deposits and withdrawals for that pool; each order is
   priced against the pool as the orders before it left it.
3. **Cancel** (the wallet): take an unfilled order back.

Only `SwapExactIn` is built. Minswap's other swap steps (`SwapExactOut`,
`StopLoss`, `OCO`, `PartialSwap`, `SwapMultiRouting`) decode as `Other`; the
batch builder refuses them rather than guessing their output.

| Transaction | Who signs | devnet | preprod / mainnet |
|---|---|---|---|
| order (swap) | the wallet | this repo | this repo; the same bytes Minswap's batchers expect |
| cancel | the wallet | this repo | this repo |
| batch | a whitelisted batcher | this repo, as account 1 | Minswap's batchers; this repo refuses (the wallet is not in the GlobalSetting) |

## Data

The `OrderDatum` is as in `minswap-liquidity.md` (canceller = the wallet's
key, receivers = the wallet with `EODNoDatum`, no expiry), with:

```
step = SwapExactIn = Constr 0 [a_to_b_direction, SwapAmountOption, minimum_receive, killable]
a_to_b_direction : Bool   True (Constr 1): pay asset A, receive B; False (Constr 0): pay B, receive A
SwapAmountOption : SAOSpecificAmount = Constr 0 [amount_in]   (what fungi-fi writes)
                   SAOAll = Constr 1 [deducted_amount]          (read; the batch spends holdings − deducted)
```

A and B are the pool's sorted pair (ADA first), so the direction is set by
which side of the pool the paid asset is, not by the order the user typed.

## Values computed off chain

Ported from `math.ak` and checked against its test vectors (`swap.test.ts`);
`/` is floor division.

- **Output** (`calculate_amount_out`):
  `out = (10000 − f) · in · reserve_out / (10000 · reserve_in + (10000 − f) · in)`,
  using the **datum** reserves.
- **Trading fee `f`** (`get_trading_fee_numerator`): the pool's
  `base_fee_{a,b}_numerator` for the paid side, because fungi-fi's batch sends
  `vol_fees = [None]`, as Minswap's mainnet batcher does and as no mainnet pool
  allows anything else today ([`minswap-lp-fees.md`](minswap-lp-fees.md)). On
  a pool with `allow_dynamic_fee`, a batcher may send
  `Some(vol)` with `vol` up to `max_vol_fee_numerator` (200, i.e. 2%), and the
  fee becomes `base + vol`. The quote can't know that, so the CLI warns on such
  pools; slippage must cover it or a non-killable order waits.
- **Minimum receive**: `floor(out · (10000 − bps) / 10000)`, at least 1 (the
  validator requires `minimum_receive > 0`). `--slippage` is a percentage,
  default 1.
- **Order value**: `amount_in` of the paid asset + `max_batcher_fee` +
  `output_ada` (defaults 2 ADA each). When ADA is paid, it is all lovelace.
- **Price impact** (shown only): how far `out` is below the spot amount
  `in · reserve_out / reserve_in`, trading fee included.

## Transaction: place a swap order

As the deposit/withdraw order in `minswap-liquidity.md`: wallet inputs, one
output at the order script payment credential + the wallet's stake
credential, inline `OrderDatum`, value as above; then change. No script runs.

## Batch: what a swap does to it

Order output (`compare_swap_output_value`), to `success_receiver`, value
**exactly**: order value − batcher fee − `amount_in` of the paid asset +
`out` of the other. If `out < minimum_receive`: with `killable` the order is
refunded to `refund_receiver` at order value − fee and the pool is unchanged;
without it the order can't be in a batch.

Pool, A → B (B → A is symmetric):

| | datum | value |
|---|---|---|
| reserve A | `+ in − earned_fee_in` | `+ in` |
| reserve B | `− out` | `− out` |
| total_liquidity / LP in pool | unchanged | unchanged |

`earned_fee_in = in · f · fee_sharing / 10000²` (`calculate_earned_fee_in`), 0
when `fee_sharing_numerator_opt` is `None`. That cut stays in the pool's value
but leaves its datum reserve: it is the protocol's share, which LP holders
don't own. Every other rule (validity window, withdrawal redeemer, input
indexes, pool value form) is the batch's in `minswap-liquidity.md`.

The validator also requires `amount_in > 0`, and for `SAOAll`
`deducted_amount ≥ 0`. The builder refuses an order whose value holds less
than `amount_in` plus the fee, since no output could match.

## Invariants

- The wallet pays exactly `amount_in` (plus at most `max_batcher_fee`) and
  receives at least `minimum_receive`, or (killable) gets its funds back less
  the fee, or (cancel) gets everything back.
- The datum's `reserve_a · reserve_b` never falls in a swap without fee
  sharing: the fee stays in the pool and `out` rounds down.
- Swaps mint, burn and move no LP.

## CLI

```
just -f off-chain/Justfile minswap-swap <assetIn> <amountIn> <assetOut> [--slippage 1] [--killable] [--max-batcher-fee L] [--output-ada L] [--account N] [--submit]
just -f off-chain/Justfile minswap-liquidity batch <assetX> <assetY> [<txHash#index>…]   (devnet batcher: account 1)
just -f off-chain/Justfile minswap-liquidity orders | cancel <txHash#index>…
```

`minswap-swap` is `liquidity-orders.ts swap`. Assets are `ada` or
`<policyId>.<tokenNameHex>`; amounts are in the smallest unit. It prints the
quote, minimum, fee and price impact; on preprod and mainnet nothing is
submitted without `--submit`.

## Where Minswap's documents and code differ

Nothing for `SwapExactIn`: `amm-v2-specs.md` and `formula.md` section 1 agree
with `validate_swap_exact_in` and `calculate_amount_out`.

## Not yet verified on chain

- No swap order or a batch filling one has been submitted on any network.
  The checks are offline: `math.ak`'s vectors, independently worked swap
  outputs, order → batch round trips (both directions, fee sharing, swap-all,
  killed, swap + deposit in one batch) whose resulting pool still reads as
  valid, and the step's encoding.
- The batch-level risks in `minswap-liquidity.md` (0-ADA withdrawal, Plutus V2
  script data hash, devnet slot clock) apply unchanged.
- The batcher fee (2 ADA, the full maximum) and the absence of dynamic fees
  were observed on mainnet on 2026-12-11 ([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)).
  Re-run `just minswap-calibrate mainnet` before relying on them.
