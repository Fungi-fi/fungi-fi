# Minswap DEX V2: how liquidity providers earn, and the pool's fee admin

> Specification of where the yield of a Minswap DEX V2 liquidity position comes
> from, how fungi-fi measures it, and the three fee-admin transactions
> (UpdatePoolFee, UpdateDynamicFee, WithdrawFeeSharing). It also records how
> fungi-fi copies Minswap's own operating choices from mainnet and preprod onto
> the devnet. The contracts are Minswap's, unchanged, vendored at
> `vendor/minswap-dex-v2`. The rules come from:
> - `lib/amm_dex_v2/math.ak`: `calculate_amount_out`, `calculate_earned_fee_in`,
>   `calculate_withdraw`;
> - `pool_validation.ak`: `get_trading_fee_numerator`, `get_batching_pool`,
>   `validate_update_pool_parameters`, `validate_withdraw_fee_sharing`,
>   `has_only_pool_and_author`;
> - `order_validation.ak`: the reserve updates of each order step;
> - `validators/pool_validator.ak`: `UpdatePoolParameters`, `WithdrawFeeSharing`;
> - `utils.ak`: `authorize_pool_license`, and the constants.
>
> Code, in `off-chain/minswap/`:
> - `fees.ts`: the yield model and the admin plans;
> - `liquidity.ts`: `effectiveTradingFee`, and `applyOrders` with a vol fee;
> - `data.ts`: the pool redeemers, `decodeGlobalSetting`,
>   `decodePoolBatchingRedeemer`;
> - `txs.ts`: the admin builders and `batchValidity`;
> - `calibration.ts` and `calibrate.ts`: the mainnet and preprod reading;
> - `pool-admin.ts`: the admin CLI;
> - `liquidity-orders.ts`: `pool`, `position`, `batch --vol-fee`.

## Overview

A Minswap LP is never paid. There is no claim or harvest operation: the pool
redeemers are `Batching`, `UpdatePoolParameters` and `WithdrawFeeSharing`, and
none of them pays LPs. Instead, every swap leaves part of its input in the pool
without pricing it, and `total_liquidity` stays the same, so each LP token is
worth slightly more afterwards. An LP collects that value by withdrawing or
zapping out ([minswap-liquidity.md](minswap-liquidity.md),
[minswap-zap-out.md](minswap-zap-out.md)).

Three fee settings in the pool datum decide how much stays with the LPs:

| Setting | Datum field | Range | Set by |
|---|---|---|---|
| Trading fee, per input side | `base_fee_a_numerator`, `base_fee_b_numerator` (/10000) | 5–2000 each (0.05–20%); equal at creation, may differ after | factory at creation; UpdatePoolFee |
| Protocol's cut of that fee ("fee sharing") | `fee_sharing_numerator_opt` (/10000 of the fee) | None, or 1666–5000 (16.66–50%) | None at creation; UpdatePoolFee |
| Whether a batcher may add a vol fee | `allow_dynamic_fee` | Bool | False at creation; UpdateDynamicFee |

| Transaction | Who signs | devnet | preprod / mainnet |
|---|---|---|---|
| UpdatePoolFee | `pool_fee_updater` | this repo, account 0 | Minswap's key; this repo refuses before building |
| UpdateDynamicFee | `pool_dynamic_fee_updater` | this repo, account 0 | Minswap's key; refused |
| WithdrawFeeSharing | `fee_sharing_taker` | this repo, account 0 | Minswap's key; refused |

## Where a swap's input goes

A swap of `in` on side X (A→B uses fee A; B→A uses fee B) with trading fee
`f` and fee sharing `fs`:

- `out = floor((10000 − f) · in · reserve_out / (10000 · reserve_in + (10000 − f) · in))`.
  Only `(10000 − f)/10000` of the input is priced.
- `earned = floor(in · f · fs / 10000²)` (`calculate_earned_fee_in`), or 0
  when fee sharing is None.
- datum `reserve_in += in − earned`, datum `reserve_out −= out`.
- UTxO value reserve: `+= in`, `−= out`.
- `total_liquidity` is unchanged.

So the input splits three ways:

| Part | Amount | Ends up |
|---|---|---|
| priced | `in · (10000 − f)/10000` | the LPs' reserve; it pays for `out` |
| LP fee | `in · f/10000 − earned` (plus rounding) | the LPs' reserve, unpriced: this is the yield |
| protocol's cut | `earned` | the pool's value, **not** its datum reserve, until WithdrawFeeSharing |

Worked example (`fees.test.ts`): 1000 ADA / 5,000,000 TOKEN, `f = 30`,
`fs = 1666`, 10 ADA in.
- trading fee 30,000 lovelace: protocol 4,998, LPs 25,002;
- out 49,357 TOKEN;
- datum reserve A `1,010,000,000 − 4,998`; value reserve A `1,010,000,000`.

