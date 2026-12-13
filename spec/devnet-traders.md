# Devnet trader wallets

> Specification of the devnet's trader wallets, the wallets that trade against
> the starting pools ([`devnet-pools.md`](devnet-pools.md)) in simulations, and
> of the one transaction that hands them the test tokens
> ([`devnet-tokens.md`](devnet-tokens.md)). Devnet only. Code:
> `off-chain/minswap/devnet-traders.ts` (library) and
> `off-chain/minswap/traders.ts` (CLI).

## Overview

Automated trading needs many wallets that hold different things, as mainnet
traders do. The devnet's genesis already gives ADA to the first twenty
`MNEMONIC` accounts (with Yaci's default mnemonic, 10,000 ADA each to accounts
0 to 19; account 20 on holds nothing). The deployment uses accounts 0 to 3. Of
the rest:

- **Account 4 is the fungi-fi protocol wallet.** It is kept out of the
  distribution, so the protocol starts from its genesis ADA and nothing else.
  It funds fungi-fi's script and pays every fee for it
  ([`minswap-script-owner.md`](minswap-script-owner.md)). It is also the vault's manager,
  admin, treasury and oracle ([`vault.md`](vault.md#on-the-devnet)).
- **Accounts 5 to 19 are traders** (15 wallets). Each one receives a random
  set of the test tokens from the liquidity provider, in one transaction, and
  keeps its 10,000 ADA. Account 5 is also the vault's user, in `just vault` and the web app.

The tokens a trader gets are drawn at random for each devnet, so a new devnet
starts with a different distribution. Each draw comes from a seed that is
recorded with the chain, so a devnet's starting wallets can be reproduced on
another one by passing that seed back.

## Actors

| Actor | Account | Role |
|---|---|---|
| Liquidity provider | 3 (`holderAccount` in `devnet-tokens.json`) | Pays every trader its tokens, and the transaction's fee and the outputs' minimum ADA |
| fungi-fi protocol wallet | 4 (the account after `holderAccount`) | The first account after the deployment's. Receives nothing here |
| Traders | 5 to 19 | Receive tokens. They place swap and liquidity orders; they are never the batcher (account 1), which Minswap's spec forbids |

## Holdings

`distribute` draws a fresh seed (16 hex digits from the operating system's
random source) unless `--seed` is given, and plans from it. For each trader, and for each test token
that has an ADA pool in `devnet-pools.json` (all eleven do), in index order:

1. **Whether the trader holds it:** with chance `holdChance` (0.75).
2. **How much, as a value in ADA:** a whole number drawn log-uniformly from
   `minAda` to `maxAda` (100 to 10,000 ADA), so small holdings are as common
   per order of magnitude as large ones.
3. **In token units:** that value at the token's price in its ADA pool's
   starting reserves, `floor(ada · 10^6 · tokenReserve / lovelaceReserve)`, at
   least 1. Holdings of tokens whose unit prices differ by orders of magnitude
   are then worth comparable amounts of ADA.

Both draws are made for every token whether it is held or not, so the draws
for one token do not shift those of the next. A trader that would hold no token
gets its first one. The generator is mulberry32 seeded with the FNV-1a hash of
the seed string; the same seed and pool list give the same plan on any
machine.

A typical draw gives each trader 6 to 10 tokens worth from about 8,000 to
28,000 ADA in all, beside its 10,000 ADA. Amounts are
in the smallest unit; prices follow the pool list, where the test tokens copy
mainnet tokens in the smallest unit (TKN4 copies SNEK, which has no decimals on
mainnet, so with the devnet's 6-decimal label a trader's TKN4 reads as a
fraction of a token).

The rules (`holdChance`, `minAda`, `maxAda`) are fixed in
`devnet-traders.ts`; the seed is what changes from one devnet to the next.

## Transaction: distribution

| | |
|---|---|
| Signed by | the liquidity provider |
| Inputs | the liquidity provider's UTxOs (key-locked; no script) |
| Outputs | one per trader, at its base address: its holdings and the minimum ADA for them; change to the liquidity provider |
| Mint | none |

One transaction for all fifteen traders. A typical draw carries about 35 ADA of minimum ADA in the outputs and costs about 0.47 ADA in fees.

Before it builds, `distribute`:

1. stops, changing nothing, if any trader already holds any test token on this
   chain (the chain decides, not the record, so a wiped devnet is distributed
   to again);
2. checks the liquidity provider holds every amount handed out;
3. with `--submit`, tops up from the faucet the liquidity provider, if it holds
   less than 4 ADA per output plus 20 ADA, and any trader holding less than
   10,000 ADA (only a `MNEMONIC` the genesis did not fund needs this).

Without `--submit` it builds the transaction, prints the plan, its seed and
the fee, and stops. A later `--submit` draws a new seed; to submit the plan a
dry run showed, pass its seed: `distribute --seed S --submit`.

## Records

| File | Committed | Holds |
|---|---|---|
| `off-chain/minswap/deployed/devnet/traders.json` | no, per chain | The seed and rules, the pool list the prices came from, the protocol wallet's account and address, every trader's account, address and holdings (token index and label, `adaValue` in whole ADA and `amount` in the smallest unit, as strings), and the distribution transaction: hash, time, and the paying account and address |

Nothing about the distribution is committed: each chain has its own, and its
record goes when the chain is wiped.

## Commands

| Command | Does |
|---|---|
| `just minswap-traders distribute [--seed S] [--submit]` | Draws a fresh seed (or uses `S`), plans, and builds the distribution; submits it with `--submit` and writes the record |
| `just minswap-traders plan [--seed S]` | Prints a plan: each trader's holdings with their ADA value, and the totals. Offline; builds nothing |
| `just minswap-traders show` | Prints this chain's record: seed, transaction and every trader's holdings. Offline |
| `just minswap-traders balances` | ADA and test tokens of the protocol wallet and every trader |

Run `distribute` after `just minswap pools`; it hands out what the pools left
in the liquidity provider's wallet.

The trading simulator ([`devnet-simulation.md`](devnet-simulation.md)) trades
from these wallets, with what they hold on chain at the time (not the record).

## Invariants

1. **The protocol wallet gets nothing.** It is never a trader, and no output
   pays it.
2. **No deployment account trades.** The protocol wallet must come after
   accounts 0, 1, 2 and the liquidity provider's, and the traders after it.
3. **Once per chain.** A second `distribute` on the same chain changes
   nothing.
4. **Different per devnet, reproducible from its record.** Each distribution
   uses a fresh seed unless one is given; the recorded seed, with the same
   rules and pool list, gives the same holdings again.
5. **Within holdings.** Nothing is submitted unless the liquidity provider
   holds every amount.

## Differences from mainnet

- **Holdings.** Mainnet wallets' holdings follow real behaviour (a few large
  holders, many small ones, holdings correlated across tokens). Here each
  holding is independent and log-uniform in a fixed range. Calibrating them
  from mainnet holders is possible later through the same Koios reads as the
  pools.
- **ADA.** Every trader starts with the same 10,000 ADA.
- **Where the tokens come from.** On mainnet, traders' tokens came from
  issuers and earlier trades; here from the liquidity provider. To the DEX they
  are ordinary native assets either way.
