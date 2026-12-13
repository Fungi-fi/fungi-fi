# Devnet test tokens

> Specification of the fungible test tokens fungi-fi mints on the local devnet
> to pair in Minswap DEX V2 pools and to trade in simulations. Devnet only:
> the minting policy lets anyone mint or burn. Validator:
> `on-chain/validators/tokens.ak`. Code: `off-chain/minswap/test-tokens.ts`
> (library), `off-chain/minswap/tokens.ts` (CLI), and the `tokens` step of
> `off-chain/minswap/deploy.ts`.

## Overview

On mainnet a Minswap pool pairs ADA (or a token) with a token someone else
issued. The devnet has no such tokens, so fungi-fi issues its own: eleven
tokens, one minting policy each, all with the **empty token name**. Each one
stands in for a mainnet token in the devnet's starting pools
([`devnet-pools.md`](devnet-pools.md)); TKN10 was added for those pools. A token's
asset unit is therefore its policy id alone, as for many mainnet tokens.

The tokens are minted once per chain, by the deployment, to one wallet, the
**liquidity provider**. That wallet creates the devnet's pools and, once per chain,
hands tokens to the trader wallets (`just minswap-traders distribute`), before any
simulation. Nothing about the tokens
changes how Minswap behaves: to the DEX they are ordinary native assets.

## Actors

| Actor | Account | Role |
|---|---|---|
| Liquidity provider | 3 (`holderAccount` in `devnet-tokens.json`) | Mints and burns the tokens; creates the pools; funds trader wallets ([`devnet-traders.md`](devnet-traders.md)). Kept apart from the admin (account 0), so that pool-fee administration and LP yield never share a wallet, as on mainnet where Minswap's fee roles and liquidity providers are different parties |

Accounts 0 to 2 are the deployment's (`minswap-deployment.md`). Account 3
comes from the same `MNEMONIC`. The deployment's `wallets` step funds it with
10 ADA (collateral) and 50 000 ADA (the ADA side of pools, and fees). The
`tokens` step does the same if it finds the wallet empty, so a deployment made
before account 3 existed needs no rerun of `wallets`. With Yaci's default
mnemonic, account 3 already holds 10 000 ADA from the devnet's genesis, so
neither top-up is needed to mint. The `pools` step tops the wallet up to what
the starting pools need ([`devnet-pools.md`](devnet-pools.md)).

## Assets

| Index | Label | Decimals | Initial supply (smallest unit) | Token name |
|---|---|---|---|---|
| 0 to 10 | `TKN0` to `TKN10` | 6 | 10^15 (1 000 000 000 whole tokens) | empty |

Tokens are added by appending to `devnet-tokens.json` (by hand, or by
`pools-config.ts generate` when the pool list needs one); the `tokens` step
then mints only the new ones.

Labels and decimals are fungi-fi's bookkeeping only: the chain carries no
metadata for these tokens (no CIP-25 or CIP-68), so the label is how people
and tools tell the tokens apart. Decimals only change how quantities are
printed. The ledger caps a single mint at 2^63 − 1 units.

Policy ids, from the current `tokens.ak` (they change only if the validator
does; `just minswap-tokens list` prints them):

| Index | Policy id |
|---|---|
| 0 | `6a9a6b2e585428deb71061aec397cd75aa116ad6a08e143e67f4fc81` |
| 1 | `082b4f435d437bba37d33309e2aff85ab75390dcd0238988f89cfdfb` |
| 2 | `701a46c6d99752c0dedd2caf953c3c89dbb080440ac02f3737c5f9d1` |
| 3 | `1dfc17e72046f0558f337e0d6457e542ac4b40e0b0398ad761b544f7` |
| 4 | `df9d43592393e7fc784469c56850ca6ab2da3dbdae542fdbceae2942` |
| 5 | `b1b1c0b183e512d2e99f1fe89ab767462a1e45b484b408353bc1a990` |
| 6 | `b338405a3c320ede50950215a070d3298bd9d5e51c66c9eaf6fd0945` |
| 7 | `83034652614576e1b2ec923ed0d76125190e5db802fcad934a30ab04` |
| 8 | `4dbf638e7e1b1f2f7ed9535682b9e837f49111a7e4368e9f01fda207` |
| 9 | `e8dd316d7cee629cfc25710e167ec51247c051e319024e50a6212f04` |
| 10 | `df866bd6b7038c269a7b0ad0688af412ab337a0665dfd6b293036a70` |

