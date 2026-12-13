# Porcini: the decision engine

> Porcini decides where a fungi-fi vault's ADA should earn LP fees on Minswap
> DEX V2, and how a user's deposit or withdrawal turns into Minswap orders. It
> computes; it never signs or submits. Code: `porcini/src/` (`math.ts`,
> `quote.ts`, `yield.ts`, `strategy.ts`, `vault.ts`), served by `server.ts`.

## Scope

| Porcini does | Porcini doesn't |
|---|---|
| Exact Minswap quotes for swap, deposit, withdraw and zap-out | Build, sign or submit transactions |
| Measures each pool's fee yield from its stored snapshots | Hold keys or funds |
| Ranks pools, sizes allocations, decides when to move | Define the vault validator's datum or redeemer |
| Vault share and fee arithmetic for deposits and withdrawals | |

Its output is a list of **actions**: `swap`, `deposit`, `withdraw` or `zap-out`, each with a pool and an exact quote. The vault's transaction code turns them into orders ([`minswap-script-owner.md`](minswap-script-owner.md)). Quote fields have the same names as the off-chain plans (`SwapPlan`, `DepositPlan`, `WithdrawPlan`, `ZapOutPlan` in `off-chain/minswap/liquidity.ts`), so an action can be placed as it is.

Porcini reads chain data only through its own snapshots. It shares no code with `off-chain/` (AGENTS.md rule 5): `math.ts` is a port.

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

Porcini measures a pool over a window (default 24 h) from its stored snapshots:

| Figure | Definition |
|---|---|
| `from`, `to` | The oldest snapshot inside the window, and the newest snapshot |
| `growth` | `growthIndex(to) / growthIndex(from) − 1`. This is the LP fee yield over the window: net of the protocol's cut, before impermanent loss ([`minswap-lp-fees.md`](minswap-lp-fees.md)) |
| `feeApy` | `annualise(growth, elapsed)`, compounded |
| `priceChange` | `r − 1`, where `r` is the price of B in A at `to` over that at `from` |
| `impermanentLoss` | `2·√r / (1 + r) − 1` (≤ 0): an LP's value against simply holding the same tokens, for that price change |
| `ilApy` | `impermanentLoss · year / elapsed`, linear and capped at −1. A deliberately pessimistic yearly rate, since the price may well revert |
| `netApy` | `feeApy + ilApy` |
| `tvlA` | `2 · reserveA` at `to` (in A, at spot) |

A window needs at least two snapshots more than 0 ms apart. Otherwise the yield is `null`, with a reason.

## Strategy (`strategy.ts`)

The strategy is built to be safe enough for our own money. Every rule errs towards doing nothing.

### Settings (defaults)

| Setting | Default | Why |
|---|---|---|
| `minTvlLovelace` | 20,000 ADA | Shallow pools have high price impact and can be manipulated |
| `minHistoryMs` | 1 h | A yield measured over minutes is noise |
| `maxPoolShareBps` | 100 (1%) | Keeps price impact and exit cost low |
| `maxVaultShareBps` | 3,000 (30%) | No more than 30% of the vault in one pool |
| `cashReserveBps` | 500 (5%) | Kept as ADA, so small withdrawals need no orders |
| `horizonDays` | 30 | The period over which a move must pay for itself |
| `safetyFactor` | 2 | Expected gain must be at least twice the cost |
| `txFeeLovelace` | 0.4 ADA | Estimated network fee per order transaction |
| `slippageBps`, `maxBatcherFee`, `outputAda` | 100, 2 ADA, 2 ADA | As for quotes |

### Order cost

Each order costs `maxBatcherFee + txFeeLovelace`. The order's output ADA comes back with the result, so it is not a cost.

### Eligibility and ranking (`rankPools`)

A pool is **eligible** when all of these hold:
1. Asset A is ADA.
2. `tvlA ≥ 2 · minTvlLovelace`.
3. Its yield is known over at least `minHistoryMs`.
4. `netApy > 0`.

Eligible pools are ranked by `netApy`, highest first. Every pool is returned, and an ineligible pool carries its reasons.

### Allocation (`allocate`)

Input: the vault's deployable ADA (`capital`), and the ranked pools with their current states.

1. **Reserve:** `deployable = capital − capital · cashReserveBps / 10000`.
2. **Sizing:** walk the eligible pools in rank order. Each pool's size is `min(remaining, capital · maxVaultShareBps / 10000, 2·reserveA · maxPoolShareBps / 10000)`.
3. **Shape:** deposit one-sided, `amountA = size` and `amountB = 0`. Minswap's deposit already swaps the optimal amount internally, in one order. Swapping first and then depositing balanced would cost a second batcher fee for at best the same LP.
4. **Worth it?** Compute the cost of getting in and out:
   - `entryCost = orderCost + (size − positionValue(expectedLp))`
   - `exitCost = orderCost + (positionValue(expectedLp) − zapOutToA(expectedLp))`

   The deposit goes ahead only if `size · netApy · horizonDays / 365 ≥ safetyFactor · (entryCost + exitCost)`.
5. Anything not placed stays as ADA (`unallocated`), with the reason.

### Rebalance (`rebalance`)

Input: the vault's positions (`poolId`, `lp`), and the ranked pools.