The same split applies to every order step that swaps:
- the swapped share of an unbalanced deposit (`calculate_earned_fee_in_fraction`);
- the swapped share of a zap-out;
- SwapExactOut, partial swaps and routing.

A balanced deposit or a plain withdrawal pays no trading fee.

**The batcher fee is not yield.** `orders_fee` comes out of each order's ADA and
never enters the pool (`get_batching_pool` requires the pool value to equal
exactly NFT + value reserves + LP + 4.5 ADA). For fungi-fi, as a depositor,
it is a cost of 2 ADA per order on mainnet (see Calibration).

**The vol fee.** When the batch redeemer carries `Some(v)` and the pool allows
a dynamic fee, the fee on **both** sides becomes `base + v`:
- `v` must be in 0–200;
- the sum must be in 5–2000, or the batch fails (it is not capped);
- the protocol's cut is taken on the sum.

When the pool doesn't allow a dynamic fee, `v` is ignored without being checked.

## What an LP owns, and the yield measure

- **LP-owned assets are the datum reserves.** The pool UTxO's value is larger by:
  - the protocol's unwithdrawn cut;
  - 4.5 ADA on the ADA side (`min_pool_ada`).

  The datum calls `reserve_a`/`reserve_b` the "balance of Liquidity Providers".
- **Position.** `lp` tokens are worth `calculate_withdraw`:
  `(floor(lp · reserve_a / L), floor(lp · reserve_b / L))`, where
  `L = total_liquidity`. That is exactly what a Withdraw pays, before the
  batcher fee (`lpPosition`).
- **Locked LP.** 10 LP (`default_burn_liquidity`) stay in the pool from
  creation. They count in `L` and earn fees no one can withdraw. Circulating LP
  is `L − 10`.
- **Growth index:** `sqrt(reserve_a · reserve_b) / L` (`growthIndex`, scaled by
  1e18). It is the geometric value of one LP token:
  - a price move alone doesn't change it;
  - deposits and withdrawals scale both reserves with `L` and leave it level,
    or move it up very slightly, because rounding favours the pool;
  - the LP fee raises it, and so does a Donation.

  Its growth between two readings of the same pool (`feeGrowth`) is therefore
  the LP fee yield over that time, net of the protocol's cut and before
  impermanent loss. In the worked example the index rises by 1.4943e-5 with
  no fee sharing and by 1.2469e-5 with 1666. `annualise` compounds that growth
  to a yearly rate. It is a projection, not a promise.
- **Fee changes.** UpdatePoolFee and UpdateDynamicFee can change a pool's fees
  at any time. A yield estimate is only as current as the datum it read.

## Transaction: UpdatePoolFee (spec 3.4.5)

| | |
|---|---|
| Reference inputs | GlobalSetting UTxO; pool reference script |
| Inputs | the pool UTxO, redeemer `UpdatePoolParameters(UpdatePoolFee)` = `Constr 1 [Constr 0 []]`; the signer's key-address UTxOs |
| Signer | `pool_fee_updater` (`PAMSignature`: in `extra_signatories`) |
| Mint | none |
| Outputs | the pool output at the same address, **same value**, inline datum with new `base_fee_a/b_numerator` and `fee_sharing_numerator_opt`; change |

- **Fields that must not change:** stake credential, assets,
  `total_liquidity`, reserves and `allow_dynamic_fee`.
- **One pool, no other scripts.** `has_only_pool_and_author` refuses any
  script input other than the one pool and a script author. Our builder spends
  only the pool and key UTxOs.
- **Checked against preprod.** Preprod transaction
  `48e7e8bb3208e13df2b0a9b789e3135561d468472e96544aa81de4d4940077eb` changed a
  pool's fee sharing from None to 1666 (fees 10/10). It had the shape above:
  2 reference inputs, the pool plus one key input, the pool output at index 0,
  and change to the signer. `planUpdatePoolFee` reproduces its output datum
  byte for byte (`fees.test.ts`; fixture
  `off-chain/minswap/fixtures/preprod-update-pool-fee.json`).

## Transaction: UpdateDynamicFee (spec 3.4.5)

As UpdatePoolFee, with:
- redeemer `Constr 1 [Constr 1 []]`;
- signer `pool_dynamic_fee_updater`.

Only `allow_dynamic_fee` may change; both base fees and fee sharing stay as
they are.

## Transaction: WithdrawFeeSharing (spec 3.4.6)

