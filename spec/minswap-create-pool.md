# Minswap DEX V2: creating a liquidity pool

> Specification of how fungi-fi builds Minswap DEX V2's create-pool
> transaction, on the local devnet and on Minswap's own preprod and mainnet
> deployments. The contracts are Minswap's, unchanged, vendored at
> `vendor/minswap-dex-v2` (commit `c3293ad`); the rules below are what
> `validators/factory_validator.ak` and `validators/authen_minting_policy.ak`
> enforce. The devnet deployment it runs against is in
> [`minswap-deployment.md`](minswap-deployment.md). Code: `off-chain/minswap/`
> (`pool.ts`, `network.ts`, `txs.ts` `buildCreatePoolTx`, `create-pool.ts`).

## Overview

A Minswap pool is created by splitting one element of the **factory linked
list**. Each factory UTxO holds one `MSF` token and a datum `(head, tail)`; the
elements chain from `#00` to `#ff…ff00`, and every head or tail in between is
the LP token name of an existing pool. Creating a pool for a pair:

1. computes the pair's LP token name,
2. spends the one factory UTxO with `head < lp < tail`,
3. recreates it as `(head, lp)` and `(lp, tail)`,
4. mints `MSF`, `MSP` and the LP supply, and
5. opens the pool UTxO with the initial reserves.

Because the list is sorted and its elements are disjoint, a second pool for the
same pair is impossible: its LP name is already a head or tail, so no element
strictly brackets it.

## Same transaction on every network

The builder never branches on the network. It takes a deployment (scripts,
hashes, addresses, all from `deriveMinswap`) and the locations of two
reference scripts, and builds the same transaction:

| Network | Deployment parameters | Reference scripts |
|---|---|---|
| devnet | `off-chain/minswap/deployed/devnet/params.json` | `…/deployed/devnet/references.json` |
| preprod, mainnet | `vendor/minswap-dex-v2/deployed/<network>/params.json` | `vendor/…/deployed/<network>/references.json` |

On preprod and mainnet the derived LP policy id is checked against Minswap's
published `script.json` before anything is built. The tests also check that
each published reference UTxO holds exactly the script we derive.

What the network does change is only data the transaction reads, never its
shape: which factory UTxO covers the pair, and the addresses and policy id.

## Actors

| Actor | Role |
|---|---|
| Pool creator | Any wallet. Supplies the initial reserves and fees, and receives the creator LP. No signature from Minswap or any admin is involved. With `create --script` a script supplies the reserves and receives the LP, and the wallet only pays the fee ([`minswap-script-owner.md`](minswap-script-owner.md)) |

## Assets

| Asset | Policy | Name | Minted here |
|---|---|---|---|
| Factory NFT `MSF` | authen policy (LP policy id) | `4d5346` | 1 (the factory element count grows by one) |
| Pool NFT `MSP` | authen policy | `4d5350` | 1, locked in the new pool |
| LP token | authen policy | `sha3_256(sha3_256(policy_a ‖ name_a) ‖ sha3_256(policy_b ‖ name_b))` | `MAX_INT64` = 9 223 372 036 854 775 807 |

Minswap's `amm-v2-specs.md` writes the LP name as `SHA_256(...)`; the code
(`utils.compute_lp_asset_name`) uses SHA3-256, and the code is what runs. Our
`lpAssetName` reproduces the Aiken library's own test vector (ADA/MIN).

## Data

| Type | Encoding |
|---|---|
| `Asset` | `Constr 0 [policy_id, asset_name]`; ADA is `("", "")` |
| `FactoryDatum` | `Constr 0 [head, tail]` |
| `FactoryRedeemer` | `Constr 0 [asset_a, asset_b]` |
| `AuthenRedeemer.CreatePool` | `Constr 1 []` |
| `PoolDatum` | `Constr 0 [pool_batching_stake_credential, asset_a, asset_b, total_liquidity, reserve_a, reserve_b, base_fee_a_numerator, base_fee_b_numerator, fee_sharing_numerator_opt, allow_dynamic_fee]` |

`pool_batching_stake_credential` is `StakingHash(ScriptCredential(pool batching hash))`;
`Option` is `Some = Constr 0 [x]`, `None = Constr 1 []`; `Bool` is
`False = Constr 0 []`, `True = Constr 1 []`. The field order matches both
`types.ak` and Minswap's own encoder in `src/types/pool.ts`.

## Values computed off chain

All from the on-chain library, ported in `off-chain/minswap/pool.ts`:

| Value | Rule |
|---|---|
| Pair order | `sorted_asset`: by policy id, then token name, strictly; so ADA is always A. The request may name the pair in either order; amounts follow their assets |
| `total_liquidity` | `calculate_initial_liquidity(a, b)` = `sqrt(a·b)` by `calculate_sqrt` (Newton, floor), plus 1 if not exact |
| LP left in the pool | `MAX_INT64 − (total_liquidity − 10)` |
| LP to the creator | `total_liquidity − 10`; the 10 (`default_burn_liquidity`) stay in the pool forever |
| Pool lovelace | `min_pool_ada` = 4 500 000, plus `reserve_a` when A is ADA |

## Transaction: create pool

**Inputs**

- The factory UTxO with `head < lp < tail`, redeemer
  `FactoryRedeemer { asset_a, asset_b }`.
- Wallet UTxOs for the reserves, the output min-ADA and the fee.

**Reference inputs**

