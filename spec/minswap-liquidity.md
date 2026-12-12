# Minswap DEX V2: adding and removing liquidity

> Specification of how fungi-fi builds Minswap DEX V2's deposit and withdraw
> transactions, on the local devnet and on Minswap's own preprod and mainnet
> deployments. The contracts are Minswap's, unchanged, vendored at
> `vendor/minswap-dex-v2`; the rules below are what
> `validators/order_validator.ak`, `validators/pool_validator.ak` and
> `lib/amm_dex_v2/{order_validation,pool_validation,math}.ak` enforce. Pools
> come from [`minswap-create-pool.md`](minswap-create-pool.md); the devnet
> deployment from [`minswap-deployment.md`](minswap-deployment.md). Code:
> `off-chain/minswap/` (`liquidity.ts`, `data.ts`, `txs.ts` section 6,
> `liquidity-orders.ts`).

## Overview

A wallet never spends a Minswap V2 pool. Adding or removing liquidity takes
two transactions by two different parties:

1. **Order** (the wallet): lock the deposit (assets A and/or B) or the LP to
   withdraw at the **order script**, with a datum saying what to do, the
   slippage floor, who gets the result, and the most the batcher may charge.
2. **Batch** (a batcher): spend the pool and one or more orders together,
   pay each order's result to its receiver, and recreate the pool with its
   new reserves. Only batchers listed in the deployment's GlobalSetting can
   sign this.

Until a batch fills it, the owner can **cancel** an order and take the funds
back (a third transaction, by the wallet).

Swaps and zap-outs are orders too and go through the same cancel and batch
transactions; their steps and arithmetic are in [`minswap-swap.md`](minswap-swap.md)
and [`minswap-zap-out.md`](minswap-zap-out.md). Any order may carry an expiry,
after which no batch fills it and anyone may return it:
[`minswap-order-expiry.md`](minswap-order-expiry.md).

## Same transaction on every network

The builders never branch on the network; they take a deployment from
`deriveMinswap` and reference-script locations, exactly as in
`minswap-create-pool.md` (devnet: `off-chain/minswap/deployed/devnet/`;
preprod and mainnet: Minswap's published files under
`vendor/minswap-dex-v2/deployed/<network>/`, with the LP policy id checked).

| Transaction | Who signs | devnet | preprod / mainnet |
|---|---|---|---|
| order (deposit / withdraw) | the wallet | this repo | this repo; identical bytes to what Minswap's batchers expect |
| cancel | the wallet | this repo | this repo |
| batch | a whitelisted batcher | this repo, as account 1 (`deploy.ts`) | Minswap's batchers; this repo refuses, since the wallet is not in the GlobalSetting |

The batch builder is still written against the validators, not against the
devnet: it reads the batchers list from the GlobalSetting UTxO and signs only
if the wallet is in it.

## Actors

| Actor | Role |
|---|---|
| Liquidity provider | Any wallet. Places and cancels its own orders; receives LP (deposit) or A and B (withdraw) |
| Batcher | A key or script listed in `GlobalSetting.batchers`. Fills orders and takes a fee of at most each order's `max_batcher_fee` |

## Assets

| Asset | Where |
|---|---|
| Asset A, asset B | The pool's pair, sorted (ADA first if present) |
| LP token | Authen policy, name `sha3_256(sha3_256(A) ‖ sha3_256(B))`; minted once at pool creation (`MAX_INT64`), then moved in and out of the pool by batches. Nothing is minted or burned here |
| Pool NFT `MSP` | Stays in the pool output |

## Data

`OrderDatum = Constr 0 [canceller, refund_receiver, refund_receiver_datum,
success_receiver, success_receiver_datum, lp_asset, step, max_batcher_fee,
expiry_setting_opt]` (`types.ak`). What fungi-fi writes:

| Field | Value |
|---|---|
| canceller | `OAMSignature(wallet payment key hash)` (Constr 0) |
| refund_receiver, success_receiver | the wallet's own address (payment and stake credential) |
| refund/success_receiver_datum | `EODNoDatum` (Constr 0) |

With `--script`, the owner is a script instead: canceller
`OAMSpendScript`, receivers the script's address with a chosen receiver
datum, and funds from the script's UTxOs
([`minswap-script-owner.md`](minswap-script-owner.md)).
| lp_asset | the pool's LP asset |
| step | `Deposit` (Constr 4) or `Withdraw` (Constr 5), below; `SwapExactIn` (Constr 0) in `minswap-swap.md`; `ZapOut` (Constr 6) in `minswap-zap-out.md` |
| max_batcher_fee | `--max-batcher-fee`, default 2 ADA |
| expiry_setting_opt | `None` (Constr 1): no expiry; with `--expires-in`, `Some((time, max_tip))` = `Constr 0 [[time, max_tip]]` (`minswap-order-expiry.md`) |

