# Porcini: the decision engine

> Porcini decides where each fungi-fi vault's ADA should earn LP fees on Minswap
> DEX V2, and how a user's deposit or withdrawal turns into Minswap orders. It
> computes; it never signs or submits. Code: `porcini/src/` (`math.ts`,
> `quote.ts`, `yield.ts`, `strategy.ts`, `strategies.ts`, `vault.ts`,
> `vault-state.ts`, `decide.ts`, `advisor.ts`, `scorecard.ts`), served by `server.ts`.

## Scope

| Porcini does | Porcini doesn't |
|---|---|
| Exact Minswap quotes for swap, deposit, withdraw and zap-out | Build, sign or submit transactions |
| Measures each pool's fee yield from its stored snapshots | Hold keys or funds |
| Ranks pools, sizes allocations, decides when to move | Change the vault's params, such as its list of pools: that's the admin's |
| Reads the vaults, and decides what their manager should do next in each | Publish prices |

Its output is the **decision** for a vault ([below](#decisions-decidets)): the next thing that the manager should do, with the amount of each trade. The [keeper](vault.md#the-keeper) in `off-chain/`, which has the manager's key, carries it out with the transactions of [`vault.md`](vault.md). Those quote each trade again from the pool, and the vault's scripts check it, so a wrong decision can cost fees and slippage within the vault's limits, and nothing else.

Yields come from Porcini's own snapshots. For a decision, the vault and its pools are read from the chain; the quote routes use the latest snapshot. It shares no code with `off-chain/` (AGENTS.md rule 5): `math.ts` and `vault.ts` are ports. What it has to know is in files: `script.json` for Minswap, which `off-chain/` writes for the devnet and Minswap publishes for preprod, and for each vault the `onChain` part of the record that `off-chain/` writes.

It follows **up to three vaults, each with its own strategy**: `conservative`, `balanced` and `aggressive`. They share the code, the snapshots and the rules on this page, and differ only in [their settings](#the-three-strategies). One that isn't set up is left out, and doesn't keep the others from running.

## Units and rounding

- Every amount is a `bigint` in base units. ADA is in lovelace.
- Ratios (APY, shares of a pool) are `number`s, for ranking and display only. No amount is derived from a `number`, except an allocation size scaled from basis points.
- Minswap's own formulas floor, exactly as `math.ak` does. Porcini's vault arithmetic rounds **in the vault's favour**: shares minted and amounts paid out are floored.
- Values "in ADA" are taken at the pool's spot price: an LP position is worth `amountA + amountB · reserveA / reserveB` lovelace, floored. This applies only to pools with ADA as asset A; ADA always sorts first in a Minswap pair.

## Minswap math (`math.ts`)

This is a line-for-line port of `off-chain/minswap/liquidity.ts`, `fees.ts` and `pool.ts`, which are themselves ports of Minswap's `math.ak`. The port includes:
- `amountOut`, `earnedFeeIn`, `earnedFeeInFraction`, `depositSwapAmount`, `depositAmount`, `withdrawAmount`, `zapOutAmount`, `withSlippage`;
- `growthIndex`, `annualise`, `swapFeeSplit`, `calculateSqrt`;
- the constants.

`math.test.ts` repeats the off-chain test vectors, so that a change to either copy shows up as a failing test.

## Quotes (`quote.ts`)

Each quote is a pure function of one pool state. It assumes the pool's base fees, as the batcher sends no volatility fee ([`minswap-lp-fees.md`](minswap-lp-fees.md)). Order options default to 1% slippage, a 2 ADA max batcher fee and 2 ADA of output ADA.

| Quote | Returns |
|---|---|
| `quoteSwap(pool, aToB, amountIn)` | `expectedOut`, `minimumReceive`, `priceImpactBps`, `tradingFeeNumerator`, `orderValue` |
| `quoteDeposit(pool, amountA, amountB)` | `expectedLp`, `minimumLp`, `orderValue`, the implicit swap's trading fee `swapFeeA`/`swapFeeB`, `shareBps` of the pool after the deposit |
| `balancedAmountB(pool, amountA)` | The smallest `amountB` whose LP ratio is at least `amountA`'s, so that the deposit swaps nothing or only a rounding remainder |
| `quoteWithdraw(pool, lp)` | `expectedA`, `expectedB`, `minimumA`, `minimumB`, `orderValue` |
| `quoteZapOut(pool, aToB, lp)` | `withdrawnA`, `withdrawnB`, `expectedOut`, `minimumReceive`, `orderValue` |
| `positionValue(pool, lp)` | `amountA`, `amountB`, `valueA` (spot, in asset A), `share` |

**The implicit swap fee of a deposit.** Minswap swaps part of the side that is over-supplied relative to the pool ratio. Porcini reports the trading fee on that swap, `floor(swapAmount · fee / 10000)`, where `swapAmount = floor(n / d)` from `depositSwapAmount`. This figure is for reporting. The LP amount comes from `depositAmount` alone.

## Yield (`yield.ts`)

Porcini measures a pool over a window (24 h at the normal [pace](#pace)) from its stored snapshots:

| Figure | Definition |
|---|---|
| `from`, `to` | The oldest snapshot inside the window, and the newest snapshot |
| `growth` | `growthIndex(to) / growthIndex(from) − 1`. This is the LP fee yield over the window: net of the protocol's cut, before impermanent loss ([`minswap-lp-fees.md`](minswap-lp-fees.md)) |
| `feeApy` | `annualise(growth, elapsed)`, compounded |
| `priceChange` | `r − 1`, where `r` is the price of B in A at `to` over that at `from` |
| `impermanentLoss` | `2·√r / (1 + r) − 1` (≤ 0): an LP's value against simply holding the same tokens, for that price change |
| `ilApy` | `impermanentLoss · year / elapsed`, linear. A deliberately pessimistic yearly rate, since the price may well revert |
| `netApy` | `(growth + impermanentLoss) · year / elapsed`, linear. It's above 0 exactly when LPs did better over the window than holding. `feeApy + ilApy` would compound only the fees, and so hide a loss: for a day with 0.3% of fees and a price down 30%, +98% (with `ilApy` capped at −1, as it was) instead of −463% |
| `tvlA` | `2 · reserveA` at `to` (in A, at spot) |

A window needs at least two snapshots more than 0 ms apart. Otherwise the yield is `null`, with a reason.

**The fall of a token** (`fallFrom`) is how far its price is under its high within a window, for the [token stop](#the-token-stop). The high is the highest price that two snapshots in a row had. There are two figures: `now`, at the price now, and `held`, at the highest of the price now and those of the last two snapshots. With fewer than two snapshots there is none.

## Strategy (`strategy.ts`)

The rules are the same for all three strategies, and every one errs towards doing nothing. How careful they are depends on the settings.

### The three strategies

`strategies.ts` has them. What they're for, and why the numbers are what they are, is in [`yieldStrategies.md`](../yieldStrategies.md). The [pace](#pace) is each strategy's own as well.

| Setting | Conservative | Balanced | Aggressive |
|---|--:|--:|--:|
| `minTvlLovelace`, ADA a side | 250,000 | 20,000 | 50,000 |
| `maxPoolShareBps` | 0.5% | 1% | 2% |
| `maxVaultShareBps` | 35% | 30% | 25% |
| `cashReserveBps` | 25% | 5% | 10% |
| `horizonDays` | 90 | 30 | 30 |
| `safetyFactor` | 3 | 2 | 1.25 |
| `ilWeight` | 1.5 | 1 | 0.5 |
| `maxFall` | 20% | none | 40% |
| `maxEntriesPerYear` | none | none | 6 |

Aggressive's small stakes have no setting here. Their 8% is the pools' `max_weight` in [the vault's params](vault.md#params), and Porcini takes the smaller of the two limits.

### Settings (Balanced's, the defaults)

| Setting | Default | Why |
|---|---|---|
| `minTvlLovelace` | 20,000 ADA | Shallow pools have high price impact and can be manipulated |
| `minHistoryMs` | 1 h (3 minutes at the fast [pace](#pace)) | A yield measured over minutes is noise |
| `maxPoolShareBps` | 100 (1%) | Keeps price impact and exit cost low |
| `maxVaultShareBps` | 3,000 (30%) | No more than 30% of the vault in one pool |
| `cashReserveBps` | 500 (5%) | Kept as ADA, so small withdrawals need no orders |
| `horizonDays` | 30 | The period over which a move must pay for itself |
| `safetyFactor` | 2 | Expected gain must be at least twice the cost |
| `ilWeight` | 1 | How many times impermanent loss counts in `netApy` |
| `maxFall` | none | The [token stop](#the-token-stop) |
| `maxEntriesPerYear` | none | The [limit on round trips](#the-limit-on-round-trips) |
| `txFeeLovelace` | 0.4 ADA | Estimated network fee per order transaction |
| `slippageBps`, `maxBatcherFee`, `outputAda` | 100, 2 ADA, 2 ADA | As for quotes |

### Order cost

Each order costs `maxBatcherFee + txFeeLovelace`. The order's output ADA comes back with the result, so it is not a cost.

### Eligibility and ranking (`rankPools`)

A pool is **eligible** when all of these hold:
1. Asset A is ADA.
2. `tvlA ≥ 2 · minTvlLovelace`.
3. Its yield is known over at least `minHistoryMs`.
4. `netApy > 0`. With another `ilWeight` than 1, it's `netApy + (ilWeight − 1) · ilApy`, here and everywhere below.
5. Its token isn't `maxFall` or more under its high.

Eligible pools are ranked by `netApy`, highest first. Every pool is returned, and an ineligible pool carries its reasons.

### The token stop

With a `maxFall`, a position is sold when its token is that far under its high within the exit window, whatever the pool earns and whatever leaving costs.

- **Both figures must say so,** `now` and `held`. So the fall has to be there at two snapshots in a row and now: one odd snapshot doesn't sell.
- **`now` alone keeps new ADA out.** The pool can't be entered again either, for as long as the token is that far under the high.
- **It can be slow.** The vault's `max_slippage` applies as for any sale, so a position may leave [in parts](#leaving).

### Earning the fees first

With `EARN_FIRST`, a position is only sold by choice once the trading fees that it has earned pay for the orders: 2.4 ADA to leave a pool that loses, and 4.8 ADA to move to a better one. This comes on top of the rules of [Rebalance](#rebalance-rebalance), which go by what a move is *expected* to earn. It's on at the `fast` [pace](#pace), where minutes of noise would otherwise move a position back and forth, and off at the `normal` one.

- **What it has earned** is the growth of the pool's index since the decision before, on the liquidity that was there then, added up in Porcini's database (`vault_stays`). Liquidity that is added starts from 0, and what is sold takes its part along. A new database starts from 0 as well.
- **Only the orders' fees count,** for the batcher and the network. What the pool's own fee and the price impact of the trades cost is part of Rebalance's test.
- **It doesn't hold back** the [token stop](#the-token-stop), leaving a pool that got too shallow, [raising cash](#raising-cash) for withdrawals, filling users' orders, or investing ADA that is idle.
- **So a strategy without a token stop, Balanced, stays in a pool that falls** until its fees have paid for the order.

### The limit on round trips

With `maxEntriesPerYear`, a pool that the vault entered that often within the last 365 days gets no new position. Adding to a position that is there is allowed, and so is every sale.

- An entry is the moment that a decision first sees the pool's liquidity in the vault. Liquidity that is on its way out still counts as there, so an order that is cancelled or refunded isn't a new entry. Selling a part isn't a round trip either.
- The count is in Porcini's database (`vault_stays`). **A new database starts from 0.**
- At the fast pace the limit is the same, so on a devnet that runs for long it can be reached.

### Allocation (`allocate`)

Input: the ADA that can be used (`capital`), and the ranked pools with their current states.

1. **Reserve:** `deployable = capital − capital · cashReserveBps / 10000`. For the vault, it's a part of the NAV instead ([Investing](#investing)).
2. **Sizing:** walk the eligible pools in rank order. Each pool's size is `min(remaining − overhead, capital · maxVaultShareBps / 10000 − held, 2·reserveA · maxPoolShareBps / 10000 − held)`. `overhead` is what an order ties up, `maxBatcherFee + outputAda + txFeeLovelace` (4.4 ADA), and `held` is what is in the pool already.
3. **Shape:** deposit one-sided, `amountA = size` and `amountB = 0`. Minswap's deposit already swaps the optimal amount internally, in one order. Swapping first and then depositing balanced would cost a second batcher fee for at best the same LP.
4. **Worth it?** Compute the cost of getting in and out:
   - `entryCost = orderCost + (size − positionValue(expectedLp))`
   - `exitCost = orderCost + (positionValue(expectedLp) − zapOutToA(expectedLp))`

   The deposit goes ahead only if `size · netApy · horizonDays / 365 ≥ safetyFactor · (entryCost + exitCost)`.
5. If the deposit isn't worth it, or the vault wouldn't accept it, the next pool gets the ADA.
6. Anything not placed stays as ADA (`unallocated`), with the reason.

### Rebalance (`rebalance`)

Input: the vault's positions (`poolId`, `lp`), and the ranked pools.

- **Exit:** a position in a pool that is no longer eligible for reasons 1–2 (structure, depth), or whose token [fell too far](#the-token-stop), is zapped out to ADA unconditionally. A pool whose `netApy ≤ 0` is exited only if its expected loss over the horizon exceeds `safetyFactor · exitCost`.
- **Move:** a position moves to the best eligible pool it isn't in only if `(netApy_best − netApy_current) · value · horizonDays / 365 ≥ safetyFactor · (exitCost + entryCost_best)`. Only the part that fits under the target's caps is sold, and only that part counts. The target must also pass the allocation's own tests, otherwise what is sold would end up as ADA, or back where it came from.
- A move is two actions: the zap-out, then a deposit marked `after` the zap-out's index. The deposit amount is the zap-out's `minimumReceive` less one order's overhead, so it is still affordable on the worst fill. The executor should re-quote it once the zap-out fills.

**What entry and exit cost in practice.** A one-sided deposit swaps about half of itself inside the pool, and a zap-out swaps about half back. Each swap pays the trading fee and moves the price. For a 30,000 ADA position in a 5.28M-ADA pool at 0.3%, that is ≈ 0.58% of the position for the round trip. This is why positions are capped at 1% of a pool and moves need a clear gain.

## The vault (`vault.ts`, `vault-state.ts`)

The vault's rules are those of [`vault.md`](vault.md), and the code follows `off-chain/vault/math.ts` and `plan.ts`. `vault.test.ts` and `vault-state.test.ts` have vectors made with the off-chain code.

| What | How |
|---|---|
| Where it is | `onChain` in `off-chain/minswap/deployed/<network>/vault.json` for Balanced, and in `vault-conservative.json` and `vault-aggressive.json` for the others, with the network `devnet` or `preprod`. Every `just vault` command that opens the vault keeps it right |
| What is read | The params, the vault's datum and value, what Minswap returned, users' orders, the price feeds |
| Value of LP tokens | `2·√(reserveA · reserveB · price) · lp / totalLiquidity`, at the oracle's price. The scorecard uses the spot price instead |
| NAV | `cash + invested − perf_fee · (invested − cost)`, as the next `settle` would find it |
| A deposit gets | `amount · totalShares / NAV` shares, rounded down |
| A withdrawal gets | `shares · NAV / totalShares` lovelace, rounded down |

**Who pays when a withdrawal forces a sale:** everyone who stays. The contract pays withdrawals at the NAV, which doesn't have the cost of selling. Porcini used to have another model (the withdrawer pays, and a fee above a high-water mark paid in new shares), which wasn't the contract's. Charging the withdrawer would take a change of the contract.

**Prices.** A trade asks for a new price sooner: as soon as the pool's is more than a quarter of `max_slippage` away. The vault holds the trade's result against the oracle's price, so that gap comes off what the trade may lose, and could keep the vault in a pool that falls. Apart from that, the vault only accepts the oracle's price if it's recent and close to the pool's. If it isn't, the decision says so in `stalePrices`: the price has to be published again first. Porcini then works with the pool's own price, as if the oracle will agree. It counts a price as old at 90% of `oracle_max_age`, so that it's still good when the transaction arrives.

## Decisions (`decide.ts`)

The vault does one thing at a time: `settle` can't run while orders are in flight, and they are all collected at once. So a decision is only the **next step**. Once it's on chain, ask again. The first of these that applies:

| Action | When | The manager runs |
|---|---|---|
| `collect` | All the orders in flight are back, filled or refunded | `just vault collect` |
| `cancel` | They aren't, 10 minutes after they were sent | `just vault cancel` |
| `wait` | They aren't, yet | |
| `raise-cash` | Withdrawals would leave less ADA than the floor, and there's liquidity to sell | `just vault send zap-out …` |
| `settle` | Users' orders can be filled | `just vault settle` |
| `send` | Positions to leave, otherwise ADA to invest | `just vault send …` |
| `settle` | None of these, and the manager has been quiet for half of `escape_timeout`. Otherwise anyone could act in their place | `just vault settle` |
| `hold` | Nothing to do | |

The keeper reads `network`, `strategy`, `vault`, `action`, `reason`, `stalePrices` and `trades` (`type`, `pool`, `poolId`, `amount`, `reason`), and refuses an answer that it doesn't know: change `parseDecision` in `off-chain/vault/keeper.ts` along with them.

With the trades come a `reason`, and `notes` with what was considered and left, and why.

### Pace

How long Porcini looks before it acts is `PACE`, and depends on the strategy:

| Setting | `normal`: Conservative / Balanced / Aggressive | `fast` | |
|---|---|---|---|
| `POLL_INTERVAL` | 5m for all | 1m for all | between snapshots |
| `WINDOW` | 7d / 24h / 6h | 10m / 5m / 4m | a pool is entered on its yield over this |
| `MIN_HISTORY` | 2d / 1h / 1h | 6m / 3m / 3m | once this much is known |
| `EXIT_WINDOW` | 14d / 7d / 2d | 20m / 10m / 8m | a position is left on its yield over this, once half is known. Also the window of the token stop |
| `EARN_FIRST` | false for all | true for all | a position has to [earn its orders' fees](#earning-the-fees-first) before it's left by choice |

Each can be set by itself, and is then the same for all three strategies.

`fast` is for tests on the devnet, and what `just -f porcini/Justfile dev` uses. It's much too nervous for real pools, so preprod is `normal` unless `PACE` says otherwise. Nothing else changes with the pace, and no test gets weaker: for Balanced, a trade still has to earn twice its cost within 30 days, at the yield of the window.

A decision doesn't wait for a poll. It reads the vault and the pools from the chain whenever it's asked for, and the snapshots only give the start of each window.

### Networks

Porcini runs on the devnet or on preprod, one at a time ([how](../porcini/README.md#on-preprod)). The rules are the same on both. What differs on preprod:

- It stores only ADA pools with at least 10,000 ADA a side, half of the strategy's minimum depth. So the rankings, quotes and backtests don't have the smaller ones.
- A decision reads only the pools that the vault lists, whatever their size.
- `/health` and the routes of the vaults say which `network` they're about. The keeper and the web app refuse another one than theirs.

### Raising cash

Each order takes 4 ADA along. A vault that paid out its last ADA couldn't sell anything, and whoever withdraws next would be stuck. So liquidity is sold **before** `settle` if it would leave less than the floor:

```
floor = 5 ADA (the least that settle leaves) + 4 ADA for each position
```

The pools that earn least go first, and only as much as is missing, counted at each order's minimum.

### Leaving

The rules of [Rebalance](#rebalance-rebalance), with three differences:

- **Only the sale.** A decision is one step, so a move is the zap-out alone. Once it's collected, [Investing](#investing) places the ADA, by its own rules. The pool to move to must be `active`, and its yield known over the longer window too.
- **A longer look.** A position is judged on its yield over `exitWindowMs` (7 days for Balanced), known for at least half of that. Over one day, a move of the price of 7% outweighs a fee yield of 15% a year, and the position would be sold and bought back.
- **In parts.** The vault refuses to sell at more than `max_slippage` under the oracle's value. An order sells the most that passes with 0.2% to spare (`fillMarginBps`), so that a small move doesn't leave it waiting. The rest follows in the next rounds. A part under 240 ADA isn't worth its order, and waits for the pool and the oracle to agree better.

### Investing

The rules of [Allocation](#allocation-allocate), where:

- only the pools of the vault's params count, if they're `active`;
- the reserve is the larger of `cashReserveBps` and the vault's `min_buffer`, of the NAV;
- the cap is the smaller of `maxVaultShareBps` and the pool's `max_weight`;
- the NAV is the less favourable of the one now and the one of the latest `settle`, which is what the vault checks;
- a pool is ranked by **the lower of its yields** over the two windows of the [pace](#pace), 1 and 7 days for Balanced, once half of the latter is known. Otherwise one would buy what the other sells;
- a pool is left out if the vault's `max_slippage` wouldn't let the position out again, which is the case when its fees are over about 1.6% with a `max_slippage` of 1%;
- a pool that the vault entered [too often](#the-limit-on-round-trips) gets no new position.

## Scorecard and backtest (`scorecard.ts`)

### Position report

Did a position make money, and why? The baseline is keeping the ADA. A report takes:
- `deposited`: lovelace of ADA put in;
- `lp`: the LP held;
- the pool's state at entry: the first snapshot at or after `since`;
- the pool's state now.

| Part | Definition |
|---|---|
| `valueAtEntry`, `valueNow` | `positionValue(pool, lp).valueA` at entry and now |
| `cashOutNow` | `quoteZapOut(now, to ADA, lp).expectedOut − orderCost` |
| `entryCost` | `deposited + orderCost − valueAtEntry`: the deposit's internal swap and impact, and its order fees |
| `feesEarned` | `valueNow − floor(valueNow · g_entry / g_now)`, where `g` is the growth index: the part of today's value that fees added |
| `priceEffect` | `floor(valueNow · g_entry / g_now) − valueAtEntry`. Price moves, including impermanent loss. Measured against ADA, so it is positive when the token rose |
| `exitCost` | `valueNow − cashOutNow` |
| `profit` | `cashOutNow − deposited − orderCost` |
| `breakEvenDays` | `(entryCost + exitCost) / feesPerDay` |

The verdict separates three cases:
- making money from fees;
- in profit only because the token's price rose, while fees haven't yet covered the costs;
- not yet, with the days of fees still needed.

Fees of 10 lovelace or less count as rounding, not fees.

### Backtest

`backtest(rows, capital, since, window)`, with a strategy's settings, asks what Porcini's advice at `since` would have earned by now:
1. Rank pools using only rows at or before `since`.
2. Run `allocate` at those pool states.
3. Report each deposit (`lp = expectedLp`, `deposited = amountA`) against the pool's newest row.

It knows no vault: **every stored pool can be used**, whatever the vaults list, so Conservative isn't held to stablecoins, nor Aggressive to 8% in a risky token. The limit on round trips doesn't apply to a single entry, and the token stop only keeps pools out at the start. `report backtest --strategy all` prints the three one after the other.

Unallocated ADA counts as no gain and no loss. The stored pools don't contain the hypothetical deposit. Valuing `lp` against them is still exact for the value per LP; only the second-order effects of a deeper pool are ignored (slightly less fee per LP, slightly less exit impact).

## Invariants

1. **Exactness.** Every quote equals what Minswap's validators compute for the same pool state (`math.ts` = `math.ak`, by test vectors).
2. **The vault accepts it.** Nothing is decided that the vault's scripts would refuse in the state it was decided on, once the prices in `stalePrices` are published.
3. **Users are never stuck for lack of ADA,** as long as there's liquidity that the vault's limits let out. The exception is a vault that already has less than 9 ADA: it needs a deposit, or a gift and `collect --donations`.
4. **Conservative by default.** No action is proposed unless its expected gain over the horizon covers `safetyFactor` × its cost.
5. **Read-only.** Porcini never signs or submits anything.
6. **Reports add up.** `−entryCost + feesEarned + priceEffect − exitCost = profit`, exactly, in lovelace.

## HTTP

| Route | Returns |
|---|---|
| `GET /pools/:id/quote/swap?direction=a-to-b\|b-to-a&amountIn=` | swap quote |
| `GET /pools/:id/quote/deposit?amountA=&amountB=&slippageBps=` | deposit quote |
| `GET /pools/:id/quote/withdraw?lp=&slippageBps=` | withdraw quote |
| `GET /pools/:id/quote/zap-out?lp=&want=a\|b&slippageBps=` | zap-out quote |
| `GET /pools/:id/yield?window=24h` | yield |
| `GET /strategies` | the three, with their settings and pace |
| `GET /strategies/rank?strategy=&window=24h` | every pool, ranked, with reasons |
| `GET /strategies/allocate?ada=&strategy=&window=24h` | the actions for `ada` ADA of new capital |
| `GET /vaults` | the three ids, and whether each vault is on record |
| `GET /vaults/:id` | the vault as it is on chain now |
| `GET /vaults/:id/decision?window=24h&exitWindow=7d` | the decision, its `strategy`, and the vault's UTxO that it's for |
| `GET /vaults/:id/preview/deposit?amount=` | shares for that much lovelace |
| `GET /vaults/:id/preview/withdraw?shares=` | lovelace for those shares, and whether liquidity has to be sold |
| `GET /vault`, `/vault/decision`, `/vault/preview/…` | the same, of the Balanced vault |
| `GET /positions/report?poolId=&lp=&deposited=&since=` | position report |
| `GET /backtest?ada=&since=&strategy=&window=1h` | backtest |

Bigints are returned as strings. `:id` and `strategy` are `conservative`, `balanced` or `aggressive`, and `strategy` is `balanced` by default. `window` and `exitWindow` are those of the strategy's [pace](#pace) by default; the table has Balanced's normal ones. The routes of a vault answer 404 if there's no connection or no such vault. `just -f porcini/Justfile report vault --vault <id>` prints the same without the server, and the server logs each vault's decision after each poll, when it changes.

## Not yet

- Multi-hop or token/token pools. Only ADA/token pools are eligible.
- Calibrated risk. The impermanent-loss penalty is a heuristic, and the strategy settings are first guesses to tune on the devnet with the simulator running.
- Carrying the decisions out unattended with real money. [`just vault keeper`](vault.md#the-keeper) asks before each transaction. With `--yes` it doesn't, on the devnet and on preprod only: it has no limits of its own.
- A measure of which strategy earns more: [none has been compared on real trading](../yieldStrategies.md#what-we-dont-know-yet).
- DEXes other than Minswap V2. Neither Porcini nor the vault's contracts know another one.
- Suggesting pools that a vault doesn't list. Porcini says nothing about them; only the admin can add one.
- The token that `just vault send remove` leaves in the vault. Porcini counts it, but doesn't swap it.
- Spam. `settle` fills any valid order, whatever its fee, and each one costs the manager.
- Mainnet, and keeping the database small: snapshots are never deleted (about 10 MB a day on preprod).
