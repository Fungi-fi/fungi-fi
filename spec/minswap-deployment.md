# Minswap DEX V2 deployment (devnet)

> Specification of how fungi-fi deploys Minswap's DEX V2 contracts onto the
> local devnet. The contracts are Minswap's, unchanged, vendored at
> `vendor/minswap-dex-v2` (commit `c3293ad`). This document covers only the
> deployment transactions. Creating pools is in
> [`minswap-create-pool.md`](minswap-create-pool.md), and orders and batching in
> [`minswap-liquidity.md`](minswap-liquidity.md), [`minswap-swap.md`](minswap-swap.md),
> [`minswap-zap-out.md`](minswap-zap-out.md) and
> [`minswap-order-expiry.md`](minswap-order-expiry.md). Code: `off-chain/minswap/`.

## Overview

Minswap V2 is six Plutus V2 scripts. Most are parameterised by the hash of
another, and the first is parameterised by a **seed UTxO**, so a deployment is
fixed by one choice: which UTxO to spend. The deployment then needs three kinds
of transaction:

1. **Init**: spend the seed, mint the factory and global-setting NFTs, and
   create the factory and global-setting UTxOs.
2. **Reference scripts**: publish each script once, so later transactions
   reference it instead of carrying it.
3. **Stake registration**: register the two withdrawal scripts' stake
   credentials, because batching and expired-order cancellation both withdraw
   from them.

After these, two steps that are fungi-fi's, not Minswap's: `tokens` mints the
devnet's test tokens to the liquidity wallet
([`devnet-tokens.md`](devnet-tokens.md)), and `pools` creates the starting
pools from it, copies of the largest mainnet pools, and has the admin give each
its mainnet fees ([`devnet-pools.md`](devnet-pools.md)).

Steps, in order: `wallets`, `params`, `init`, `refs`, `stake`, `tokens`,
`pools`, `check`; `all` runs `params` to `check`. `params` to `tokens` skip work already
recorded in `off-chain/minswap/deployed/devnet/`, and `pools` what is already on chain.
`wallets` asks the faucet again each time.

## Actors

All four wallets come from the one `MNEMONIC` in `off-chain/.env.local`.

