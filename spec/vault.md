# The vault (Enoki V2 on Minswap)

> Specification of fungi-fi's vault: users deposit Ada for shares, and a manager
> puts that Ada into Minswap DEX V2 pools. It replaces `txValidator`, the
> always-succeeding stand-in of [`minswap-script-owner.md`](minswap-script-owner.md),
> as the owner of Minswap orders. Code: `on-chain/validators/enoki/`,
> `on-chain/validators/one_shot_token.ak`, `on-chain/lib/enoki/`,
> `on-chain/lib/minswap/types.ak`. Transactions: `off-chain/vault/`, for the
> [devnet](#on-the-devnet) and [preprod](#on-preprod).
>
> **Not audited, and not ready for mainnet.** See [Open points](#open-points).

The validators are in `on-chain/validators/enoki/`. [Design decisions](#design-decisions)
gives the reasons for their less obvious rules.

Each network can have **three vaults, one for each of [Porcini](porcini.md)'s strategies**:
Conservative, Balanced and Aggressive ([`yieldStrategies.md`](../yieldStrategies.md)). This page
is about any one of them, and [More than one vault](#more-than-one-vault) about how they live
side by side.

## Actors

| Actor | Can |
|---|---|
| User | Place an order (deposit or withdraw), and cancel it until it's filled |
| Manager (holds `manager_at`) | `settle`, `rebalance`, cancel DEX orders |
| Admin (holds `admin_at`) | Change the params, including which scripts control the vault |
| Anyone | After `escape_timeout` without the manager: `exit`, collect with `rebalance`, cancel DEX orders |
| Oracle | Publishes the price of each pool's asset in lovelace |
| Minswap batcher | Fills the vault's DEX orders. Not trusted: Minswap's scripts enforce the result |

## Assets

| Asset | Policy | Notes |
|---|---|---|
| `ParamsST`, `VaultST` | `one_shot_token` | One of each, forever. They identify the params and the vault |
| `admin_at`, `manager_at` | any | Whoever spends one signs as that actor |
| Share | `vault`, empty name | Minted and burned by `settle`, burned by `exit` |

`one_shot_token` doesn't check names or quantities: whoever sets the vault up must
check that exactly one of each was minted.

## Validators

| Script | Parameters | Role |
|---|---|---|
| `enoki/params` | `ParamsST` | Holds `ParamsDatum`. The admin can change it, if it stays well formed |
| `enoki/vault` | `ParamsST` | Holds everything, and is the policy of the shares. Only checks that one of `params.actions` is withdrawn from |
| `enoki/settle` | `ParamsST`, `VaultST` | Action: values the vault, fills users' orders |
| `enoki/rebalance` | `ParamsST`, `VaultST` | Action: takes in what Minswap returned, sends orders |
| `enoki/exit` | `ParamsST`, `VaultST` | Action: burns shares for their part of every asset |
| `enoki/order` | hash of `settle` | Holds a user's order |
| `enoki/dex_owner` | `ParamsST`, `VaultST` | The canceller of DEX orders: a refund can only go to the vault |

`settle`, `rebalance`, `exit` and `dex_owner` run by withdrawing 0 from their reward
address, so each has to be registered once. Actions have full control of the vault.

Datums are in `lib/enoki/v2/datums.ak`, and `PoolConfig` in `lib/enoki/v1/datums.ak`.
Records are encoded as lists.

### Params

What `setup` starts a vault with (`off-chain/vault/config.ts`). Those that depend on the vault are
in `off-chain/vault/vaults.ts`, and are written Conservative / Balanced / Aggressive here. The
admin can change any of it.

| Param | Value | Limits |
|---|--:|---|
| `perf_fee` | 10% | the part of the [earnings](#transactions) that goes to `treasury` |
| `pools` | chosen at setup, and [added later](#adding-pools), 10 at most | the pools that the vault can use, each with its price feed |
| `max_weight` of a pool | 40 / 50 / 30% of the NAV, and 8% for a [small stake](#small-stakes) | adding liquidity to it |
| `min_buffer` | 25 / 10 / 10% of the NAV | the Ada that must be left after adding liquidity |
| `max_slippage` | 1 / 1 / 2% | each DEX order's minimum |
| `max_oracle_dev` | 2% | how far a pool's price can be from the oracle's |
| `max_dex_fee` | 4 Ada | each DEX order's overhead |
| `oracle_max_age` | 60 minutes | the age of a price |
| `max_range_width` | 10 minutes | the validity range of an action |
| `escape_timeout` | 15 minutes on the devnet, a year on preprod | how long the manager can be away before anyone can act |
| `paused` | no | deposits only |

The limits that depend on the NAV use that of the latest `settle`. Porcini's own limits are
[stricter, or the same](porcini.md#investing): 30% of the Balanced vault in a pool, for example.

### Adding pools

`just vault add-pools <token> …` lists more of Minswap's Ada pools, with the `max_weight` of the
vault's kind. The vault keeps its address, shares and funds.

- **One transaction** mints a price feed for each new pool, publishes its spot price as the
  first one, and changes the params. So no pool is ever listed without a price.
- **The feeds have another policy** than those of the setup, whose `one_shot_token` can't mint
  again. It's the same script, for a UTxO that this transaction spends. The params name each
  feed in full, so the contracts and Porcini don't mind.
- **New pools come last.** Orders in flight and Porcini know a pool by its position, so those
  that are there keep theirs.
- It's refused for a pool that is listed already, that Minswap doesn't have, or over 10 pools.
- Stop the keeper meanwhile: both pay from the manager's wallet, and one of them could fail.

Nothing is invested by this. Porcini decides that, by the yield and the depth of the pools
([Eligibility](porcini.md#eligibility-and-ranking-rankpools)).

### Small stakes

The Aggressive vault may also list less trusted tokens, each with a `max_weight` of 8% instead of
30%: `--stakes <token>,…`, for `setup` and `add-pools`. The other two vaults refuse it.

- **The contract enforces the 8%** when liquidity is added, as for any `max_weight`. A token that
  rises can take its position over it afterwards.
- **Five at most,** so 40% of the vault. Only the CLI counts them: the contract doesn't know that
  a pool is a small stake, and the admin could list more in another way.
- **A token has to be checked by hand first**, for who can mint more of it and who holds it
  ([the checks](../yieldStrategies.md#before-a-less-trusted-token-is-listed)). The CLI only
  reminds of it, on a public network.

### Users' orders

An order's datum is `[owner, payout, action, fee, min_out]`. Nothing checks it until it's
filled. `settle` keeps `fee` for the manager, whatever it is, and the rest of the order goes
back to `payout` with the result. Our tools (`just vault` and the web app) always use a
`fee` of 1 Ada and a `min_out` of 1, and add 2 Ada that come back. So the NAV of the
`settle` that fills an order is its price, and the user isn't protected from a bad one by
`min_out`: until then, they can cancel.

## Minswap orders

The adapter is `lib/enoki/v1/dex.ak`. It reads Minswap's own datums and **fails for
anything else than these**:

| What the vault does | Minswap step | Rule on the minimum |
|---|---|---|
| `StepZapIn`: Ada → LP | `Deposit`, `DAOSpecificAmount(amount, 0)` | LP worth the Ada, minus `max_slippage` |
| `StepZapOut`: LP → Ada | `ZapOut`, to asset A | the LP's fair value, minus `max_slippage` |
| `StepRemove`: LP → both | `Withdraw` | the LP's part of each reserve, minus `max_slippage` |
| `StepSwap`: token → Ada | `SwapExactIn`, B → A | the oracle's price, minus `max_slippage` |

Every order must also have:

| Field | Value | Why |
|---|---|---|
| address | the pool's `order_address`, with its staking part | |
| `canceller` | `OAMWithdrawScript(dex_owner)`, or a key that signs if `dex_owner` is `None` | |
| `refund_receiver`, `success_receiver` | the vault's address, both | a refund would otherwise go elsewhere |
| both receiver datums | `EODNoDatum` | with the hash of a datum that nobody knows, the vault could never spend what came back |
| `lp_asset` | the pool's | all of Minswap's orders are at the same address |
| amounts | `…SpecificAmount` | with `…All`, the amount isn't what is traded |
| `max_batcher_fee`, and the tip of `expiry_setting_opt` | at most the overhead | otherwise what comes back might not complete the order |
| value | what is traded, and an overhead of at most `max_dex_fee` lovelace | |

`killable` can be either. The overhead is the batcher's fee and the Ada that carries
the result, 4 Ada with the defaults of `minswap-liquidity.md`.

A pool is recognised by Minswap's pool NFT, which all pools share, **and** its assets:
only one pool can exist for a pair. Reserves come from the datum, since the value also
has the protocol's fees.

Swapping Ada for a token, two-sided deposits, and creating pools aren't possible for
the vault. Those flows stay on `txValidator`, as tools for tests.

### Zapping out, or removing and swapping

`StepZapOut` is the usual way to turn liquidity into Ada. Minswap withdraws, then swaps
against the reserves that remain, so the proceeds are exactly those of a `StepRemove`
followed by a `StepSwap` when nobody trades in between. What changes:

- **It's cheaper by about 2.9 Ada**: one batcher fee (2 Ada) and one round of
  `rebalance` (0.86 Ada: 0.45 to send and 0.41 to collect, see [Costs](#costs)).
- **It's faster**: the vault doesn't hold the other asset for a round. `settle` can't
  run while orders are in flight, so users also wait less.
- **The limit is tighter**: `max_slippage` applies once to the whole value. With two
  orders, it applies to both withdrawn assets, and again to the swap.

| Part of the pool | Loss to fees and price impact, 0.3% pool | 1% pool |
|--:|--:|--:|
| 0.1% | 0.20% | 0.55% |
| 0.5% | 0.40% | 0.75% |
| 1% | 0.65% | 0.99% |
| 2% | 1.14% | 1.48% |
| 5% | 2.64% | 2.95% |

The loss is about `(part + fee) / 2`, the same either way. This is what to optimise:
**size matters much more than the saved fee**. With `max_slippage` at 1%, up to about
1.7% of a 0.3% pool can be zapped out at once. Larger positions have to be sold in
several rounds, and only gain if the pool recovers in between.

`StepRemove` is still needed when the pool is cheaper than the oracle by more than the
slippage allows: it doesn't depend on the price. The token can be swapped later.

## Transactions

Indices in redeemers refer to the sorted inputs of the transaction. "Refs" are
reference inputs. Every action needs a validity range of at most `max_range_width`.

| Transaction | Inputs | Refs | Outputs | Mint | Runs |
|---|---|---|---|---|---|
| **Setup: create** | the unique UTxO, Ada | | params, vault; the manager's and admin's tokens, price feeds | `ParamsST`, `VaultST`, and the tokens of those outputs | `one_shot_token` |
| **Setup: reference scripts** (3) | | | the 7 scripts | | |
| **Setup: register** | | | | | registers the 4 withdrawal scripts |
| **Update params** | params, `admin_at` | | params | | `params` |
| **Add pools** | params, `admin_at`, a UTxO of the admin's wallet | | params; a price feed for each pool | the price feeds | `params`, `one_shot_token` |
| **Place order** | the user's | | order | | |
| **Cancel order** | order, signed by `owner` | | any | | `order` |
| **Settle** | vault, orders, `manager_at` | params; pool and oracle for each asset held | one payout per order, in the order of the inputs; vault | shares | `settle`, `vault`, `order` |
| **Rebalance: send** | vault, `manager_at` | params; pool and oracle for each order | the DEX orders first; vault | | `rebalance`, `vault` |
| **Batch** | Minswap's | | to the vault's address, no datum | | Minswap's |
| **Rebalance: collect** | vault, all the returns, `manager_at` | params; to pay the fee, pool and oracle for each asset held | vault; treasury if there's a fee | | `rebalance`, `vault` |
| **Cancel DEX orders** | the DEX orders, `manager_at` | params; vault if it's not the manager | one refund per order to the vault's address, no datum | | `dex_owner`, Minswap's order script |
| **Exit** | vault, the shares | params | vault; the rest to anyone | burns shares | `exit`, `vault` |

Collecting and sending can be the same transaction.

**Creating it in one transaction** means that the state tokens are never in a wallet, and
that who looks at that transaction sees all that was minted and where it went.

**The performance fee** is a part of what was really earned, paid when liquidity turns
back into Ada. When collecting:

```
received = Ada that came back − Ada that was sent
total    = received + everything else in the vault, at today's prices
earned   = total − cost                       (nothing if negative)
fee      = perf_fee · earned · received / total
```

Once everything is sold, `total` is `received`: no price matters. What the vault was worth
at the latest `settle` never does. Losses stay in `cost`, so they're recovered before
there is a fee again. Ada that someone gives to the vault counts as earned.

Paying needs the value of everything that is held (`valuations` in the redeemer). Without
it, no fee is paid, and what was earned stays in `cost` for a later sale. `settle` keeps it
aside, so users' shares have the same price either way. This is what lets anyone recover
the orders when there is no manager, and no oracle.

**The first vault datum.** `settle` divides by the NAV and the number of shares, so
neither can start at 0. Lock some Ada that is never withdrawn, and set `total_shares` and
`nav` to that amount, `invested` and `cost` to 0, and `pending` to an empty list. Nobody
holds these shares.

**Reference scripts.** `rebalance` is about 9 kB, so the scripts are used from
reference scripts and not attached.

**Choosing the inputs.** Redeemers have the positions of inputs, so the builder chooses
every input itself, with the one that pays the fee, and stops if the SDK changed them.
Positions depend on transaction ids: the tests put the params, the vault and the
manager's token first and last.

### Costs

Measured by running the compiled scripts on the emulator, with one pool. The share of
the limits of a transaction is that of memory, always the higher one.

| Transaction | Fee (Ada) | Memory |
|---|--:|--:|
| Rebalance: send one order | 0.45 | 8% |
| Minswap's batch (the batcher pays) | 0.65 to 0.68 | 10 to 13% |
| Rebalance: collect | 0.40 to 0.42 | 5 to 6% |
| Rebalance: collect and pay the fee, 2 assets held | 0.48 | 10% |
| Cancel a DEX order | 0.35 | 5% |
| Settle, no order / one order | 0.31 / 0.35 to 0.38 | 3% / 5 to 7% |
| Setup, all 5 transactions | 1.99, and deposits | 0% |

## On the devnet

`off-chain/vault/cli.ts`, as `just -f off-chain/Justfile vault …`. It needs Minswap and its pools
([`minswap-deployment.md`](minswap-deployment.md), [`devnet-pools.md`](devnet-pools.md)),
`MNEMONIC`, and the blueprint. It also runs [on preprod](#on-preprod), and refuses any
other network.

```bash
just vault setup            # the Balanced vault, on ADA/TKN0 and ADA/TKN1, with 1,000 Ada
just vault flow             # every operation once, with checks
just vault status
```

Every command takes `--vault conservative`, `--vault balanced` or `--vault aggressive`, and is
about the Balanced vault without it. On the devnet, `setup` gives each vault pools of its own:
TKN2 and TKN3 for Conservative; TKN0 and TKN1, and small stakes in TKN4, TKN5, TKN6, TKN7 and
TKN9, for Aggressive.

Or one step at a time:

```bash
just vault prices                          # the pools' spot prices, as the oracle's
just vault send zap-in TKN0 200            # several at once: send zap-in TKN0 200 zap-in TKN1 50
just vault batch                           # Minswap's batcher fills them
just vault collect
just vault send zap-out TKN0 all           # or remove, then swap
just vault cancel                          # instead of batch
just vault deposit 100                     # a user; then `settle` by the manager
just vault settle
just vault withdraw all
just vault add-pools TKN2 TKN3             # more pools for the vault
just vault params --escape-minutes 1       # then wait, and:
just vault exit all
```

| Wallet (`MNEMONIC` account) | Role |
|---|---|
| 4 | Manager, admin, treasury and oracle |
| 1 | Minswap's batcher |
| 5, or `--account N` | User |

- **Tokens of the manager and admin**, the price feeds and the reference scripts are at
  the *enterprise* address of account 4: the same key, without the staking part. Its
  wallet's coin selection never sees them, so it can't spend them by accident.
- **The oracle is account 4**, which publishes whatever it wants: by default, the spot
  price of the pools. A price is good for 60 minutes, and 2% away from the pool's.
- **`escape_timeout`** is 15 minutes, or 2 hours with `just -f devnet/Justfile full`. On
  preprod it's a year, so the keeper doesn't have to settle just to show that the manager is
  there. Until then nobody can `exit` without the manager: to test that, lower it with
  `just vault params --escape-minutes N`.
- `minswap/deployed/devnet/vault.json` keeps the seed UTxO that the scripts come from. The
  other vaults have `vault-conservative.json` and `vault-aggressive.json`.
  After a reset of the devnet, `setup` makes a new vault. Its `onChain` has the addresses
  and tokens, for [Porcini](porcini.md#the-vault-vaultts-vault-statets), which reads the
  vault and says what the manager should do next: `just -f porcini/Justfile report vault`.
- **After a new build of the contracts**, `setup` upgrades the vault: it publishes and
  registers the scripts that changed, and the admin puts them in `params.actions` and
  `dex_owner`. The vault keeps its address, shares and funds. If `params`, `vault` or
  `one_shot_token` itself changed, they can't be upgraded: `setup` makes a new vault, and
  leaves the old one behind with what it holds. A new `settle` also changes the address of
  users' orders, so those that are waiting must be filled or cancelled before the build.
- Other trades change the pool between building and submitting. If a transaction is
  refused for an input that is gone, run the command again, or stop `minswap-simulate`.

### On preprod

The same commands run on preprod, with `INDEXER_URL` blank and `CARDANO_NETWORK=preprod`, a
key (`BLOCKFROST_PROJECT_ID` or `DEMETER_API_KEY`) and a `MNEMONIC` of its own: never the
devnet's, which everyone knows. [`off-chain/preprod.md`](../off-chain/preprod.md) has what was
found out about preprod beforehand. What differs:

- **Nothing is sent without `--submit`**, except by the keeper, which asks each time, or never with `--yes`.
- **Pools are named by their token**, `<policyId>.<nameHex>`, and `setup` needs `--pools`. Small
  stakes are only listed if `--stakes` names them.
- **Minswap's own batchers fill the orders.** `batch` only waits for them.
- **No `flow` or `scenario`**, which need our own batcher and traders.
  The keeper looks at one vault every 60 s, and not at each of them.
- There's no faucet to call: the command says what the wallet misses.
- `vault.json` is in `minswap/deployed/preprod/`. Like the devnet's it isn't in git, so a new
  clone doesn't know the vault: the [README](../README.md#run-the-web-app-on-preprod) has what
  to put there.

To add another, name its tokens:

```bash
just vault setup --vault conservative --pools <token>,<token> --submit
just vault setup --vault aggressive --pools <token>,<token> --stakes <token>,… --submit
```

The Balanced vault is set up there, and started with one pool, ADA/tUSDM. The Conservative vault
was set up on 2026-12-16, on ADA/tUSDM and ADA/USDM, with the same wallet in every role. Their scripts and tokens are in the
[README](../README.md#deployed-on-preprod).

### The keeper

`just vault keeper` does what [Porcini](porcini.md#decisions-decidets) decides, as the
manager, and **asks before each transaction**. Without someone there to answer, it only
runs with `--yes`, which agrees to everything ([below](#without-anyone-there)).

```bash
just -f porcini/Justfile dev     # one terminal: what to do (on preprod: `preprod` instead of `dev`, and it needs an hour of history to invest)
just vault keeper                # another: do it. [--vault ID] [--porcini URL] [--every SECONDS] [--yes]
just vault batch                 # a third, on the devnet: fill the orders, when it says `wait` (the trading simulator also does)
```

- **One keeper for all the vaults.** It looks at those that are set up in turns, or only at the one
  of `--vault`, and what it says starts with `[<id>]` if there are several. Don't run two: the
  vaults share the manager's wallet, and they would spend each other's UTxOs. It only looks which
  vaults there are when it starts, and doesn't start if one of them can't be opened: it says why,
  and `--vault` runs it for another one meanwhile.
- **How often.** A vault that has more to do is asked about again without waiting, after the
  others had their turn. Otherwise there are 60 s between two looks on preprod, whichever vault
  they're at, so that three vaults don't take more of an API's requests than one. On the devnet
  each vault has its turn every minute, as often as Porcini polls there.
- **Porcini only gives the action, the pools and the amounts.** The keeper builds the
  transaction itself from the chain, with the code of the other commands, and shows what is
  in it: amounts, the least that each order can return, fees, users' orders.
- **Only `y` sends it.** `n` leaves it for 5 minutes, or until there's something else to do.
  `q`, Ctrl-C and the end of the input stop the keeper.
- **What is sent is as good as what was shown.** It's built again after the answer, as pools
  move meanwhile. It asks again if an order would return 0.5% less, the NAV or a price
  differs by 0.5%, or the network's fee is 0.2 Ada higher. If the vault or one of the users'
  orders changed, or it can't be built any more, nothing is sent and Porcini is asked again.
- **An approved transaction is sent up to 10 times.** Every trade replaces the pool that the
  vault's transactions refer to, so on a busy pool many come too late. All tries spend the
  same UTxOs of the vault, so only one can go through. What keeps failing is left for 30 s.
- **Prices first.** If Porcini can't use a price, publishing it is a transaction of its own,
  with its own question. `collect` also works without.
- **No empty `settle` for users' orders.** If Porcini saw an order that was filled already, or
  that can't be, nothing is sent: it would only cost the fee.
- It never changes the params, so it can't add a pool or pause the vault. The manager's key
  stays in `off-chain/`; on the devnet the same wallet is also the admin.

It trusts Porcini to decide when and how much, within the vault's limits. Porcini listens on
this machine only, and has to be on the same network and answer for the same vault: the keeper
refuses anything else. A Porcini from before there were several vaults has to be restarted.

#### Without anyone there

`just vault keeper --yes` shows each transaction and sends it. `just -f devnet/Justfile full`
([`devnet/README.md`](../devnet/README.md)) runs it like that.

- **All the checks above stay**, and so do the vault's scripts: the order's minimum, the
  price limits, `isAsGood` when it's built again, 10 tries, and the pause after a failure.
- **It has no limit of its own** on how often or how much it trades. If Porcini decides badly,
  each trade can cost up to `max_slippage` and `max_dex_fee`, and nobody stops it. `--yes`
  runs on the devnet and on preprod, where nothing has real value. No command of `just vault`
  runs on mainnet. Before one does, the keeper needs such limits.

### Scenarios

`just vault scenario` tests the whole system on the devnet: users and traders do something,
and it waits until the vault has reacted. It moves the user, the traders and the batcher
(the [simulator](devnet-simulation.md), with its trader wallets), and never the vault.

```bash
EARN_FIRST=false just -f porcini/Justfile dev     # one terminal: decides, at the fast pace
just vault keeper --every 15                      # another: answer what it asks
just vault scenario                               # a third: all scenes, or name some: `scenario invest runaway`
```

`runaway` and `return` need `EARN_FIRST=false`: otherwise the vault keeps its position until that
has [earned its fees](porcini.md#earning-the-fees-first), which takes hours.

| Scene | What happens | It passes when |
|---|---|---|
| `deposit` | A user deposits 500 Ada, or what brings the vault to 10,000 | They have their shares |
| `invest` | Traders get busy on the pool, both ways | The vault has LP tokens of it (right away, if it had some) |
| `withdraw` | A user withdraws a tenth more than the vault has in Ada, or all they have | They are paid, if need be after a sale |
| `runaway` | 9 trades in 10 sell the token (`--trend up`: buy it), twice as many as before | At least half of the position is sold |
| `return` | Trading calms down | The vault has more LP tokens again |

Each has 20 minutes (`--timeout`), and the first that fails ends the run, with what Porcini
said about the pool. The user is account 5 (`--account`) and the pool ADA/TKN0 (`--pool`).
It needs the simulator's service stopped. On the emulator, all five take 15 to 25 minutes
of the chain's time, most of it for `runaway` and `return`.

### Tests without a devnet

`off-chain/vault/*.test.ts` run all of this on an emulator (`emulator.ts`): the SDK builds and signs
as it does for the devnet, and `aiken tx simulate` runs the compiled scripts of the vault
and of Minswap. Those that need the emulator are skipped if `aiken`, the blueprint or
Minswap's checkout is missing. The emulator doesn't check the fee, the collateral, the hash of the script data,
or the order of redeemers: only a real node does.

## Invariants

- Only `params.actions` can spend from the vault or mint shares.
- Nothing that a DEX order returns, filled, killed, expired or cancelled, can go anywhere
  but to the vault's address, and the vault can always spend it.
- A DEX order costs at most `max_dex_fee` and `max_slippage`, measured with the oracle.
- `settle` can't run while a DEX order is in flight. All of them are collected at once.
- Shares are minted and burned at the NAV of the same transaction.
- The performance fee is only paid on earnings, when liquidity turns back into Ada, and
  they are measured then. Collecting never depends on a price.

## Design decisions

| Decision | Why |
|---|---|
| `StepZapOut` | [see above](#zapping-out-or-removing-and-swapping) |
| The performance fee is on what is earned at the time of the sale | on the value at the latest `settle`, it could be paid on a gain that is gone |
| `rebalance` compares the order's `lp_asset` to the pool's | orders for all pools have the same address |
| Orders can't ask for a datum | `rebalance` would ignore it, and the manager could lock funds forever |
| The tip for expired orders counts as a fee | a high tip would leave the order pending forever |
| `dex_owner`: refunds have no datum, and exactly the order's tokens | a datum hash would lock the refund. `rebalance` refuses tokens that it doesn't know, so adding one would block the vault until the admin intervenes. After `escape_timeout`, anyone could do either |

## More than one vault

Three vaults, each with its own strategy. A vault's id is its strategy's: `conservative`,
`balanced` or `aggressive`. Any of them can be missing.

The contracts needed no change for it. All the scripts of a vault come from the UTxO that its
setup spends, so each has its own params, tokens, shares, and addresses for funds and users'
orders. `settle`, `rebalance` and `exit` refuse the inputs of another vault, so a transaction
only ever serves one.

A strategy is Porcini's settings for a vault, and the vault's [params](#params), which limit them
on chain. Around the contracts, each part knows the three by their ids:

| Where | What it does |
|---|---|
| `just vault` | `--vault <id>` picks the params, the devnet's pools and the record (`off-chain/vault/vaults.ts`). `setup --new` makes another vault with that id, and replaces its record |
| The records | In `off-chain/minswap/deployed/<network>/`: `vault.json` is Balanced's, which was there first. The others are `vault-conservative.json` and `vault-aggressive.json` |
| Porcini | One process and one database for all. `/vaults/<id>/decision` decides with that strategy's settings (`porcini/src/strategies.ts`) |
| Keeper | [One for all](#the-keeper), in turns |
| Web app | A card for each (`frontend/src/lib/vaults.ts`). Every order says which vault it's for |

**What they share:** the manager's wallet, and with it the manager, admin, treasury and oracle;
Porcini; and Minswap's pools. So they're separate in what they hold, and not in who runs them. A
pool that two vaults use has a price feed for each, and their shares of it add up: Balanced's 1%
and Aggressive's 2% can be 3% of one pool.

## Open points

- **The oracle is still a placeholder** (`lib/enoki/v1/oracle.ak`). On the devnet and on
  preprod, fungi-fi publishes prices in that format. Mainnet needs an actual provider, and a
  new adapter.
- **Mainnet batchers** aren't known to fill orders like the vault's, which pay a script
  without a datum and have a script as the canceller. Minswap's contracts allow it, and its
  batchers on preprod [do it](../off-chain/preprod.md#what-the-chain-shows). This needs one
  small order on mainnet before a launch.
- A malicious manager can slowly drain the vault, `max_dex_fee` and `max_slippage` at a
  time: the number of orders isn't limited.
- **Paying withdrawals can leave the vault unable to sell.** `settle` pays until 5 Ada are
  left, and a DEX order needs 4 more. Someone then has to deposit or give Ada before any
  liquidity can be sold (or use `exit`, once they can). Nothing on chain prevents it.
  [Porcini](porcini.md#raising-cash) sells before that happens.
- The cost of selling liquidity for a withdrawal is paid by those who stay: the withdrawal
  is paid at the NAV.
- Removing a pool that the vault still holds blocks `settle`. Remove its liquidity first.
- **What has run on a real node.** On the devnet, these passed on 2026-12-13, with costs
  close to the [emulator's](#costs): setup, `just vault flow`, two pools at once, a change
  of the params, a user cancelling their own order, and recovery by a user without the
  manager, then `exit` for exactly their part (20% of the shares, 20% of each asset).
  Then `rebalance` got its new performance fee, and the vault was upgraded in place. It
  paid 0.478787 Ada on 5.16 Ada of earnings after a real rise of the price, and nothing
  on a sale with a loss.
- **On preprod, the vault hasn't traded yet**, going by the transactions in its `vault.json`:
  setup, 10 `settle` with a user's order each, and a change of the params, all on 2026-12-13.
  Sending an order to Minswap's own batchers, and collecting it, is still to be tested.
- **Conservative and Aggressive have only run in tests**, on the [emulator](#tests-without-a-devnet):
  two vaults side by side with one keeper, and seven pools at once, which took 30% of a
  transaction's memory limit at most. Not yet on the devnet or on preprod.
- On the devnet and on preprod, one key is the manager, the admin, the treasury and the
  oracle. With real money they must be separate, and the admin a multisig.