| | |
|---|---|
| Reference inputs | GlobalSetting UTxO; pool reference script |
| Inputs | the pool UTxO, redeemer `WithdrawFeeSharing` = `Constr 2 []`; the signer's key-address UTxOs |
| Signer | `fee_sharing_taker` |
| Mint | none |
| Outputs | the pool output at the same address, **same datum**, value less exactly `(value_A − 4.5 ADA if A is ADA) − reserve_a` of A and `value_B − reserve_b` of B; change (which carries the protocol's cut) |

- **All of it.** The withdrawal must take the whole protocol balance; a
  partial one fails.
- **After it,** the value reserves equal the datum reserves.
- **LPs are untouched:** the datum doesn't change.

## Invariants

- LP-owned assets are `reserve_a`, `reserve_b` in the datum, never the
  UTxO value.
- `value reserve − datum reserve ≥ 0` on each side. It grows only with the
  protocol's cut and goes to 0 only through WithdrawFeeSharing.
- `total_liquidity` changes only with deposits, withdrawals and zap-outs, never
  with swaps or fee admin.
- The fee settings change only through UpdatePoolFee and UpdateDynamicFee,
  never in a batch.
- Without fee sharing, `reserve_a · reserve_b` never falls in a swap. With it,
  the growth index still never falls, because `earned < in · f / 10000`.
- The batcher fee never reaches a reserve.

## Calibration: what mainnet does

Read from Koios's public API on 2026-12-11, and mainnet again on 2026-12-12
(`calibrate.ts`; the snapshots are
`off-chain/minswap/calibration/mainnet.json` and `preprod.json`, with the
source transaction hashes). Every datum and redeemer goes through our own
decoders. All 3,519 mainnet and 492 preprod pools decoded and passed the
validator's pool-value check, with none unreadable.

| | mainnet | preprod | fungi-fi devnet |
|---|---|---|---|
| Fee roles | `PAMSignature` keys. `pool_fee_updater` = `fee_sharing_taker` (`ac1871…`); separate stake-key and dynamic-fee keys | keys | all `PAMSignature`, account 0 (`deploy.ts`) |
| `admin` | `PAMSpendScript` (`4abd70…`) | key | account 0 |
| Batchers | 1 key | 3 keys | 1 key, account 1 |
| Fee sharing on pools | **every pool**: 1666 ×3494, 3666 ×21, 5000 ×3, 3333 ×1 | every pool (1666 ×484) | None at creation, until `pool-admin update-fee`; the starting pools get their mainnet original's (`devnet-pools.md`) |
| Most common base fee | 30/30 (1,790 of 3,519); then 100/100, 5/5, 300/300, 200/200; a few asymmetric (e.g. ADA/MIN 30/100) | 30/30 | 30/30 (`create-pool --fee`) |
| `allow_dynamic_fee` | **no pool** | no pool | off |
| Vol fee in batches | `None` in every sampled batch (62 pools, 46 batches) | `None` | `None`; `--vol-fee` to try Some |
| `orders_fee` | the order's full `max_batcher_fee`, 2 ADA, in every sampled order | the same | the same |
| Validity range | 540 slots (9 min), starting 7–131 s (median 35 s) before the block | 540 or 180 slots | 540 s, from `now − 20 s`; on the devnet cut to 290 s by its 300 s forecast horizon (`minswap-liquidity.md`) |
| Pools per batch | 1 ×35, 2 ×6, 3 ×5 (multi-pool routing) | mostly 1 | always 1 |

So:

- **Every mainnet pool shares fees with the protocol.** A devnet pool created
  by `create-pool` has none, so it overstates LP yield until fee sharing is
  set: `pool-admin update-fee <x> <y> --like-mainnet typical` (30/30, 1666) or
  `--like-mainnet ADA/MIN` for a sampled pool. Minswap's factory requires
  pools to be created without fee sharing, so a mainnet pool also got its fee
  sharing through UpdatePoolFee.
- **The dynamic fee is unused on mainnet.** Batches therefore send `None`,
  and `--vol-fee` and `dynamic-fee` are for what-if runs only.
- **Batch validity.** fungi-fi's batch now uses the same 9-minute range, so an
  order's expiry must leave about 4 minutes after the batch is built, as on
  mainnet ([minswap-order-expiry.md](minswap-order-expiry.md)).

### Still not like mainnet

- **Routing.** 11 of the 46 sampled mainnet batches route through 2–3 pools in
  one transaction (`pool_input_indexes_opt = Some`). fungi-fi batches one pool.
  The fee rules per pool are the same, but the order of fills, and so the
  exact amounts, can differ.
- **Batcher behaviour.** When Minswap's batcher picks up an order, in what
  order and how quickly is off chain and not observed here.
- **Fee-sharing withdrawals.** One WithdrawFeeSharing appeared in the mainnet
  sample. Sampled pools carry unwithdrawn balances (e.g. ADA/MIN: 1,705 MIN),
  so how often Minswap withdraws is unknown.
- **When fee sharing is set.** On preprod, an UpdatePoolFee came 34 s after a
  batch on an existing pool. How soon a new mainnet pool gets its fee sharing
  was not observed.
- **Roles.** The devnet uses one key for every role, and Minswap's keys can't be
  used. Mainnet's fee roles are keys too, so the validator path
  (`PAMSignature`) is the same.
- **Batch validity range.** The devnet's forecast horizon is 300 s (k = 100,
  f = 1), so a 540 s range can't be evaluated there. The devnet batch runs
  290 s, from `now − 20 s` to `now + 270 s`, which moves its time
  approximation to `now + 125 s` (`minswap-liquidity.md`). Mainnet's 36 h
  horizon never binds.

