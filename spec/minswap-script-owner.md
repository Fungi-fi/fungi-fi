# A script as the owner of Minswap orders

fungi-fi's funds sit at a script, the [vault](vault.md), not in a key wallet, so
its Minswap orders have a script as the owner. This document covers
`txValidator`, an always-succeeding validator that stood in for the vault before
it existed, and how each Minswap transaction is built when a script owns the
funds. It's kept for tests, and for the flows that the vault doesn't allow. The
vault has its own transactions ([below](#what-is-still-unlike-mainnet)).

Every rule cited below is Minswap's, from the vendored contracts
(`vendor/minswap-dex-v2`, the same scripts as mainnet). No Minswap rule stops a
script from being the owner; see
[What is still unlike mainnet](#what-is-still-unlike-mainnet).

## Actors

| Actor | Role |
|---|---|
| The owner script (`txValidator`) | Holds the funds. Orders are funded from it, it can cancel them, and their results come back to it |
| The fungi-fi protocol wallet (MNEMONIC account 4, [`devnet-traders.md`](devnet-traders.md)) | Always the key wallet behind the script: it funds the script, and builds and signs each of the script's transactions, paying the fee and collateral. It never owns the traded funds. There is no `--account` with `--script` |
| Batcher | Fills orders (devnet account 1; Minswap's batchers on preprod and mainnet). It must attach the receiver's datum |
| Anyone | May return an expired order, with the refund datum |

## The validator: `txValidator`

`on-chain/validators/txvalidator.ak`:

```aiken
validator txValidator() {
  spend(_d: Option<Data>, _r: Data, _oref: OutputReference, _tx: Transaction) { True }
}
```

| | |
|---|---|
| Language | PlutusV3, which can spend UTxOs with **no datum**, a datum hash or an inline datum. V1 and V2 can't spend datum-less UTxOs |
| Parameters | none |
| Datum, redeemer | ignored; fungi-fi sends redeemer `Constr 0 []` |
| Blueprint | `txvalidator.txValidator.spend` in `blueprint/plutus.json` (on-chain `just build`). Off-chain code reads it from there only, and says how to build it when it is missing |
| Hash | `d27ccc13fab5b782984a3d1f99353197ca1a81be069941ffc003ee75` (aiken v1.1.24). It changes if the source or compiler does |
| Address | the hash as payment credential, no stake credential (`addr_test1wrf8enqnl26m0q5cfg73lxf4xxtu5x5phcrfjs0lcqp7uagh2hm3k` on testnets) |
| Other purposes | `else` fails (Aiken's default): no mint, withdraw or certificate |

**Anyone can spend what it holds.** It is a stand-in for the devnet and
tests, never for real funds.

## Receiver datums

An order commits to the datum its result must carry
(`ExtraOrderDatum`: `EODNoDatum` 0, `EODDatumHash` 1 `[hash]`, `EODInlineDatum`
2 `[hash]`). For a script receiver the batch and the expired-order cancel
check the output's datum against it (`is_valid_datum`,
`order_validation.ak:1185`):

| Mode (`--receiver-datum`) | The order says | The output to the script carries |
|---|---|---|
| `none` (default) | `EODNoDatum` | no datum. Only PlutusV3 can spend it, which `txValidator` is |
| `hash` | `EODDatumHash(h)` | the datum hash `h` |
| `inline` | `EODInlineDatum(h)` | the inline datum `d`, where `blake2b_256(serialise_data(d)) = h` |

For a key receiver, a batch checks only the address, and no datum is attached.
Returning an expired order checks the datum for a key as well
([`minswap-order-expiry.md`](minswap-order-expiry.md)).

The datum is `Constr 0 []` (`d87980`, hash `923918e4…86f44ec`) unless
`--datum-cbor` gives another. The hash is blake2b-256 of the datum's Plutus
CBOR: indefinite-length lists and constructor fields, definite when empty.
Minswap re-serialises the inline datum on chain, so a receiver datum should
use only constructors, lists, integers and byte strings. Plutus encodes maps
differently from the SDK.

### The datum store

The order holds only `h`. Whoever builds the output needs the full datum for
`inline`. Whoever spends a datum-hash UTxO needs it too: the ledger wants it in
the witness set, otherwise `MissingRequiredDatums`. Nothing on chain holds
these datums, so the machine that makes them records them in
`off-chain/minswap/deployed/<network>/datums.json`, mapping hash to CBOR. It
writes there before placing an order with a datum. The batcher, the
expired-order canceller and the script's own spends read it back. A datum-hash
UTxO whose datum isn't there is left out when funds are chosen.

## Transactions

The protocol wallet's UTxOs pay the fee and give the 5 ADA collateral; change
goes to the protocol wallet. Each of the script's UTxOs that is spent carries redeemer
`Constr 0 []` and the attached `txValidator`.

**Choosing the script's UTxOs** (`selectOwnerUtxos`):
- tokens first, each from the UTxOs holding most of it, then lovelace from the largest;
- what isn't needed goes back to the script in one output with no datum;
- if that output is under the ledger's minimum, the protocol wallet tops it up.

### Fund the script (`script-wallet fund`)

| | |
|---|---|
| Inputs | the protocol wallet's UTxOs |
| Outputs | one to the script's address with the value and **no datum**; then change |
| Scripts | none |

The script is PlutusV3, so it spends a datum-less UTxO, and a deposit into it
needs no datum. Datum-hash and inline-datum UTxOs reach the script only as
order results with `--receiver-datum hash|inline`.

### Place an order (`liquidity-orders swap|deposit|withdraw|zap-out --script`)

Same as the wallet's order (`minswap-liquidity.md`, `minswap-swap.md`,
`minswap-zap-out.md`), except:

| Field / part | Script owner |
|---|---|
| canceller | `OAMSpendScript(txValidator hash)` (Constr 1) |
| refund_receiver, success_receiver | the script's address |
| refund/success_receiver_datum | per `--receiver-datum`, as above |
| Inputs | the script's UTxOs covering the order's value (`txValidator` runs), plus the protocol wallet's for the fee |
| Outputs | **first** the order; then the rest back to the script; then change |
| Order address | the order script with the owner's stake credential, which is none for `txValidator`: the enterprise order address |

No Minswap script runs when an order is placed, so nothing checks these
fields on chain. The vault does, in `rebalance`: right canceller, receivers and
datum.

### Cancel by owner (`cancel --script`)

`authorize_order_license` (`utils.ak:550`) for `OAMSpendScript(h)`: some input
is at a script whose payment credential is `h`. No signature is needed.

| | |
|---|---|
| Reference inputs | the order script |
| Inputs | the orders (`CancelOrderByOwner`); one of the script's UTxOs (the spendable one with the least ADA, preferring one without a datum hash) to authorise it; the protocol wallet's UTxOs |
| Outputs | one to the script: the orders' value plus that UTxO's value, no datum; then change |

### Fill (`batch`)

Unchanged, except that an output to a script receiver now carries the datum
its order names (`validate_order_receiver` / `validate_order_output`):

- none for `EODNoDatum`;
- the hash for `EODDatumHash`;
- the full datum from the store for `EODInlineDatum`.

The batch refuses an order whose inline datum it can't find. Its outputs are
still exact values, so 2 ADA of output ADA must cover the min-UTxO including
the datum. It does for small datums.

### Return expired orders (`cancel-expired [--script]`)

Unchanged, except that the refund to a script receiver carries the order's
refund datum, as the validator requires
(`validate_cancel_expired_orders`: "If sender is script address, the output
have to attach the defined datum"). With `--script` and no orders named, it
returns the script's own expired orders. The protocol wallet takes the tip.

### Create a pool (`create-pool create --script`)

The factory and authen policy check only the factory linked list, the pool
output and the factory input's redeemer. They don't care who funds the pool or
where the creator's LP goes.

| | |
|---|---|
| Inputs | factory UTxO; the script's UTxOs covering the pool's lovelace (4.5 ADA + the ADA reserve) and token reserves; the protocol wallet's UTxOs |
| Outputs | factory ×2, pool (as for a wallet); then one to the script: its leftover plus the creator's `total_liquidity − 10` LP; then change |

The protocol wallet pays the new factory output's minimum ADA.

### Empty the script (`script-wallet sweep`)

Every spendable script UTxO is an input, and everything goes to the protocol
wallet as change. It exercises spending datum-less, datum-hash and inline-datum UTxOs.

## Spending a datum-hash UTxO with Evolution SDK

Evolution SDK 0.5.19 doesn't put the datums of spent datum-hash UTxOs in the
witness set (its `txBuilder.js` says "datum resolution not yet implemented").
`buildWithDatums` (`txs.ts`) fills the gap:

- **Evaluation:** the provider's evaluator is given the transaction with the
  datums added.
- **After the build,** the datums go into the witness set, and the script data
  hash is recomputed. The cost models are the ones that reproduce the SDK's
  own hash.
- **Fee:** it rises by `minFeeA` × (the extra bytes + 16), taken from the
  change output.

The SDK's collateral is a fixed 5 ADA, so the small fee rise doesn't affect it.

## Invariants

- The script is funded only by the protocol wallet, in outputs with no datum.
- The script's funds leave it only into an order whose canceller is the
  script and whose receivers are the script, back to the script, or in a
  sweep to the protocol wallet.
- Every order output to the script carries the datum the order committed to;
  every refund of an expired script order does too.
- The protocol wallet pays every fee and collateral for the script and never
  receives the script's funds, except in a sweep.
- The same builders serve key wallets and the script: without `--script` every
  transaction is exactly as before.

## What is still unlike mainnet

- **The vault.** `txValidator` approves anything. The real vault is specified
  in [`vault.md`](vault.md): it only sends orders that return to it without a
  datum, and that its own script can cancel. It has its own transactions and
  commands (`just vault`); `txValidator` is the owner in everything on this page,
  and stays for the flows that the vault doesn't allow.
- **Who has the inline datum.** Minswap's batchers on mainnet see only `h` in
  an `EODInlineDatum` order. Whether and how they find the datum is not
  verified. It could come from an indexer that saw it, or from a datum
  published in some earlier transaction. `EODNoDatum` and `EODDatumHash` need
  nothing beyond the order, so they are the safe choices until that is
  checked. A read-only Koios query of mainnet orders with script receivers
  would settle it.
- **Who pays the fee.** The protocol wallet, a key wallet, does. The vault's transactions are
  also paid for by the wallet that signs them.
- **Reference script.** `txValidator` (94 bytes) is attached to each
  transaction. The vault's scripts are in reference scripts, as Minswap's are.

## CLI

```
just -f off-chain/Justfile minswap-script-wallet show
just -f off-chain/Justfile minswap-script-wallet fund ada 200000000   (from the protocol wallet, no datum)
just -f off-chain/Justfile minswap-liquidity swap ada 10000000 <policy>.<name> --script [--receiver-datum none|hash|inline]
just -f off-chain/Justfile minswap-liquidity deposit ada 50000000 <policy>.<name> 100000 --script
just -f off-chain/Justfile minswap-liquidity withdraw|zap-out … --script
just -f off-chain/Justfile minswap-liquidity orders|cancel|cancel-expired … --script
just -f off-chain/Justfile minswap-liquidity position ada <policy>.<name> --script
just -f off-chain/Justfile minswap-liquidity batch ada <policy>.<name>        (devnet account 1, as before)
just -f off-chain/Justfile minswap-pool create ada 100000000 <policy>.<name> 1000 --script
just -f off-chain/Justfile minswap-script-wallet sweep                 (back to the protocol wallet)
```

With `--script` (and in `script-wallet`) there is no `--account`: the protocol
wallet signs. `--dry-run` builds and prints without submitting on any network. Without it
the devnet submits, while preprod and mainnet still need `--submit`.

Checked offline in `script-owner.test.ts` and `order-expiry.test.ts`:

- the script from the blueprint, with its hash;
- the datum hashes;
- receiver output datums for each mode;
- the datum store;
- UTxO selection;
- expired refunds with datums.