In the Minswap CLIs a token is written `<policyId>.` with an empty name, for
example `6a9a…fc81.` for `TKN0`.

## Validator

`tokens(int: Int)`, a Plutus V3 minting policy, read from
`blueprint/plutus.json` as `tokens.tokens.mint`.

- **Parameter:** the token's index, applied as a Plutus `Int`. It exists only
  to make each index's script, and so its policy id, different. The policy
  never reads it (Aiken warns that it is unused).
- **Redeemer:** any Data. The off-chain code passes unit, `Constr 0 []`.
- **Rule:** none. The policy returns `True`, so any transaction may mint or
  burn any amount of any of the tokens.

Because the policy depends only on the compiled script and the index, token
*n* has the same policy id on every devnet, including after a wipe, for as
long as `tokens.ak` and its compiler are unchanged.

## Records

| File | Committed | Holds |
|---|---|---|
| `off-chain/minswap/devnet-tokens.json` | yes | `holderAccount`, the validator name, and each index's label, decimals and initial supply (a string, so no precision is lost) |
| `off-chain/minswap/deployed/devnet/tokens.json` | no, per chain | The holder's account and address; per index: label, policy id, net amount minted, and every confirmed mint (+) and burn (−) with its transaction hash and time |

Policy ids are always derived from the blueprint, never typed in. The
per-chain record sits with the rest of the deployment state and is deleted
with it when the chain is wiped, after which the `tokens` step mints the
initial supplies again.

The record tracks supply, not where tokens go: transfers to pools and traders
are not recorded. The deployment's `check` prints the net minted amount next
to the liquidity wallet's balance.

## Transactions

### Mint or burn

One transaction may mint or burn any of the tokens.

- **Inputs:** UTxOs of the liquidity wallet (ADA for the fee; for a burn,
  UTxOs holding the tokens). Collateral from the same wallet.
- **Mint:** for each token, `+quantity` (mint) or `−quantity` (burn) of
  `<policyId>` with the empty name. Each policy is attached as a script, with
  redeemer `Constr 0 []`.
- **Outputs:** change to the liquidity wallet, carrying the minted tokens.
- **Signers:** the liquidity wallet (for its inputs).

The initial mint puts every unminted token in one transaction. Each script
is 97 bytes, so the transaction stays small.

## CLI

`just -f off-chain/Justfile minswap-tokens <command>`, or
`npx tsx minswap/tokens.ts <command>` from `off-chain/`. Devnet only. Mint
and burn build the transaction and print it; they submit only with
`--submit`, and then record the transaction.

| Command | Does |
|---|---|
| `list` | Index, label, policy id, net minted on this chain, the holder's balance, and the holder's ADA |
| `mint [--submit]` | The initial supply of every token this chain has never minted, in one transaction |
| `mint <index>… --amount N [--submit]` | N more units of each listed token |
| `burn <index> <amount\|all> [--submit]` | Burns from the holder's wallet |

During deployment, `just minswap tokens` (also run by `just minswap all`)
does what `mint --submit` does.

## Invariants

1. **One token per index.** Different indexes give different policy ids
   (checked by `test-tokens.test.ts`).
2. **The record matches the blueprint.** Every command refuses to run when
   the record names a different policy id for an index than the blueprint
   gives (`tokens.ak` changed after minting): a mint would create a different
   token under the same label.
3. **The record matches the chain.** Only confirmed transactions are
   recorded, so the net minted amount is the token's supply on this chain,
   unless someone mints or burns without this tool (the policy allows it).
4. **Initial supply once per chain.** `mint` without indexes, and the
   `tokens` step, skip every index the record already has.

## Differences from mainnet

- Mainnet tokens have policies that restrict minting (a key, a time lock, a
  one-shot). These policies allow anything. That doesn't affect Minswap, which
  never looks at a token's policy, but it means supply is not fixed.
- Mainnet tokens usually carry metadata (name, ticker, decimals) through the
  token registry or CIP-68. These tokens have none, so wallets and explorers
  show bare policy ids.