```
Deposit  = Constr 4 [DAOSpecificAmount = Constr 0 [amount_a, amount_b], minimum_lp, killable]
Withdraw = Constr 5 [WAOSpecificAmount = Constr 0 [lp], minimum_asset_a, minimum_asset_b, killable]
killable : Bool (False = Constr 0: wait; True = Constr 1: refund if slippage fails)
```

Redeemers: order `ApplyOrder` = Constr 0, `CancelOrderByOwner` = Constr 1,
`CancelExpiredOrderByAnyone` = Constr 2 (`minswap-order-expiry.md`);
pool `Batching` = Constr 0; pool batching (a withdrawal redeemer)
`PoolBatchingRedeemer = Constr 0 [batcher_index, orders_fee: List<Int>,
input_indexes: ByteArray, pool_input_indexes_opt: None, vol_fees: [vol]]`,
where `vol` is `None` unless `batch --vol-fee N` sends `Some(N)`
([`minswap-lp-fees.md`](minswap-lp-fees.md)).

## Values computed off chain

All ported line for line from `math.ak` and checked against its test vectors
(`liquidity.test.ts`). Aiken's `/` is floor division, and so is the port's.

- **Deposit LP** (`calculate_deposit_amount`): if the deposit matches the pool
  ratio, `amount_a * L / reserve_a`. Otherwise part of the over-supplied side
  is swapped first (`calculate_deposit_swap_amount`, a quadratic solved with
  `calculate_sqrt`), so one-sided deposits work. The datum reserves, not the
  value reserves, are used.
- **Withdraw** (`calculate_withdraw`): `lp * reserve / L` for each side.
- **Slippage**: `minimum = floor(expected * (10000 - bps) / 10000)`, at least
  1 (the validator requires `minimum_lp > 0`, `minimum_asset_a > 0`,
  `minimum_asset_b > 0`). `--slippage` is a percentage, default 1.