- The authen script (the minting policy) and the factory script. Mainnet
  transactions reference them rather than attach them; the devnet does the
  same so the transaction is identical in shape.

**Mint** (authen policy, redeemer `CreatePool`): exactly `+1 MSF`, `+1 MSP`,
`+MAX_INT64 LP`, and nothing else.

**Outputs**

| Output | Address | Value | Datum |
|---|---|---|---|
| Factory, left | Same address as the spent factory UTxO | min ADA + 1 `MSF` | `(head, lp)` inline |
| Factory, right | Same address as the spent factory UTxO | min ADA + 1 `MSF` | `(lp, tail)` inline |
| Pool | Pool creation address (pool script + pool stake credential), exactly | exactly: pool lovelace, `reserve_a` A, `reserve_b` B, LP left in the pool, 1 `MSP` | `PoolDatum` inline, `fee_sharing_numerator_opt = None`, `allow_dynamic_fee = False` |
| Change | Creator | creator LP + leftovers | none |

The factory outputs keep the spent UTxO's whole address. The validator matches
only the payment credential, so this is correct whatever stake part a network's
factory UTxOs carry.

**Rules the validators check** (`factory_validator.ak`, `authen_minting_policy.ak`)

- The redeemer's assets are sorted, and the LP name is computed from them.
- Exactly one input sits at the factory's payment credential, and it holds
  only `MSF` (plus ADA).
- Exactly two outputs sit at that payment credential with only `MSF` (plus
  ADA), and their datums split the list: `head₁ = head`, `tail₁ = lp = head₂`,
  `tail₂ = tail`, `head₁ < tail₁`, `head₂ < tail₂`.
- Exactly one script-address output holds `MSP`, at the pool creation address
  exactly, with the datum and value above.
- `reserve_a > 0`, `reserve_b > 0`, `total_liquidity > 10`.
- `base_fee_a_numerator = base_fee_b_numerator`, between 5 and 2000 (of
  10 000).
- The mint is exactly the three tokens above; the authen policy also requires
  exactly one input holding `MSF` and a spend redeemer on it.

No signatures, validity interval or withdrawals are required.

## Finding the factory UTxO

`listFactoryUtxos` queries UTxOs holding `MSF` by the factory script's
**payment credential** (served by Blockfrost-style indexers, so any stake part
is found), and also at the enterprise factory address, for indexers that only
answer by address. It keeps those at the factory payment credential with
exactly one `MSF` and an inline `FactoryDatum`. `selectFactory` then:

- fails with "already exists" if the LP name is any element's head or tail;
- otherwise picks the one element with `head < lp < tail`, and fails if there
  are none or several (a broken list).

On mainnet the list has one element per pool plus one, and is shared by every
pool creator: if another creation spends the chosen element first, rebuild.

## Invariants

- One pool per pair: every LP name appears as at most one head and one tail.
- The `MSF` count equals the number of pools plus one; each `MSF` is at the
  factory payment credential.
- A pool's LP supply outside the pool equals `total_liquidity − 10` at
  creation, and the pool holds the rest of `MAX_INT64`.

## CLI

`just -f off-chain/Justfile minswap-pool <command>`, or
`npx tsx minswap/create-pool.ts <command>` from `off-chain/`:

| Command | Does |
|---|---|
| `create <assetA> <amountA> <assetB> <amountB> [--fee N] [--account N] [--script] [--dry-run] [--submit]` | Builds the transaction and prints the plan. Submits on the devnet; on preprod and mainnet only with `--submit` |
| `pools` | Lists the deployment's pools |
| `mint-token <name> <quantity>` | Devnet only: mints a one-off test token under a policy signed by the wallet, to pair with ADA. Not part of Minswap. The devnet's standing test tokens are the eleven in [`devnet-tokens.md`](devnet-tokens.md), held by account 3 |

Assets are `ada` or `<policyId>.<tokenNameHex>`; amounts are in the smallest
unit (lovelace for ADA). `--fee` defaults to 30 (0.3%). The network is the
devnet if it is running (`INDEXER_URL` set), else `CARDANO_NETWORK`.

A new pool has no fee sharing, as the factory requires, but every mainnet pool
has since been given it (1666 on almost all). To make a devnet pool earn like
a mainnet one, follow creation with
`just minswap-pool-admin update-fee <x> <y> --like-mainnet typical`
([`minswap-lp-fees.md`](minswap-lp-fees.md#calibration-what-mainnet-does)).

## Not yet verified on chain

- No create-pool transaction has been submitted on preprod or mainnet. On the
  devnet, this transaction made the 16 starting pools
  ([`devnet-pools.md`](devnet-pools.md)), so its script data hash and the 4.5 ADA
  of the pool output are accepted there. The rest is checked offline: the
  arithmetic against Minswap's Aiken test vectors, the data encodings, the
  deployment and reference scripts against Minswap's published files.
- Whether the devnet indexer (Yaci Store) answers credential queries; if not,
  the enterprise-address query covers the devnet, where `deploy.ts` puts the
  factory.
- 4.5 ADA must cover the pool output's min-UTxO. It does under mainnet's
  `coinsPerUTxOByte`; a devnet with a higher value would reject the output,
  and the pool value can't be topped up because the validator fixes it.
- `amm-v2-specs.md` section 3.4.2 says the pool holds 3 ADA and the LP name
  uses SHA-256; the code says 4.5 ADA and SHA3-256. This spec follows the code.