| Actor | Account | Role |
|---|---|---|
| Admin | 0 | Pays for every deployment transaction. Holds every non-batcher role in the global setting, so it signs the starting pools' fee updates. Its stake key is the pool stake credential |
| Batcher | 1 | The only whitelisted batcher. Must not place orders (Minswap's spec: users must not be the batcher) |
| Reference holder | 2 | Owns the reference-script UTxOs. Never spends them |
| Liquidity provider | 3 | Not part of Minswap's deployment. Holds the test tokens, creates the devnet's pools and holds their LP, and funds trader wallets ([`devnet-tokens.md`](devnet-tokens.md), [`devnet-pools.md`](devnet-pools.md), [`devnet-traders.md`](devnet-traders.md)) |

Accounts 4 (the fungi-fi protocol wallet) and 5 to 19 (traders) are not part of
the deployment; see [`devnet-traders.md`](devnet-traders.md).

## Parameters

Stored in `off-chain/minswap/deployed/devnet/params.json`, in the same format
as Minswap's `deployed/<network>/params.json`.

| Parameter | Value on the devnet | Notes |
|---|---|---|
| `seedTxIn` | The admin's largest ADA-only UTxO at the time of `params` | Fixes the authen policy id, and with it every script hash |
| `factoryNFTName`, `poolNFTName`, `globalSettingNFTName` | `MSF`, `MSP`, `MSGS` | Hardcoded on-chain (`lib/amm_dex_v2/utils.ak`); recorded, not chosen |
| `poolStakeCredential` | `Key`, the admin's stake key hash | The stake part of the pool creation address |

## Scripts

Derived in this order (`off-chain/minswap/scripts.ts`):

| # | Script | Parameters | Gives |
|---|---|---|---|
| 1 | `authen_minting_policy.validate_authen` | seed `OutputReference` | **LP policy id**; also the global-setting address |
| 2 | `pool_validator.validate_pool` | LP policy id | Pool address |
| 3 | `pool_validator.validate_pool_batching` | LP policy id, `ScriptCredential(pool)` | Pool-batching reward address |
| 4 | `order_validator.validate_expired_order_cancel` | none | Expired-cancel reward address |
| 5 | `order_validator.validate_order` | `StakingHash(pool batching)`, `StakingHash(expired cancel)` | Order address |
| 6 | `factory_validator.validate_factory` | LP policy id, pool creation address, `StakingHash(pool batching)` | Factory address |

Addresses are enterprise (script, no stake part), except the **pool creation
address**: the pool script plus `poolStakeCredential`. This matches Minswap's
`src/script.ts`.

Checked by `off-chain/minswap/minswap.test.ts`: from Minswap's own preprod and
mainnet `params.json`, the code reproduces their published `script.json` byte
for byte, compiled scripts included.

## Assets

| Asset | Policy | Name | Minted by |
|---|---|---|---|
| Factory NFT | LP policy id | `MSF` (`4d5346`) | Init (one), then each pool creation (one more) |
| Global-setting NFT | LP policy id | `MSGS` (`4d534753`) | Init only. Exactly one exists |
| Pool NFT, LP tokens | LP policy id | `MSP`, per-pair name | Pool creation (not part of this spec) |

## Data

The scripts are Plutus V2, so ledger types use the V2 encodings. Code:
`off-chain/minswap/data.ts`.

| Type | Encoding |
|---|---|
| `OutputReference` | `Constr 0 [Constr 0 [tx_id], index]` |
| `AuthenRedeemer` | `DexInitialization` = `Constr 0 []`; `CreatePool` = `Constr 1 []` |
| `FactoryDatum` | `Constr 0 [head, tail]` |
| `PoolAuthorizationMethod` | `PAMSignature` = `Constr 0 [hash]`; `PAMSpendScript` = `Constr 1 [hash]`; `PAMWithdrawScript` = `Constr 2 [hash]`. Every hash is 28 bytes |
| `GlobalSetting` | `Constr 0 [batchers, pool_fee_updater, fee_sharing_taker, pool_stake_key_updater, pool_dynamic_fee_updater, admin]`. `batchers` is a list and must not be empty |

## Transactions

### Init (DEX initialisation)

`buildInitTx` in `off-chain/minswap/txs.ts`. Minswap spec section 3.4.1;
enforced by `validate_authen` under `DexInitialization`.

| | |
|---|---|
| Inputs | The seed UTxO. Others the wallet adds for fees |
| Mint | `+1 MSF` and `+1 MSGS` under the LP policy, redeemer `DexInitialization`. Nothing else. The authen script is attached in the transaction |
| Output: factory | Factory address. Value: ADA and `MSF` only. Inline datum `FactoryDatum { head: #00, tail: #ff×32 ++ #00 }` |
| Output: global setting | Global-setting (authen script) address. Value: ADA and `MSGS` only. Inline datum `GlobalSetting` (below) |
| Change | To the admin |

The policy fails the transaction unless:

- the seed is among the inputs;
- exactly two assets are minted, one `MSF` and one `MSGS`;
- exactly one output holds exactly `MSF` and nothing else but ADA, and its
  datum is the head/tail above;
- exactly one output sits at the authen script address, holds only ADA and
  `MSGS`, and has a `GlobalSetting` datum in which `batchers` is non-empty and
  every hash is 28 bytes.

The devnet global setting:

| Field | Value |
|---|---|
| `batchers` | `[PAMSignature(batcher payment key hash)]` |
| `pool_fee_updater`, `fee_sharing_taker`, `pool_stake_key_updater`, `pool_dynamic_fee_updater`, `admin` | `PAMSignature(admin payment key hash)`. Mainnet uses separate keys for these, and a script for `admin` ([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)); the fee roles take the same `PAMSignature` path |

### Reference script (×6)

`buildReferenceScriptTx`. One transaction per script, in the order authen,
pool, pool batching, expired-order cancel, order, factory.

| | |
|---|---|
| Inputs | Admin UTxOs |
| Outputs | One output to the reference holder carrying the script as its reference script, with the minimum ADA for its size. Change to the admin |

One script per transaction because `pool_batching` alone is about 15.6 KB,
against a 16 KB maximum transaction size. The resulting out-refs are recorded in
`deployed/devnet/references.json`, using the `<name>TxId` keys of Minswap's own
`references.json`.

### Stake registration

`buildStakeRegistrationTx`. Registers the pool-batching and expired-order-cancel
script credentials.

| | |
|---|---|
| Inputs | Admin UTxOs |
| Certificates | Two **legacy** `stake_registration` certificates (CDDL tag 0), one per script credential. No witnesses, no redeemers |
| Deposit | The key deposit per certificate, paid by the admin |

Why legacy: the Conway `reg_cert` (tag 7) must be witnessed by the credential,
which would run the script with a certificate purpose. These are Plutus V2
scripts, and V2 cannot be given a Conway certificate. The legacy certificate
needs no witness.

Evolution SDK 0.5.19 can't build this directly:

- its `registerStakeLegacy` refuses a script credential without a redeemer, and
  a redeemer would make the ledger run the script;
- its balancer counts no deposit for a legacy registration, although the ledger
  charges `keyDeposit` for one. Built that way, the transaction is short by one
  deposit per certificate (`ValueNotConservedUTxO`).

So the transaction is built with Conway `reg_cert` placeholders on key-hash
credentials holding the same 28 bytes. A key-hash `reg_cert` needs no redeemer,
and the balancer reserves its `coin`, which is the same `keyDeposit`. Before
signing, each placeholder is replaced by a legacy `stake_registration` of the
script hash. Inputs, outputs and the deposit total are unchanged. The legacy
certificate has no coin field, so the transaction gets a few bytes shorter and
the fee is slightly above the minimum.

The patched transaction is signed with the admin wallet's UTxOs passed to
`signTx` (`signAndSubmitTx`). A seed wallet adds its payment-key witness only
for inputs it finds in that list, so without them the ledger reports
`MissingVKeyWitnessesUTXOW`.

## Invariants

1. **One deployment per seed.** The seed can be spent once, so `DexInitialization`
   can succeed once for a given LP policy id.
2. **One global setting.** Only init mints `MSGS`, and it mints exactly one.
3. **The factory list starts complete.** The first factory element spans
   `#00` to `#ff×32 ++ #00`, so every LP asset name (32 bytes) falls inside it.
4. **Reference scripts stay put.** The reference holder never spends its UTxOs;
   if it does, transactions that reference them stop working.
5. **Withdrawal credentials are registered before trading.** Without the
   pool-batching registration, no batch can be applied.

## Not yet verified on chain

The script derivation is checked against Minswap's published deployments.

**Confirmed on a Yaci DevKit devnet (Conway, protocol magic 42):**

- Init: the Plutus V2 minting policy ran without the "script data hash
  mismatch" Yaci DevKit documents for V2 on a devnet that starts in Conway.
- All six reference-script transactions.
- Stake registration, after the two SDK fixes above. The ledger accepted two
  legacy registrations of script credentials with no script witness. The
  transaction spent 10 ADA, and its outputs and fee total 6 ADA; the other
  4 ADA is the two 2 ADA key deposits.
- `check` finds the factory, the global setting and all six reference scripts.

Still open:

- **`check` can't confirm stake registration on Yaci Store.** Its `/accounts`
  reply has no `registered` or `active` field, so the check reports `SKIP` for
  both credentials. Batches have since run on the devnet, which settles it for
  pool batching: each withdraws 0 from its reward address, which the ledger
  refuses for an unregistered credential. Nothing has used the expired-order
  cancel's yet.
- **Yaci Store's `/txs/{hash}/utxos`** omits `collateral` and `consumed_by_tx`,
  which Evolution SDK 0.5.19 requires, so `getUtxosByOutRef` failed on the
  devnet. `installYaciStoreFetchShim` (`off-chain/src/node.ts`) now fills them
  in. Every Minswap command that loads reference scripts depends on this.