- **Order value**: deposit = A + B + `max_batcher_fee` + `output_ada`;
  withdraw = LP + `max_batcher_fee` + `output_ada`. `output_ada` (default
  2 ADA, as in Minswap's sample batcher) is what carries the result back,
  because the batch output's value is fixed exactly and can't be topped up.

## Transaction: place an order

| | |
|---|---|
| Inputs | the wallet's UTxOs |
| Outputs | **order**: order script payment credential + the wallet's stake credential (enterprise if the wallet has none); inline `OrderDatum`; value as above (topped up to min-UTxO if ever short). Then change |
| Scripts run | none |

The stake part of the order address is a convention, not a rule: no
validator reads it. It keeps ADA waiting in an order delegated to its owner,
and is what Minswap's interface does.

## Transaction: cancel

| | |
|---|---|
| Reference inputs | the order script |
| Inputs | the wallet's orders, redeemer `CancelOrderByOwner`; wallet UTxOs for the fee |
| Required signer | the wallet's payment key |
| Outputs | change to the wallet |

The order validator checks only that the canceller authorised it (for
`OAMSignature`: the key is in `extra_signatories`).

## Transaction: batch (one pool)

| | |
|---|---|
| Reference inputs | GlobalSetting UTxO (authen script address, holds `MSGS`); pool, order and pool-batching scripts |
| Inputs | pool (`Batching`); orders (`ApplyOrder`); the batcher's UTxOs |
| Withdrawal | 0 ADA from the pool-batching script's reward address, redeemer `PoolBatchingRedeemer` (the batching rules run here) |
| Required signer | the batcher's key |
| Validity | finite at both ends, at most 10 minutes wide (`from = now − 20 s`, `to = from + 540 s`, capped on the devnet as below); its midpoint must not be after any order's expiry |
| Mint | nothing |
| Outputs, in order | one per order, in processing order: to `success_receiver` (filled) or `refund_receiver` (killed), value **exactly** as below; then the pool, same address, new value and datum; then change |

Order output values (`validate_deposit`, `validate_withdraw`; swaps in
`minswap-swap.md`, zap-outs in `minswap-zap-out.md`):

- deposit filled: order value − fee − A − B + LP
- withdraw filled: order value − fee − LP + A out + B out
- killed (slippage not met and `killable`): order value − fee. A
  non-killable order that misses its slippage can't be in a batch at all.

Pool output (`get_batching_pool`): value exactly `MSP` + reserve A + reserve
B + LP still in the pool + 4.5 ADA (the ADA reserve, when A is ADA, sits on
top). Datum unchanged except `total_liquidity`, `reserve_a`, `reserve_b`.
The LP in the pool moves opposite to `total_liquidity`.

Rules the builder meets:

- The batcher is `GlobalSetting.batchers[batcher_index]` and signs.
- An output to a script receiver carries the datum the order names (none,
  the hash, or the inline datum from the datum store); a key receiver's gets
  none ([`minswap-script-owner.md`](minswap-script-owner.md)).
- `orders_fee[k]` is in `1..max_batcher_fee` of the k-th order (this
  batcher takes the full max, as Minswap's mainnet batcher does).
- **Input indexes.** Every input that is neither the pool nor the batcher's
  is an order, and the ledger sorts inputs by (tx hash, index). The validator
  processes `order_inputs[input_indexes[k]]` as the k-th order, and matches
  it to the k-th output. So `input_indexes[k]` is the ledger position of the
  k-th order, and order outputs come first in the transaction.
- One pool per batch, so `pool_input_indexes_opt = None` and `vol_fees` has
  one entry: `None` by default, as on mainnet, where no pool allows a dynamic
  fee. Minswap's mainnet batcher also routes 2–3 pools in one batch; fungi-fi
  doesn't ([`minswap-lp-fees.md`](minswap-lp-fees.md#still-not-like-mainnet)).
- The validity range is 540 s from `now − 20 s`, the same 9 minutes as
  Minswap's mainnet batcher ([`minswap-order-expiry.md`](minswap-order-expiry.md)).
  Its upper bound must also lie within the chain's forecast horizon, the
  stability window of 3k/f slots past the tip, or the node can't evaluate the
  scripts (Ogmios `PastHorizon`). That is 36 hours on mainnet and preprod, but
  300 s on the devnet (k = 100, f = 1, from the live genesis). So the bound is
  capped at `now + horizon − 30 s`, which on the devnet gives
  `now + 270 s`: a 290 s range with its midpoint at `now + 125 s`. Found on the
  first devnet batch: `to` at slot 39055, horizon at slot 39000.

## Invariants

- A wallet's funds leave an order only to its own receivers (fill or kill)
  or back to it (cancel).
- What one LP token is worth never drops because of a batch: deposits mint
  LP rounded down, withdrawals pay out rounded down.
- LP in the pool + circulating LP = `MAX_INT64` + 10 burned at creation;
  batches never mint or burn.

## CLI

```
just -f off-chain/Justfile minswap-liquidity pool ada <policyId>.<nameHex>
just -f off-chain/Justfile minswap-liquidity deposit ada 100000000 <policyId>.<nameHex> 500000 [--slippage 1]
just -f off-chain/Justfile minswap-liquidity withdraw ada <policyId>.<nameHex> <lpAmount|all>
just -f off-chain/Justfile minswap-liquidity orders
just -f off-chain/Justfile minswap-liquidity cancel <txHash#index>…
just -f off-chain/Justfile minswap-liquidity cancel-expired [<txHash#index>…]
just -f off-chain/Justfile minswap-liquidity batch ada <policyId>.<nameHex> [<txHash#index>…]
```

Every order command also takes `--expires-in MINUTES [--max-tip LOVELACE]`
(`minswap-order-expiry.md`). `zap-out` is in `minswap-zap-out.md`.

Devnet when the devnet is up (submits; `batch` defaults to account 1);
otherwise `CARDANO_NETWORK=preprod|mainnet`, which prints the plan and the
fee and submits only with `--submit`. `batch` with no order references finds
the pool's orders by the order script's payment credential, which needs an
indexer that answers credential queries; naming the orders always works.

## Where Minswap's documents and code differ

The code is what runs on chain, so this spec follows it:

- `amm-v2-specs.md` 3.4.4 says the pool holds 3 ADA; `utils.min_pool_ada`
  is 4.5 ADA (as for pool creation).
- 3.4.4 lists a `license_index` in the pool batching redeemer; `types.ak`
  has none.
- 3.3.6.3 says the GlobalSetting must be the first reference input; the code
  finds it anywhere among the reference inputs (by the authen script's
  payment credential). Since the ledger sorts reference inputs, the builder
  can't choose its position anyway.
- Minswap's sample TypeScript writes an order expiry as `Constr 0 [time,
  tip]`, while aiken v1.0 encodes `Option<(Int, Int)>` as `Constr 0 [[time,
  tip]]`. Run against the deployed scripts, only the list form can be spent;
  an order in the flat form is locked for good. fungi-fi writes the list form
  and refuses the flat one ([`minswap-order-expiry.md`](minswap-order-expiry.md)).

## Not yet verified on chain

- No order, cancel or batch transaction has been submitted on any network.
  The checks so far are offline: the arithmetic against Minswap's test
  vectors, order → batch round trips that the resulting pool still reads as
  valid, and the data encodings.
- Whether the SDK's script evaluation and the devnet accept the batch's
  0-ADA withdrawal from the pool-batching reward address (registered by
  `deploy.ts stake`), and the same Plutus V2 script-data-hash risk as the
  deployment's init transaction.
- The validity range assumes the devnet's slot clock tracks wall time.
- `max_batcher_fee` 2 ADA and `output_ada` 2 ADA come from Minswap's sample
  batcher. On 2026-12-11 every sampled mainnet order set a 2 ADA maximum and
  Minswap's batcher took all of it ([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)).
  Too low a maximum and the order waits.
