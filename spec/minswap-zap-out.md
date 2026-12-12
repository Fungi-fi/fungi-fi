# Minswap DEX V2: zapping out

> Specification of how fungi-fi builds a Minswap DEX V2 zap-out (remove
> liquidity and receive only one of the pool's assets), on the local devnet and
> on Minswap's own preprod and mainnet deployments. The contracts are
> Minswap's, unchanged, vendored at `vendor/minswap-dex-v2`; the rules below
> are what `lib/amm_dex_v2/order_validation.ak` (`validate_zap_out`,
> `apply_orders`) and `math.ak` (`calculate_zap_out`, `calculate_withdraw`,
> `calculate_amount_out`, `calculate_earned_fee_in`) enforce. A zap-out uses
> the same order → batch path as liquidity, so the cancel and batch
> transactions, the order address, the GlobalSetting rules and the
> input-index rule are those of [`minswap-liquidity.md`](minswap-liquidity.md)
> and are not repeated here. Code: `off-chain/minswap/` (`liquidity.ts`,
> `data.ts`, `txs.ts` section 6, `liquidity-orders.ts`).

## Overview

A zap-out is an order, like a withdrawal:

1. **Order** (the wallet): lock the LP to hand back at the order script, with
   a `ZapOut` step naming which asset to receive and the least the wallet will
   accept of it.
2. **Batch** (a whitelisted batcher): withdraw the LP's share of both assets,
   swap the share of the unwanted asset into the wanted one against the pool
   that withdrawal left, and pay the total to the wallet. The same batch can
   carry swaps, deposits and withdrawals for that pool; each order is priced
   against the pool as the orders before it left it.
3. **Cancel** (the wallet): take an unfilled order back. With an expiry, anyone
   can return it once it has expired ([`minswap-order-expiry.md`](minswap-order-expiry.md)).

The result is the same as a withdrawal followed by a swap, in one order and
one batcher fee, with the trading fee charged on the swapped share only.

| Transaction | Who signs | devnet | preprod / mainnet |
|---|---|---|---|
| order (zap-out) | the wallet | this repo | this repo; the same bytes Minswap's batchers expect |
| cancel | the wallet | this repo | this repo |
| batch | a whitelisted batcher | this repo, as account 1 | Minswap's batchers; this repo refuses (the wallet is not in the GlobalSetting) |

## Data

The `OrderDatum` is as in `minswap-liquidity.md`, with:

```
step = ZapOut = Constr 6 [a_to_b_direction, WithdrawAmountOption, minimum_receive, killable]
a_to_b_direction     : Bool   True (Constr 1): receive only B; False (Constr 0): receive only A
WithdrawAmountOption : WAOSpecificAmount = Constr 0 [lp]           (what fungi-fi writes)
                       WAOAll = Constr 1 [deducted_amount_lp]       (read; the batch uses holdings − deducted)
```

A and B are the pool's sorted pair (ADA first). The CLI takes the asset to
receive and sets the direction from which side of the pool it is.

## Values computed off chain

Ported from `math.ak` and checked against its test vector (`zap-out.test.ts`);
`/` is floor division, reserves are the **datum** reserves.

- **Withdrawal share** (`calculate_withdraw`): `wA = lp · reserve_a / L`,
  `wB = lp · reserve_b / L`, `L = total_liquidity`.
- **Output** (`calculate_zap_out`), receiving B:
  `out = wB + amount_out(reserve_a − wA, reserve_b − wB, wA, f_a)`; receiving
  A: `out = wA + amount_out(reserve_b − wB, reserve_a − wA, wB, f_b)`. The
  internal swap prices against the reserves left after the withdrawal.
- **Trading fee `f`**: the base fee of the side swapped in (`f_a` when
  receiving B), because fungi-fi's batch sends `vol_fees = [None]`, as
  Minswap's mainnet batcher does ([`minswap-lp-fees.md`](minswap-lp-fees.md)). On a pool
  with `allow_dynamic_fee`, Minswap's batchers may add up to 2%, as for swaps
  ([`minswap-swap.md`](minswap-swap.md)); the CLI warns on such pools.
- **Minimum receive**: `floor(out · (10000 − bps) / 10000)`, at least 1 (the
  validator requires `minimum_receive > 0`). `--slippage` default 1%.
- **Order value**: `lp` of the LP asset + `max_batcher_fee` + `output_ada`
  (defaults 2 ADA each).

The builder refuses `lp ≥ total_liquidity` (nothing would be left to swap
against) and an amount whose output rounds to 0.

## Transaction: place a zap-out order

As the withdraw order in `minswap-liquidity.md`: wallet inputs, one output at
the order script payment credential + the wallet's stake credential, inline
`OrderDatum`, value as above; then change. No script runs.

## Batch: what a zap-out does to it

Order output (`validate_zap_out`), to `success_receiver`, value **exactly**:
order value − batcher fee − `lp` of the LP asset + `out` of the received
asset. If `out < minimum_receive`: with `killable` the order is refunded to
`refund_receiver` at order value − fee and the pool is unchanged; without it
the order can't be in a batch.

Pool, receiving B (receiving A is symmetric):

| | datum | value |
|---|---|---|
| reserve A | `− earned_fee_a` | unchanged |
| reserve B | `− out` | `− out` |
| total_liquidity | `− lp` | |
| LP in pool | | `+ lp` |

The A share is withdrawn and swapped straight back in, so it never leaves the
pool's value; only the received asset does. `earned_fee_a = wA · f_a ·
fee_sharing / 10000²` (`calculate_earned_fee_in`), 0 without fee sharing,
leaves the datum reserve but stays in the value (the protocol's share). The
validator also requires the LP amount to be positive and, for `WAOAll`,
`deducted_amount_lp ≥ 0`. The builder refuses an order whose value holds less
LP than it zaps out.

## Invariants

- The wallet hands back exactly `lp` (plus at most `max_batcher_fee`) and
  receives at least `minimum_receive` of one asset, or (killable) gets its
  funds back less the fee, or (cancel) gets everything back.
- A zap-out pays no more than a withdrawal followed by a swap of the unwanted
  share: the swap is priced with the trading fee against the post-withdrawal
  reserves.
- The LP burned from circulation (`total_liquidity − lp`) returns to the
  pool's value, as in a withdrawal.

## CLI

```
just -f off-chain/Justfile minswap-zap-out <assetX> <assetY> <lpAmount|all> <assetOut> [--slippage 1] [--killable] [--expires-in MIN [--max-tip L]] [--max-batcher-fee L] [--output-ada L] [--account N] [--submit]
just -f off-chain/Justfile minswap-liquidity batch <assetX> <assetY> [<txHash#index>…]   (devnet batcher: account 1)
just -f off-chain/Justfile minswap-liquidity orders | cancel <txHash#index>…
```

`minswap-zap-out` is `liquidity-orders.ts zap-out`. `<assetX> <assetY>` name
the pool; `<assetOut>` is the one to receive. It prints the withdrawal share,
the expected output and the minimum; on preprod and mainnet nothing is
submitted without `--submit`.

## Where Minswap's documents and code differ

The code is what runs on chain, so this spec follows it:

- `formula.md` section 5 prices the internal swap against the reserves
  before the withdrawal (`x0`, `y0`). `calculate_zap_out` prices it against
  the reserves left after it (`reserve − wA`, `reserve − wB`), which pays
  slightly less. fungi-fi computes `minimum_receive` with the code's formula;
  a quote from the document's formula would be a little high, and with a
  tight slippage a non-killable order could wait.
- `amm-v2-specs.md` lists the ZapOut step and its output as the code has them.

## Not yet verified on chain

- No zap-out order or a batch filling one has been submitted on any network.
  The checks are offline: `math.ak`'s vector, independently worked outputs,
  order → batch round trips (both directions, fee sharing, zap-out-all,
  killed, swap + zap-out in one batch) whose resulting pool still reads as
  valid, and the step's encoding.
- The batch-level risks in `minswap-liquidity.md` (0-ADA withdrawal, Plutus V2
  script data hash, devnet slot clock) apply unchanged.
- The batcher fee (2 ADA, the full maximum) and the absence of dynamic fees
  were observed on mainnet on 2026-12-11 ([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)).
  Re-run `just minswap-calibrate mainnet` before relying on them.