## CLI

| Command | What it does |
|---|---|
| `just minswap-liquidity pool <x> <y>` | Datum and value reserves, LP total and circulating, fees, fee sharing, dynamic fee, the protocol's unwithdrawn cut, growth index, the value of 1,000,000 LP |
| `just minswap-liquidity position <x> <y> [--save FILE] [--since FILE]` | The wallet's LP, share and value now. `--save` writes a reading (time and pool datum); `--since` reports fee growth and an annualised rate since that reading, and the position then vs now (including price moves) |
| `just minswap-liquidity batch <x> <y> … [--vol-fee N]` | Batch with `Some(N)` as the vol fee. Warns when the pool doesn't allow a dynamic fee |
| `just minswap-pool-admin update-fee <x> <y> [--like-mainnet <pool\|typical>] [--like-preprod …] [--fee-a N] [--fee-b N] [--fee-sharing N\|none]` | UpdatePoolFee. Flags override the copied settings; settings not given keep the current value |
| `just minswap-pool-admin dynamic-fee <x> <y> on\|off` | UpdateDynamicFee |
| `just minswap-pool-admin withdraw-fee-sharing <x> <y>` | WithdrawFeeSharing |
| `just minswap-calibrate <mainnet\|preprod> [<lpName>…] [--top N] [--top-pairs N] [--batches N] [--save]` | Read-only Koios reading of the table above; `--save` refreshes the snapshot. `--top-pairs` also keeps the largest pools without ADA and their tokens' ADA pools, which the devnet's starting pools copy ([`devnet-pools.md`](devnet-pools.md)) |

## Where Minswap's documents and code differ

fungi-fi follows the code.

- **Minimum pool ADA.** `amm-v2-specs.md` says 3 ADA (§3.3.4.4 and the
  transaction sections); `utils.ak` has `min_pool_ada = 4500000` (4.5 ADA).
- **WithdrawFeeSharing amount.** The spec (§3.3.5.4) says "Reserve A in Value −
  Reserve A in Datum". The code first subtracts `min_pool_ada` from the value
  when A is ADA.
- **Locked LP.** The spec says the new pool keeps `MAX_INT64 − total_liquidity`
  LP. The code keeps `MAX_INT64 − (total_liquidity − 10)` and requires
  `total_liquidity > 10`.
- **Vol fee.** The spec says only that `vol_fees` apply if the pool allows a
  dynamic fee. It doesn't document:
  - the 0–200 range;
  - that the sum must be 5–2000 (the batch fails rather than capping);
  - that the same vol fee applies to both sides;
  - that the protocol's cut is taken on the sum.
- **`formula.md` and fee sharing.** It defines `fs` but never uses it. It
  never says that the datum reserve rises by `Δx − Δx·f·fs`, not `Δx`.
- **`formula.md` typo.** §2 (Swap Exact Out) says "the same with Swap Exact
  Out"; it means Swap Exact In.
- **Datum listings.** The spec leaves `allow_dynamic_fee` out of several datum
  listings (create pool, batching, update, withdraw fee sharing); the code
  requires it.
- **GlobalSetting position.** The spec says the GlobalSetting must be the
  first reference input; the code looks for it among all reference inputs.
- **Section numbering.** The spec numbers two sections 3.4.5: Multi Routing and
  Update Pool Parameters.

## Not yet verified on chain

- **Two of the three admin transactions**, UpdateDynamicFee and
  WithdrawFeeSharing, have no recorded submission. UpdatePoolFee has run on the
  devnet, once for each starting pool, and its datum matches a real preprod
  transaction byte for byte.
- **A batch with `Some(vol)`** on a pool that allows a dynamic fee. No mainnet
  or preprod batch has sent one.
- **The calibration is a snapshot** (mainnet 2026-12-12, preprod 2026-12-11). Minswap can change fees,
  roles and batcher behaviour; re-run `calibrate --save` before relying on it.
