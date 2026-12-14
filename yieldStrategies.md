# Yield strategies

Three vaults, each with its own strategy: one as safe and stable as possible, one in the middle, and one aggressive. This page records the three, and every other option that we found, so that any of them can be swapped in.

| Strategy | Status |
|---|---|
| **Conservative** | Built, and only run in tests |
| **Balanced** | Runs on preprod, with the settings it always had |
| **Aggressive** | Built, and only run in tests |

Each is a vault of its own: `just -f off-chain/Justfile vault setup --vault conservative` sets one up ([how they live side by side](spec/vault.md#more-than-one-vault)). Porcini's rules are in [`spec/porcini.md`](spec/porcini.md#strategy-strategyts), and its settings in `porcini/src/strategies.ts`.

> **All the numbers are first guesses, today's included.** No strategy has been compared with another on real trading yet ([What we don't know](#what-we-dont-know-yet)).

## The three strategies

### Conservative

**For** someone who would rather earn less than see the value swing.

- Only pools of ADA and a stablecoin, with at least 250,000 ADA a side.
- Keeps 25% of the vault as ADA, and takes at most 0.5% of any pool.
- Judges a pool on a week, not a day, and expects to stay for about three months.
- Counts impermanent loss one and a half times, so fees have to beat it clearly.
- Leaves a pool when its token is 20% under its recent high.

**How it can lose ADA:** when ADA rises against the dollar, a stablecoin is worth less ADA, and so is the position. A stablecoin can also lose its peg.

### Balanced

**For** someone who wants the best fees that clearly pay for their costs, in any pool that is deep enough.

- Any listed pool with at least 20,000 ADA a side, ranked by net yield over the last day.
- At most 30% of the vault in one pool, and 1% of any pool.
- Invests up to 90% of the vault.
- Every move must earn twice its cost within 30 days.

**How it can lose ADA:** it doesn't look at what the token is. If one slides slowly while its fees look good, nothing stops the loss until the yield over a week turns clearly negative.

### Aggressive

**For** someone who accepts larger swings for a chance at higher fees, but not the loss of half the vault to one token.

| Part of the vault | Goes into | Limit |
|---|---|---|
| About 50%, the **core** | Established tokens | 25% for each |
| Up to 40%, the **small stakes** | Up to five less trusted tokens with high yields | 8% for each |
| At least 10% | ADA | |

- Takes up to 2% of a pool. Every pool has at least 50,000 ADA a side.
- Reacts to the last 6 hours, and leaves on the last 2 days.
- Counts only half of impermanent loss: it bets that prices come back.
- Moves for a thinner margin, 1.25 times the cost, but at most 6 round trips a year in each pool.
- Leaves a pool when its token is 40% under its recent high.
- Takes a less trusted token only after [the checks](#before-a-less-trusted-token-is-listed).

**How it can lose ADA:** less trusted tokens aren't safer, they're the likeliest to crash or go to zero. Small stakes limit what one of them can cost, and not what happens if all of them fail together: that would take about 31% of the vault. Each trade may also lose up to 2% instead of 1%.

This replaces a first design with up to half of the vault in one volatile token. [How the two compare](#how-aggressive-got-safer).

## Where today's strategy fits

**In the middle.** It's careful about trading, and neutral about the market:

| Careful about | Not careful about |
|---|---|
| Costs: a trade must earn twice its round trip in 30 days | Which token it is: a stablecoin and a memecoin are judged alike |
| Size: at most 1% of a pool, and 30% of the vault | Depth: 20,000 ADA a side is enough |
| Fees must beat impermanent loss | Time: it ranks on the last 24 hours, after 1 hour of history |
| | Falls: up to 90% is invested, with no stop when a token slides |

## The settings

### What Porcini decides with

| Setting | Conservative | Balanced | Aggressive |
|---|--:|--:|--:|
| Least depth of a pool, ADA a side | 250,000 | 20,000 | 50,000 |
| Most of the vault in one pool | 35% | 30% | 25% core, 8% small stake |
| Most of a pool | 0.5% | 1% | 2% |
| Kept as ADA | 25% | 5% (in effect 10%) | 10% |
| A trade must pay for itself within | 90 days | 30 days | 30 days |
| …this many times over | 3 | 2 | 1.25 |
| A pool is entered on its yield over | 7 days | 24 hours | 6 hours |
| …once this much is known | 2 days | 1 hour | 1 hour |
| A position is left on its yield over | 14 days | 7 days | 2 days |
| Weight of impermanent loss (**new**) | 1.5 | 1 | 0.5 |
| Leave when the token is this far under its high (**new**) | 20% | off | 40% |
| Most round trips in a pool, a year (**new**) | no limit | no limit | 6 |
| On the devnet's fast pace: enter on / known / leave on | 10 / 6 / 20 min | 5 / 3 / 10 min | 4 / 3 / 8 min |

- **Kept as ADA:** the larger of this and the vault's `min_buffer` counts.
- **The token stop** measures the high over the exit window. Two polls in a row have to agree, so that one odd snapshot doesn't sell. It sells whatever that costs, within the vault's `max_slippage`, and the pool can't be entered again while its token is still that far under the high.
- **The limit on round trips** holds back new positions only. Adding to one that is there, or selling a part, doesn't count. The count is in Porcini's database, so a new database starts from 0. The token stop and users' withdrawals can always sell.
- **Why Aggressive doesn't use smaller pools:** 2% of a pool with 10,000 ADA a side is 400 ADA. The fees of the two orders alone, in and out, are 1.2% of that. Small pools are also easier to manipulate.

### What the contract enforces

These are the vault's [params](spec/vault.md#params). Porcini's limits are inside them, or the same.

| Param | Conservative | Balanced | Aggressive |
|---|--:|--:|--:|
| `max_weight` of a pool | 40% | 50% | 30% core, 8% small stake |
| `min_buffer` | 25% | 10% | 10% |
| `max_slippage` | 1% | 1% | 2% |
| `perf_fee` | 10% | 10% | 10% |
| Pools | Stablecoins | As today | Established tokens, and up to five less trusted ones |
| Pools on the devnet, and what they copy | TKN2 (USDM), TKN3 (USDA) | TKN0 (NIGHT), TKN1 (MIN) | Core: TKN0 (NIGHT), TKN1 (MIN). Small stakes: TKN4 (SNEK), TKN5 (STRIKE), TKN6 (FLDT), TKN7 (ASCEND), TKN9 (HOSKY) |

The devnet's small stakes are stand-ins, chosen for their size and fees. They say nothing about how trustworthy those tokens are.

**The list of pools is the strongest control.** The contract refuses any pool that isn't on it, whatever Porcini decides.

**The contract enforces the 8%.** Each pool in the params has its own `max_weight`. Two things to know:
- It's checked when liquidity is added. A token that rises can take its position over 8% afterwards.
- Only pools that the admin names with `--stakes`, in `just vault setup` and `add-pools`, get the 8%. [Every other pool](spec/vault.md#small-stakes) of this vault gets 30%.

With 8% for each, five small stakes are at most 40% of the vault. So the number of them that the admin lists is the limit on all of them together. `just vault` refuses a sixth.

### Before a less trusted token is listed

| Check | By | Why |
|---|---|---|
| Nobody can mint more of it | The admin, by hand | Whoever can mint can empty the pool of its ADA |
| No few wallets hold most of the token, or of the pool's liquidity | The admin, by hand | One of them leaving would move the price, or empty the pool |
| At least 30 days of steady trading, and not one spike | The admin, by hand, in Porcini's history | A yield from one busy day doesn't last |
| At least 50,000 ADA a side | Porcini | Smaller pools are easy to manipulate, and dear to leave |

The 8%, the 30 days and the 50,000 ADA are first guesses, like the rest.

**Also worth a place in the core:** ADA/USDCx, a stablecoin pool that charges 1.25 to 1.85%. Balanced doesn't use it: getting in loses about 0.98%, and Porcini keeps 0.2% to spare under the `max_slippage` of 1%. Aggressive's 2% leaves room. A round trip costs about 2.2%, so it only suits a long stay.

With only two pools, Conservative invests at most 70% (2 × 35%). A third stablecoin pool takes it to its limit of 75%.

## What shaped the numbers

### The yield a pool has to show

Getting in and out of a pool costs fees and moves its price. A strategy only enters when the yield covers that:

```
least net APY = cost of the round trip × times over × 365 / days
```

For a position of 0.1% of the pool:

| Pool | Round trip | Conservative | Balanced | Aggressive |
|---|--:|--:|--:|--:|
| ADA/NIGHT | 0.44% | 5.4% | 10.8% | 6.8% |
| ADA/USDA | 0.51% | 6.2% | 12.4% | 7.7% |
| ADA/MIN | 0.82% | 10.0% | 20.0% | 12.5% |
| ADA/USDM | 0.95% | 11.5% | 23.1% | 14.4% |
| ADA/FLDT | 1.07% | 13.1% | 26.1% | 16.3% |
| ADA/SNEK | 1.22% | 14.9% | 29.7% | 18.6% |
| ADA/STRIKE | 1.27% | 15.5% | 30.9% | 19.3% |
| ADA/ASCEND | 1.29% | 15.7% | 31.4% | 19.6% |

These are the bars, not returns that we expect. They come from `roundTrip` in `porcini/src/strategy.ts`, on the 8 largest ADA pools of mainnet on 2026-12-12 (`off-chain/minswap/devnet-pools.json`). Each strategy compares the bar with its own net APY, which weighs impermanent loss differently.

- **Size raises the bar.** At 1% of these pools, Balanced needs 31 to 48%. At its own limit of 2%, Aggressive needs 34 to 45%, so a large Aggressive vault is about as picky as a large Balanced one.
- **A short horizon raises it too.** Counting on 14 days instead of 30 doubles it. So Aggressive has a thinner margin, and not a shorter horizon.
- **Conservative has the lowest bar because it stays longer,** not because it takes more risk. Its safety comes from its pools, its ADA and its stop.

### Safe is measured in ADA

Users put in ADA and get ADA back, and about half of any position is the other token. So the vault loses ADA when the token falls **against ADA**:

| The token falls by | A position loses, before fees and selling costs |
|--:|--:|
| 20% | 10.6% |
| 40% | 22.5% |

A stablecoin does this whenever ADA rallies. Conservative can be steadier than the others, but with today's contract it can't be riskless. Its stop may also sell during an ADA rally and have to buy back later, which costs a round trip each time.

## How Aggressive got safer

The first design could lose far too much to one token. This is the maths of both, so that the difference can be checked.

> **A model, not a forecast.** The yields, the prices and the number of round trips are assumptions. Only the costs of a round trip come from our code.

### The two designs

| | First design | Small stakes |
|---|--:|--:|
| Established tokens | none | 50% |
| Volatile or less trusted tokens | 95% | 40% |
| ADA | 5% | 10% |
| Most in one risky token | 50% | 8% |
| Round trips a year, for a risky position | 12 | 6 |

### The formula

What a position gains in a year, as a part of its size:

```
gain = √(price now / price at the start) × (1 + fees) − 1 − round trips × cost of one
```

- **The root** is what a liquidity position does: when its token falls by half against ADA, it loses 29%, and not 50%.
- **The cost of a round trip** is the average from [the table above](#the-yield-a-pool-has-to-show), for a position of 0.1% of the pool: **0.63%** for established tokens (NIGHT and MIN), and **1.21%** for risky ones (SNEK, STRIKE, FLDT and ASCEND).
- **The vault's result** is the sum of each part times its gain, less our 10% fee if it's a gain. The ADA earns nothing.
- **Balanced** is 90% in established tokens, with 4 round trips a year. So is the core.

### One scenario, step by step

Established tokens earn 20% in fees and fall 30%. Risky ones crash, and are sold when they're 40% down. By then they've earned half of a year's 35% in fees, and made half of the year's round trips.

| | First design | Small stakes |
|---|---|---|
| A core position | – | √0.7 × 1.20 − 1 − 4 × 0.63% = −2.1% |
| A risky position | √0.6 × 1.175 − 1 − 6 × 1.21% = −16.2% | √0.6 × 1.175 − 1 − 3 × 1.21% = −12.6% |
| The vault | 95% × −16.2% = **−15.4%** | 50% × −2.1% + 40% × −12.6% = **−6.1%** |

### All the scenarios

The third column is the first design with only the limit on round trips added, to show what each change does.

| Scenario | Balanced | First design | First design, 6 round trips | Small stakes |
|---|--:|--:|--:|--:|
| All earn 20% in fees, prices flat | +14.2% | +4.7% | +10.9% | **+12.5%** |
| Fees of 20% and 35%, prices flat | +14.2% | +17.5% | +23.7% | **+17.9%** |
| The same fees, tokens rise 50% | +36.0% | +43.5% | +49.7% | **+40.9%** |
| The same fees, tokens fall 30% | −1.9% | −1.5% | +4.9% | **+1.1%** |
| The crash above | −1.9% | −15.4% | −12.0% | **−6.1%** |
| One token goes to zero at once, the rest is flat | −19.5% | −37.8% | −34.3% | **+8.7%** |
| All the risky tokens go to zero at once | – | −95.0% | −95.0% | **−31.3%** |

"20% and 35%" is for established and for risky tokens. When one token goes to zero, it's a whole position that is lost: 30% of Balanced, 47.5% of the first design (which then has two), and 8% with small stakes. An established token is much less likely to do that than a risky one.

### What improved, and what it costs

- **The crash costs 6.1% instead of 15.4%.** One token that falls 40% while at its limit costs 1.8% of the vault, instead of 11.3%.
- **It needs less luck to beat Balanced.** With flat prices and 20% for established tokens, risky pools have to earn 24.7% in fees, instead of 31.1%.
- **The limit on round trips does most of it in ordinary years.** The small stakes do it in bad ones.
- **The price is some of the upside.** With the same limit on round trips, the first design earns more when nothing goes wrong: 23.7% against 17.9%.
- **Size protects better than the stop.** A scam can empty a pool between two polls, and `max_slippage` may only let the position out in parts. The model assumes that the stop sells at −40%, so a real crash can be worse.

### What the model leaves out

- Positions of more than 0.1% of a pool, which cost more to get in and out of.
- That less trusted tokens crash more often than others, and often together.
- That Porcini would move ADA between pools during the year, or not invest all of it.

## All the options

Conservative and Aggressive are made of the options marked **In**. **Dropped** ones were in the first design of Aggressive. To change one, name the options to add or drop, such as "add S12, drop A6".

**Effort:** **S** is only settings, params or the list of pools. **C** is new code in Porcini. **K** is a change of the contracts, which then need a new audit.

### Safer

| # | Option | Effort | What it gives, and what it costs | |
|---|---|:-:|---|---|
| S1 | Only stablecoin pools | S | No token of a small project can go to zero. Still moves with ADA's price, and few pools qualify | **In** |
| S2 | Only deep pools | S | Hard to manipulate, cheap to leave. Fees are shared with more people | **In** |
| S3 | A large ADA buffer | S | Smaller swings, and withdrawals rarely force a sale. That part earns nothing | **In** |
| S4 | Judge on weeks, not on a day | S | Ignores noise. Slow to see a real change | **In** |
| S5 | Token stop | C | Limits a slide. Sells low, and may have to buy back higher | **In** |
| S6 | Count impermanent loss more than once | C | Avoids pools where fees barely make up for it. Skips some good ones | **In** |
| S7 | A tiny share of each pool | S | Cheap to leave. Limits how large the vault can be | **In** |
| S8 | Cover costs 3 times over 90 days | S | Few moves, each with a wide margin. Relies on yields that last | **In** |
| S9 | Cap the cost of a round trip, at 1% for example | C | Only pools that are cheap to leave. Rules out those with high fees | |
| S10 | Equal parts, instead of the best pool first | C | Spreads the risk. Earns less when one pool is clearly better | |
| S11 | A budget for trades: a number, or ADA of costs, each month | C | Limits the damage of a bad decision. May block a good move. The keeper [needs such a limit](spec/vault.md#without-anyone-there) before mainnet anyway | **In**, for Aggressive |
| S12 | De-peg check: leave when two listed stablecoins drift 2% apart | C | Notices a failing stablecoin early. Needs two of them, and can't tell which one failed | Next |
| S13 | A ceiling on volatility, from all the snapshots | C | Sees swings that end where they began, which today's measure misses. One more number to tune | |
| S14 | A brake for the whole vault: invest half as much after a fall of the NAV | C | Limits the worst case. Can miss the recovery | |
| S15 | Delegate the idle ADA, for staking rewards | K | Yield without price risk: the best fit for this vault in the long run. The vault's address has no staking part today | |
| S16 | Lend the idle ADA on a lending protocol | K | A steadier yield. Adds that protocol's risk, and ADA may be locked when users want it | |
| S17 | Pools of ADA and a token pegged to ADA | S | Nearly no impermanent loss. Only if a deep one exists on Minswap, which we haven't checked | |
| S18 | [Checks](#before-a-less-trusted-token-is-listed) before a token is listed | S | Keeps out the obvious scams. Work for the admin, and no guarantee | **In**, for Aggressive |

### In the middle

| # | Option | Effort | What it gives, and what it costs | |
|---|---|:-:|---|---|
| M1 | Today's strategy | – | Known, and tested | **In** |
| M2 | Make a deposit smaller until it pays, instead of skipping the pool | C | More of the vault works: for ADA/NIGHT, the bar is 31% at 1% of the pool, and 11% at 0.1%. More, smaller positions | Next |
| M3 | Rank by yield for each unit of volatility | C | Prefers steady pools to lucky ones. Needs S13's measure | |
| M4 | Core and satellite: 70% by Conservative's rules, 30% by Aggressive's | C | One vault with both. Harder to explain, and to judge | |
| M5 | A mixed list: stablecoins, NIGHT and MIN | S | Spreads over kinds of token. Nothing keeps the mix in balance | |

### More aggressive

| # | Option | Effort | What it gives, and what it costs | |
|---|---|:-:|---|---|
| A1 | Up to half of the vault in one pool | S | More in the best pool. One bad token can take half of the vault | Dropped |
| A2 | Enter on hours, leave on 2 days | S | Catches busy pools early. Chases some that are over already | **In** |
| A3 | A thinner margin over the costs | S | Invests more often. More moves turn out not to pay | **In** |
| A4 | A larger share of each pool, with 2% slippage | S | Room for a larger vault. Each trade can cost twice as much | **In** |
| A5 | Volatile pools with fees of 0.8 to 1% | S | More income for each trade. Larger falls | **In**, as small stakes |
| A6 | Count only half of impermanent loss | C | Stays in when prices swing. Wrong when they don't come back | **In** |
| A7 | Almost no ADA buffer | S | Nearly all of it works. Withdrawals force sales, which those who stay pay for | Dropped |
| A8 | Small pools, with 5,000 to 20,000 ADA a side | S | Less competition for the fees. Only pays for a small vault, and they're easy to manipulate | |
| A9 | New pools, within minutes of their launch | C | The busiest hours of a token. The highest risk of a scam, and each has to be added by the admin first | |
| A10 | Chase spikes: the last 6 hours against the last 7 days | C | Finds sudden volume. It's often gone when the order is filled | |
| A11 | No token stop, or buy more after a fall | C | Gains if the token recovers. No limit if it doesn't | |
| A12 | Pools with fees of 2 to 3% | S | Much more for each trade. They see fewer trades, and a round trip costs about as much as the fee | |
| A13 | Stake the LP tokens, for farm rewards | K | A second income. Paid in tokens that have to be sold | |
| A14 | Pools of two tokens, such as NIGHT/SNEK | K | More pools to choose from. No ADA in the position at all | |
| A15 | Other DEXes, or concentrated liquidity | K | More fees for the same ADA. A new adapter for each, and concentrated positions need constant care | |
| A16 | Borrow ADA to provide more liquidity | K | Multiplies the income, and the losses. Can be liquidated | |
| A17 | A core of established tokens, and small stakes in risky ones | S | No single token can do great harm. Less upside, and more pools to check and to watch | **In** |

- **Fees that the slippage allows:** with Porcini's 0.2% to spare, a `max_slippage` of 1% fits pools with fees up to about 1.5%, and 2% fits about 3.4%. So Aggressive could use A12 by listing the pools.
- **S14, M3 and A10** only change when or how much Porcini invests, so they can go into any of the three.

## What we don't know yet

- **Which strategy earns most.** None has been compared on real trading.
- **Preprod can't tell us.** On 2026-12-14, Porcini had 15 hours of history there, with 33 pools, and not one of them had a trade. Vaults on preprod will keep their ADA unless someone trades.
- **The devnet can, in part.** Its trading simulator makes volume, and it can make a price run away. Its prices are invented, so it shows that the rules work, and not what they earn.
- **Mainnet's history would.** Porcini only has what it collected itself. Recording mainnet's pools for some weeks, without a vault, would let its [backtest](spec/porcini.md#backtest) compare the three. Porcini doesn't read mainnet yet.
- **How often the 20% stop would trip** in ADA/stablecoin pools. It's the number to check first.
