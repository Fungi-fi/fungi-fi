# Minswap DEX V2: order expiry

> Specification of the optional expiry on a Minswap DEX V2 order, and of the
> transaction that returns an expired order, on the local devnet and on
> Minswap's own preprod and mainnet deployments. The contracts are Minswap's,
> unchanged, vendored at `vendor/minswap-dex-v2`; the rules below are what
> `validators/order_validator.ak` (`validate_order`,
> `validate_expired_order_cancel`), `lib/amm_dex_v2/order_validation.ak`
> (`apply_orders`, `validate_cancel_expired_orders`, `is_valid_datum`) and
> `utils.ak` (`must_get_current_time_approximation`,
> `must_get_finite_start_validity`) enforce. Orders themselves are in
> [`minswap-liquidity.md`](minswap-liquidity.md),
> [`minswap-swap.md`](minswap-swap.md) and [`minswap-zap-out.md`](minswap-zap-out.md).
> Code: `off-chain/minswap/` (`data.ts`, `liquidity.ts`, `txs.ts` section 6,
> `liquidity-orders.ts`).

## Overview

Any order (swap, deposit, withdraw, zap-out) may carry an expiry time and a
maximum tip. The expiry does two things:

1. **No late fills.** A batch whose time is after the expiry can't apply the
   order, so a stale order can't be filled at a price the owner no longer
   wants.
2. **Anyone can return it.** After the expiry, anyone may spend the order with
   `CancelExpiredOrderByAnyone` and send its funds back to the refund
   receiver, keeping at most the maximum tip in lovelace. The owner can still
   cancel it at any time with `CancelOrderByOwner`, as before.

| Transaction | Who signs | devnet | preprod / mainnet |
|---|---|---|---|
| order with expiry | the wallet | this repo | this repo; the bytes the deployed scripts read |
| cancel by owner | the wallet | this repo | this repo |
| return an expired order | anyone | this repo | this repo; Minswap's own bots may do it too |

## Actors

- **Owner**: places the order, sets the expiry and the maximum tip.
- **Canceller**: anyone who returns an expired order, paying the transaction
  fee and keeping the tip.
- **Batcher**: must not apply an expired order.

## Data

```
expiry_setting_opt : Option<(Int, Int)>
  None                         = Constr 1 []                               no expiry
  Some((expired_time, max_tip)) = Constr 0 [ List [Int expired_time, Int max_tip] ]
```

`expired_time` is POSIX time in milliseconds. `max_tip` is in lovelace. The
deployed scripts were compiled by aiken v1.0.24, which encodes a tuple as a
list (see below for why this matters). The CLI sets `expired_time = now +
--expires-in` minutes and `max_tip = --max-tip`, default 0. The order builder
refuses a negative time or tip, and a tip larger than the order's lovelace.

Order redeemer: `CancelExpiredOrderByAnyone` = Constr 2.

## Rule 1: a batch can't apply an expired order

`apply_orders` (and the multi-pool route in `pool_validator.ak`) requires, for
each order with an expiry, `current_time_approximation ≤ expired_time`. The
time approximation is the midpoint of the batch's validity range, which must
be finite and at most 10 minutes wide (`must_get_current_time_approximation`).

