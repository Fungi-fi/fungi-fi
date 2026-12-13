# Testing the vault on preprod

Research and plan, written on 2026-12-13 before anything ran there. **The vault has since been
set up on preprod**, so the plan below is partly done. The vault itself is specified in
[`spec/vault.md`](../spec/vault.md), and how it runs there in its part
[On preprod](../spec/vault.md#on-preprod).

## Status

| | |
|---|---|
| **Done** | The [needed changes](#needed), and the setup, with one pool, ADA/tUSDM. User deposits, withdrawals and cancels. By `vault.json`'s record: 10 `settle`, each with one user's order, and one change of the params |
| **Still open** | Every order to Minswap: none is recorded from the vault on preprod. So a zap-out that pays a script, and several orders in one transaction, are still unproven. Also `exit` without the manager, the days of running it unattended, and [`--min`](#useful) |

The rest is as it was written, except for the list of changes, which says what was done.

## Summary

- The vault can be tested on preprod, after a few off-chain changes (made since). The
  contracts don't need to change.
- The main question was whether Minswap's own batchers fill orders that pay a script
  without a datum. **They do**: 415 such orders, cancellable by a withdraw script like
  ours, were filled on preprod.
- Still unproven: a zap-out that pays a script, and several orders sent in one
  transaction.
- One bug would have made about a third of the vault's transactions fail on preprod: their
  validity range started too close to the present (fixed since).

## What the chain shows

Read from Koios's public API, by decoding the datums of orders that were spent:

| Network | Order transactions | Period | Orders filled by batchers |
|---|--:|---|--:|
| preprod | 6,000 | 2026-01-16 to 2026-12-13 | 2,807 |
| mainnet | 4,000 | 2026-12-12 00:34 to 2026-12-13 13:30 UTC | 1,809 |

### Preprod

Minswap's batchers are running: the last fill was on 2026-12-13 at 13:06 UTC.

**415 filled orders have the same owner setup as the vault's**: `OAMWithdrawScript` as
the canceller, one script address as both receivers, and `EODNoDatum` for both. They come
from 23 different canceller scripts, between 2026-08-27 and 2026-12-03.

| Vault action | Minswap step | Evidence |
|---|---|---|
| `StepSwap` | `SwapExactIn`, B → A | 222 filled with that setup (another 171 were A → B) |
| `StepRemove` | `Withdraw` | 9 filled with that setup |
| `StepZapIn` | `Deposit`, one-sided | 1 filled to a script without a datum, but with a key as the canceller. 13 two-sided deposits had the vault's setup |
| `StepZapOut` | `ZapOut` | **7 filled, all to ordinary wallets** |
| Several orders in one transaction | | **none found among the 415** |

Examples to look at:

| Order | Filled in |
|---|---|
| Swap B → A, vault's setup | `ac24a12ba6672e802c02c24e062d5079965c11698f3c469cc3e73e3c01e7d0f0` |
| Withdraw, vault's setup | `b36023816adf3739e27ace79810072985e35d363432ab51ccd99490361e77406` |
| Two-sided deposit, vault's setup | `10289d49c717c3b55e417616a82a6fc48009f47e6c29084891259abdb0129f4f` |
| One-sided deposit to a script, key canceller | `9647921b7280641fd3d5efd158a6e46f097bf4b2cd33a24210559cd872b57c04` |
| Zap-out to a wallet | `b94ed58f0c898b783e8c2150cf1c7d122761b9fd2c8fe3170abe4074afea2265` |

- **Time to fill**, for 489 filled orders from scripts or paying them: median 26 s,
  95% within 87 s, at most 151 s.
- **Not filled:** 56 orders with the vault's setup were spent some other way, such as a
  cancel. I didn't look into why. A minimum that the pool couldn't meet, or an owner who
  cancelled early, would explain it.
- **Batcher fee:** recent batches took 2 Ada per order, the maximum that those orders
  allowed, as the vault assumes.
- **Reference scripts:** all six of Minswap's are unspent, with the hashes we derive.

### Mainnet

One filled order paid a script without a datum (filled in 53 s, by
`d5f04c1bf4f845300be10e8fb88560b3ade8997b6f331a8db48fe66bb1f50f8f`), and its canceller was
a key. No order had a withdraw script as the canceller. The sample covers 37 hours, so this
says little either way.

### Blocks

Over the last 200 preprod blocks, the gap between two blocks had a median of 16 s, 95%
were under 67 s, and the longest was 133 s. **38% were longer than 20 s.**

### Pools to use

| Pool | Fee | Ada in the pool | Loss on a 200 Ada zap-in (estimate) |
|---|--:|--:|--:|
| ADA/tUSDM | 0.3% | 385,595 | 0.16% |
| ADA/USDM | 0.05% | 176,111 | 0.05% |
| ADA/MIN | 1% for Ada, 0.3% for MIN | 404,921 | 0.52% |

The first two leave plenty of room under the vault's `max_slippage` of 1%.

- tUSDM: `11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214.0014df10745553444d`
- USDM: look up its policy id before setup

## Recommended changes

### Needed

All done.

1. **Start validity ranges earlier.** `batchValidity` (`minswap/txs.ts`) starts them
   20 s before now, and the vault's `actionValidity` (`vault/txs.ts`) used that as it was. A
   node should refuse a transaction that starts after the slot following its latest block, so
   this would fail whenever the last block is more than about 20 s old. The devnet has a
   block every second, so it never showed. `actionValidity` now starts at the latest block's
   time when that is earlier.
   This comes from how the node is known to work and from the gaps above; I haven't seen
   it fail.
   - `batchValidity` is unchanged, so that our devnet batcher keeps Minswap's ranges.
   - The range stays within `max_range_width` (10 minutes). Its start is also the "now"
     that the contracts use for the age of prices and `last_activity`.
2. **Wait longer for confirmations.** `vault/cli.ts` gave up after 120 s, and one gap
   was 133 s. On a public network it now waits up to 10 minutes, and looks every 5 s.
3. **Let the vault's CLI run on preprod.** Four things tied it to the devnet:
   - the network check: it allows preprod, refuses mainnet, and needs `--submit` there, except
     for the keeper, which asks;
   - the state file: `minswap/deployed/preprod/vault.json`, which is gitignored, so the
     devnet's vault is left alone;
   - token names: `<policyId>.<nameHex>` there, and `TKN0` on the devnet;
   - the faucet: it prints the address and what is missing.
4. **`vault batch` on preprod** waits until Minswap has filled the orders. Only Minswap's
   batchers can fill them there. `vault flow` and `vault scenario` are refused.
5. **Use a new recovery phrase.** The devnet's is a public test phrase, so anyone could
   take the manager's and admin's tokens.

### Useful

6. **A `--min` option for `vault send`**, to place an order that can't be filled. Without
   it, Minswap would usually fill the order before we could test a cancel or a refund.

Not needed now: a real oracle (account 4 keeps publishing prices), and changes to the
contracts.

## Plan

### 1. Zap-out to a script

This settles the main open question and needs no code changes. It uses `txValidator`, which
always succeeds: **anyone can spend what it holds**, so keep the amounts small. Its orders
use `OAMSpendScript`, and not the vault's `OAMWithdrawScript`.

```bash
export INDEXER_URL= CARDANO_NETWORK=preprod   # an empty INDEXER_URL skips the devnet
export DEMETER_API_KEY=… MNEMONIC="…"         # the new phrase. Or BLOCKFROST_PROJECT_ID, until 2026-12-30
T=11c93226aabf1e9157620857d9ac013ba111680bd837f62a7ca90214.0014df10745553444d

just minswap-script-wallet fund ada 60000000 --submit
just minswap-liquidity deposit ada 20000000 $T 0 --script --submit
just minswap-script-wallet show               # until the LP is there
just minswap-liquidity zap-out ada $T all ada --script --submit
just minswap-script-wallet show               # until the Ada is there
just minswap-script-wallet sweep --submit
```

Without `--submit`, the commands only show what they would do. I checked that these
variables select preprod, but not with a real Demeter key: our code hasn't used Demeter on
preprod yet. Close the shell afterwards, or `unset` the variables, to go back to the devnet.

**Pass:** both orders are filled within 5 minutes, and the script receives the result
without a datum.

**If zap-outs aren't filled:** the vault can withdraw and then swap instead. Both are
proven above, and it costs about 2.9 Ada more and one more round.

### 2. Make the changes above (done)

**Pass:** the emulator tests and `just vault flow` on the devnet still pass.

### 3. Set up the vault (done, on ADA/tUSDM only)

1,000 tAda, on ADA/tUSDM and ADA/USDM. `setup` asks for 300 Ada more, for the reference
scripts, deposits and fees.

**Pass:** the params, actions and reference scripts on chain match the build.

### 4. Every operation, with Minswap's batchers

| Test | Pass |
|---|---|
| Two zap-ins in one transaction | both filled, and collected together |
| Zap-out | at least the minimum comes back |
| Withdraw, then swap | the same |
| An order that can't be filled, then cancel | everything comes back except fees |
| The same with `killable` | if Minswap refunds it, the vault can collect. If it doesn't, cancel it and note that |
| User deposit, withdrawal and cancel | shares and payouts match the NAV |
| No manager for 15 minutes (first `just vault params --escape-minutes 15`: the default on preprod is a year) | account 5 collects, and `exit` pays its exact share |

### 5. Leave it running

2 or 3 days, with a trade every hour, and prices published before each one, since they
expire after 60 minutes.

**Pass:** no order gets stuck, and the NAV matches a separate calculation from chain data.

## What preprod won't prove

- **Mainnet's batchers.** The contracts are the same, but we don't know that the batchers
  behave the same. Place one small order with the vault's setup there before a launch.
- **A real oracle.** Account 4 publishes the pool's own price, so the limits against the
  oracle are only tested in form.
- **The performance fee.** We can't make a real pool's price rise when we want. It was paid
  correctly on the devnet, on a real rise.
- **Security.** The contracts still need an audit, and separate keys for each role.

## Needed to start

For a vault of your own:

- [ ] A Demeter or Blockfrost API key for preprod
- [ ] A new recovery phrase, kept in the shell or a gitignored file
- [ ] About 2,000 tAda in account 4 and 500 in account 5, from the
      [faucet](https://docs.cardano.org/cardano-testnets/tools/faucet). It reportedly gives
      10,000 a day; I didn't confirm that
- [ ] The policy id of USDM on preprod, to use that pool
