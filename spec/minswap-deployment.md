# Minswap DEX V2 deployment (devnet)

> Specification of how fungi-fi deploys Minswap's DEX V2 contracts onto the
> local devnet. The contracts are Minswap's, unchanged, vendored at
> `vendor/minswap-dex-v2` (commit `c3293ad`). This document covers only the
> deployment transactions. Creating pools is in
> [`minswap-create-pool.md`](minswap-create-pool.md); orders and batching will
> get their own specs. Code: `off-chain/minswap/`.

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

## Actors

All three wallets come from the one `MNEMONIC` in `off-chain/.env.local`.

| Actor | Account | Role |
|---|---|---|
| Admin | 0 | Pays for every deployment transaction. Holds every non-batcher role in the global setting. Its stake key is the pool stake credential |
| Batcher | 1 | The only whitelisted batcher. Must not place orders (Minswap's spec: users must not be the batcher) |
| Reference holder | 2 | Owns the reference-script UTxOs. Never spends them |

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

Evolution SDK 0.5.19's `registerStakeLegacy` refuses a script credential
without a redeemer, and a redeemer would make the ledger run the script. So the
transaction is built with key-hash credentials holding the same 28 bytes, and
the credential tag is switched to script before signing. The size, the deposit
and the fee are unchanged.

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

The transactions have been type-checked against Evolution SDK 0.5.19, and the
script derivation is checked against Minswap's published deployments. None of
the three transactions has been submitted to a devnet yet. Known risks for the
first run:

- **Plutus V2 on a Conway-start devnet.** Init runs a V2 minting policy. Yaci
  DevKit documents "script data hash mismatch" for V2 transactions on a devnet
  that starts directly in Conway.
- **The stake-certificate switch** relies on the patched transaction
  re-encoding to the same size, and on the ledger accepting a legacy
  registration of a script credential without a witness.
- **`check`** reads stake registration from the indexer's `/accounts`
  endpoint; if the indexer doesn't serve it, the check reports `SKIP`.