fungi-fi's batch copies Minswap's mainnet batcher. The mainnet batcher uses a
540-slot (9 minute) range that starts when the batch is built; see
[minswap-lp-fees.md](minswap-lp-fees.md#calibration-what-mainnet-does). Ours
runs from `now − 20 s` to `now + 520 s`, so its time is `now + 250 s`. An order
therefore has to live at least about four minutes past the moment the batch is
built, on mainnet and preprod. On the devnet the range ends at `now + 270 s`,
inside the chain's 300 s forecast horizon
([`minswap-liquidity.md`](minswap-liquidity.md)), so its time is `now + 125 s`
and about two minutes are enough. The ledger rounds both bounds down to a slot
start, so the on-chain midpoint is never later than this one. The builder refuses a batch
that names an order expired by that time, because the whole transaction would
fail. Auto-discovery (`batch` with no orders named) leaves such orders out.

## Transaction: return expired orders

| | |
|---|---|
| Reference inputs | the order script and the expired-order-cancel script |
| Inputs | the expired orders, redeemer `CancelExpiredOrderByAnyone`; the canceller's key UTxOs for the fee |
| Withdrawal | 0 ADA from the expired-order-cancel script's reward address (any redeemer; fungi-fi sends `Constr 0 []`) |
| Validity | lower bound finite and after every order's `expired_time`; no upper bound |
| Required signer | none |
| Outputs, in order | one per order, in ledger input order (by tx hash, then index): to its `refund_receiver`, value as below; then change to the canceller |

The order validator checks only that the expired-order-cancel withdrawal is
present. `validate_expired_order_cancel` then checks, pairing the i-th script
input with the i-th output:

- every script input is an order (it assumes so: no other script input may be
  in this transaction);
- `expired_time < start of the validity range`;
- the output goes to `refund_receiver`;
- the output's lovelace ≥ the order's lovelace − `max_tip`, and every other
  token is returned exactly;
- the output's datum matches `refund_receiver_datum` (`is_valid_datum`) when
  the receiver is a script: none for `EODNoDatum`, the hash for
  `EODDatumHash`, the inline datum hashing to it for `EODInlineDatum`.

What the builder does:

- It sets the lower bound to `now − 1 s`. The ledger may round it down by up to a
  slot (1 s), so it only accepts orders whose expiry is more than 1 s before
  that bound.
- The tip it takes is `min(max_tip, lovelace)`. If the refund would fall below
  the ledger's minimum UTxO, it raises the refund's lovelace. That only shrinks
  the tip, which the validator allows.
- It refuses orders without an expiry and orders not yet expired.
- A script refund receiver gets its datum: the hash, or the inline datum from
  the datum store, refusing an order whose inline datum it doesn't know
  ([`minswap-script-owner.md`](minswap-script-owner.md)).

## Invariants

- An expired order is never filled.
- An expired order's tokens all go back to its refund receiver. At most
  `max_tip` lovelace goes to whoever returns it.
- An order without an expiry can only be cancelled by its owner (or filled).

## CLI

```
just -f off-chain/Justfile minswap-swap ada 10000000 <policyId>.<nameHex> --expires-in 30 [--max-tip 500000]
  (any order command takes --expires-in MINUTES [--max-tip LOVELACE])
just -f off-chain/Justfile minswap-liquidity orders                        shows each expiry, and EXPIRED once past
just -f off-chain/Justfile minswap-liquidity cancel-expired [<txHash#index>…] [--account N] [--submit]
```

`cancel-expired` with no orders named returns the wallet's own expired orders.
With orders named, it returns those, whoever owns them. On preprod and mainnet
nothing is submitted without `--submit`.

## Where Minswap's documents and code differ

- **The expiry encoding.** Minswap's sample TypeScript
  (`vendor/minswap-dex-v2/src/types/order.ts`) writes `Some` as two flat
  fields: `Constr 0 [expired_time, max_tip]`. The deployed scripts read it as a
  list: `Constr 0 [[expired_time, max_tip]]`. Both forms were run through the
  compiled scripts in `vendor/minswap-dex-v2/plutus.json` with aiken's UPLC
  evaluator (`aiken uplc eval`), using hand-built V2 script contexts.
  `order_validator.validate_expired_order_cancel` is hash `c8b0cc61…`, the
  same script as the mainnet and preprod `expiredOrderCancelAddress`.
  - List form: the expired-order cancel and the owner cancel
    (`validate_order`, `CancelOrderByOwner`) both pass. The negative controls
    fail as they should: a cancel before the expiry, and a tip above the max.
  - Flat form: both fail with `failed to deserialise PlutusData using
    UnListData`. The owner cancel decodes the whole datum, so **an order
    written in the flat form could never be spent: not filled, not cancelled,
    not even by its owner.**

  fungi-fi writes the list form. Its decoder refuses the flat form, so the
  CLI skips such orders and never tries to batch or cancel them.
- `amm-v2-specs.md` 3.3.1.3 states the cancel rules as the code has them.

## Not yet verified on chain

- No order with an expiry, and no expired-order return, has been submitted on
  any network. The encoding is checked against the deployed scripts as above.
  The builders are checked offline (`order-expiry.test.ts`): the datum bytes,
  the batch-time rule, refund order and tips.
- The expired-order-cancel reward address must be registered. `deploy.ts
  stake` registers it on the devnet. On preprod and mainnet Minswap
  registered it; that can't be checked offline.
- The same Plutus V2 script-data-hash and 0-ADA-withdrawal risks as the batch
  (`minswap-liquidity.md`), and the assumption that the devnet's slot clock
  tracks wall time.
- `--max-tip` defaults to 0: the owner (or anyone willing to pay the fee for
  nothing) returns the order. Whether Minswap's own bots return expired
  orders, and for what tip, is not documented in the vendored code.