- **Exit:** a position in a pool that is no longer eligible for reasons 1–2 (structure, depth) is zapped out to ADA unconditionally. A pool whose `netApy ≤ 0` is exited only if its expected loss over the horizon exceeds `safetyFactor · exitCost`.
- **Move:** a position moves to the best eligible pool it isn't in only if `(netApy_best − netApy_current) · value · horizonDays / 365 ≥ safetyFactor · (exitCost + entryCost_best)`. The target is capped as in the allocation; any excess stays as ADA.
- A move is two actions: the zap-out, then a deposit marked `after` the zap-out's index. The deposit amount is the zap-out's `minimumReceive` less one order's overhead, so it is still affordable on the worst fill. The executor should re-quote it once the zap-out fills.

**What entry and exit cost in practice.** A one-sided deposit swaps about half of itself inside the pool, and a zap-out swaps about half back. Each swap pays the trading fee and moves the price. For a 30,000 ADA position in a 5.28M-ADA pool at 0.3%, that is ≈ 0.58% of the position for the round trip. This is why positions are capped at 1% of a pool and moves need a clear gain.

## Vault accounting (`vault.ts`)

The vault is a pooled fund. A user holds **shares**, and one share's value is `nav / totalShares`. The validator that stores the state is Rhys's ([`minswap-script-owner.md`](minswap-script-owner.md), "The vault"). This section fixes only the arithmetic.

| State | Meaning |
|---|---|
| `totalShares` | All shares outstanding |
| `highWaterMark` | The highest share price, in lovelace per share × 10¹⁸, on which a performance fee has already been charged |

`nav = cash + Σ positionValue(pool, lp).valueA`.

### Fees (defaults are placeholders until agreed)

| Fee | Default | Charged |
|---|---|---|
| `performanceFeeBps` | 1,000 (10%) | On the rise in share price above the high-water mark, as new shares minted to the protocol |
| `depositFeeBps` | 0 | From the deposit, before shares are minted |
| `withdrawFeeBps` | 0 | From the payout |

**Accrual** (`accrue`), run before every deposit and withdrawal:
1. If `price = nav · 10¹⁸ / totalShares` is above `highWaterMark`, then `fee = (price − highWaterMark) · totalShares · performanceFeeBps / (10000 · 10¹⁸)` lovelace.
2. The protocol receives `feeShares = fee · totalShares / (nav − fee)` new shares.
3. The high-water mark becomes the share price after those shares are minted.

A share price at or below the high-water mark charges nothing. So a vault that lost money pays no fee until it has recovered.

### Deposit (`previewDeposit`)

1. Accrue.
2. `fee = amount · depositFeeBps / 10000`.
3. `shares = net` if the vault is empty, otherwise `floor(net · totalShares / nav)`, where `net = amount − fee`.

The first deposit must be at least 10 ADA and sets the high-water mark to 10¹⁸ (1 lovelace per share). That minimum makes a share-price inflation attack (a tiny first deposit, then a donation) uneconomic.

The deposit lands as cash. The next allocation invests it.

### Withdraw (`previewWithdraw`)

A withdrawal of `s` shares takes a **pro-rata slice of everything** the vault holds, and the withdrawer bears the cost of turning it into ADA:
1. Accrue.
2. `cashPart = floor(cash · s / totalShares)`.
3. For each position: `lp_i = floor(lp · s / totalShares)`, quoted as a zap-out to ADA.
4. `gross = cashPart + Σ expectedOut_i − (orders · orderCost)`. `minimumGross` uses `minimumReceive` in place of `expectedOut`.
5. `payout = gross − gross · withdrawFeeBps / 10000`.

The actions are the zap-outs. Because the slice is pro-rata and the withdrawer pays the conversion, the holders who stay keep exactly their share of the vault.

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

`backtest(rows, capital, since, window)` asks what Porcini's advice at `since` would have earned by now:
1. Rank pools using only rows at or before `since`.
2. Run `allocate` at those pool states.
3. Report each deposit (`lp = expectedLp`, `deposited = amountA`) against the pool's newest row.

Unallocated ADA counts as no gain and no loss. The stored pools don't contain the hypothetical deposit. Valuing `lp` against them is still exact for the value per LP; only the second-order effects of a deeper pool are ignored (slightly less fee per LP, slightly less exit impact).

## Invariants

1. **Exactness.** Every quote equals what Minswap's validators compute for the same pool state (`math.ts` = `math.ak`, by test vectors).
2. **No dilution.** A deposit never lowers the share price. A withdrawal leaves the remaining holders' cash and LP per share no lower than before (rounding stays in the vault).
3. **Fees only on profit.** The performance fee is charged only on share-price gains above the high-water mark. Deposit and withdrawal fees are the only charges on principal, and default to zero.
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
| `GET /strategies/rank?window=24h` | every pool, ranked, with reasons |
| `GET /strategies/allocate?ada=&window=24h` | the actions for `ada` ADA of new capital |
| `GET /vault/preview/deposit?amount=&totalShares=&nav=&highWaterMark=` | shares minted and fees |
| `GET /positions/report?poolId=&lp=&deposited=&since=` | position report |
| `GET /backtest?ada=&since=&window=1h` | backtest |

Bigints are returned as strings. Rebalance and withdrawal previews need the vault's positions, which will come from the vault's on-chain state once the validator exists. Until then they are library functions only.

## Not yet

- Multi-hop or token/token pools. Only ADA/token pools are eligible.
- Calibrated risk. The impermanent-loss penalty is a heuristic, and the strategy settings are first guesses to tune on the devnet with the simulator running.
- Reading the vault's state from chain. It waits on the vault validator.
