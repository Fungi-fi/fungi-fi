# DeFi expansion research: yields on Cardano

Rates captured on **14 December 2026**. They are yearly figures, change daily, and this file doesn't update itself. The same data is in a [sortable table](https://claude.ai/artifact/GoDxH9F8btSkG9fvLykRzt) (private to its owner). This is information, not financial advice.

## In short

- The usable rates run from about **5% to 35%**. Most of the triple-digit ones can't be used in practice.
- **Corrected the same day:** Surf and Liqwid's USDM market were recommended here at first, and no longer are ([why](#surf-and-liqwid-corrected)).
- **Stablecoins:** no pick that is both large and well supported. Dano DJED/USDCx (15.7%) is small, and relies on DJED's peg.
- **Best rate overall, if you're happy holding ADA:** Minswap ADA/USDM (35.3%, or about 30% after Minswap's usual cut of the fees).
- **ADA alone:** Liqwid pays 4.6%, with the warnings below. Staking ADA pays about 2.1%, without lending it to anyone.
- **ADA's price matters more than the yield.** It fell 24% in the 30 days before this was written.

## What was covered

The three largest Cardano DEXes by deposits on DefiLlama, and three of the largest lending and synthetic-asset platforms:

| Platform | What it is | Deposits (DefiLlama) | Positions listed here |
|---|---|--:|--:|
| Minswap | DEX | $9.7M | 37 |
| SundaeSwap (V3 and V4) | DEX | $6.1M | 29 |
| Dano Finance | DEX, also lends | $4.2M | 19 |
| Indigo | Synthetic assets (iUSD, iBTC…) | $2.4M | 6 |
| Liqwid | Lending | $2.3M | 21 |
| Surf | Lending | $2.3M | 20 |

Not covered: Djed ($2.6M, a stablecoin issuer), FluidTokens ($2.0M), Strike Finance ($1.4M), Splash ($1.2M), WingRiders ($0.6M) and smaller platforms.

## Recommendations

Picked for size, for money you can get back out, and for a rate with some history or a clear source.

| What you hold | Platform and pool | Rate now | 30-day | Size | Watch out for |
|---|---|--:|--:|--:|---|
| ADA + stablecoin | Minswap ADA/USDM | 35.3% | 37.0% | $610,445 | About 30% after Minswap's usual cut of the fees |
| ADA + stablecoin | Minswap ADA/USDA | 21.1% | 31.4% | $555,807 | About 70% is token rewards, which can end |
| ADA + stablecoin | SundaeSwap ADA/USDCx | 11.0% | 19.4% | $554,646 | The rate has been falling |
| ADA + NIGHT | Minswap ADA/NIGHT | 15.9% | 41.1% | $1,307,359 | The rate has more than halved; both tokens are volatile |
| Stablecoins | Dano DJED/USDCx | 15.7% | 23.5% | $78,548 | Small pool; relies on DJED's peg |
| ADA only | Liqwid ADA lending | 4.6% | 3.1% | $3,608,013 | Only with care: withdrawable ADA fell about 70% in ten days, to $728,000 |

## What to be wary of

### ADA's price

ADA fell 24% and NIGHT 21% in 30 days. Over that time an ADA/stablecoin position would have:

- lost about **13% in dollars**, before fees;
- ended about **1% worse than holding** the two tokens (impermanent loss).

A year at 35% earns roughly 3% in a month, so a fall like that outweighs it.

### Surf and Liqwid, corrected

The first version of this document recommended Surf and Liqwid's USDM market. Checks made afterwards changed that:

- **Surf's admin key was compromised in August 2026.** DefiLlama records no loss, and Surf said that it wasn't a contract bug. But the team moved users' assets to its own multisig, so whoever holds the admin key can move deposits ([DefiLlama](https://defillama.com/protocol/surf-lending)).
- **Liqwid is being drained of free liquidity.** Withdrawable ADA fell from 20.4M on 4 December to 5.9M on 14 December.
- **Liqwid's USDM rate may depend on one borrower: its own DAO.** It reported borrowing $537,000 of USDM in August ([its update](https://liqwidfinance.substack.com/p/update-on-liqwid-pol-loan-repayments)). Everything lent out in that market now is $537,475. That the loan is still open is an inference, not checked on chain.

What this means for our roadmap is in [`defiExpansionStrategy.md`](defiExpansionStrategy.md).

### Liqwid's triple-digit rates

When nearly everything is lent out, the rate jumps and withdrawals wait until borrowers repay.

| Market | Rate now | Supplied | Withdrawable when checked | 7-day | 30-day | 90-day | 365-day |
|---|--:|--:|--:|--:|--:|--:|--:|
| USDC | 129.0% | $280,514 | $38 | 128.9% | 107.6% | 52.2% | 19.5% |
| DJED | 95.2% | $2,571,471 | $0 | 95.5% | 41.7% | 30.2% | 18.0% |
| USDA | 93.3% | $347,549 | $7,922 | 115.9% | 50.3% | 30.2% | 15.5% |
| USDT | 35.6% | $404,131 | $99 | 35.5% | 33.2% | 26.4% | 16.7% |
| iUSD | 17.3% | $91,620 | $17,963 | 18.2% | 20.4% | 20.3% | 10.0% |
| USDM | 12.4% | $795,238 | $257,763 | 10.3% | 31.8% | 21.8% | 11.8% |
| USDCx | 9.7% | $629,254 | $22,332 | 30.8% | 24.2% | 15.6% | 7.4% |
| ADA | 4.6% | $3,608,013 | $728,474 | 4.2% | 3.2% | 3.1% | 2.5% |

Averages here are worked out from DefiLlama's daily history. They can differ slightly from the 30-day column elsewhere, which is DefiLlama's own average. USDCx's history covers 291 days.

### Indigo's 303% on iUSD

Indigo adds 303% for liquidation gains to the iUSD stability pool, estimated from past liquidations. Without that it pays **15.6%**. In a liquidation, depositors' iUSD is swapped for the borrower's collateral, so you can end up holding that collateral. Indigo also publishes 95.1% for an iUSD "ROB" position with no size or method, so it isn't recommended here.

Indigo's INDY reward rates all read 0%. Its stability pools now pay in the synthetic asset itself.

### Dano's tiny, narrow pools

Dano's pools earn fees only while the price is inside a set range. The pools showing over 100% hold under $20,000 each. Another 23 pools of $1,000 or more sat at the edge of their range, where the position is all one token, so they're left out of the rates. Their past figures look attractive and shouldn't be trusted:

| Pool | Range | Size | 7-day rate | 30-day rate |
|---|---|--:|--:|--:|
| ADA/USDCx | 0.2–0.35 | $227,565 | 0.0% | 0.3% |
| ADA/USDCx | 0.22–0.33 | $140,703 | 0.0% | 0.0% |
| ADA/USDM | 0.2–0.32 | $133,062 | 0.0% | 1.0% |
| ADA/USDCx | 0.1828–0.5 | $95,575 | 0.0% | 7.4% |
| BTC/USDCx | 6e+04–9e+04 | $44,433 | 2.6% | 23.8% |
| ADA/USDCx | 0.15–0.18 | $40,197 | 31.5% | 116.1% |
| NIGHT/USDCx | 0.04–0.06 | $31,933 | 152.1% | 223.8% |
| NIGHT/ADA | 0.33–0.38 | $28,484 | 337.6% | 376.9% |
| NIGHT/ADA | 0.1538–0.2222 | $15,742 | 0.0% | 37.2% |
| STRIKE/USDCx | 0.9515–1 | $15,367 | 0.0% | 0.0% |
| STRIKE/USDM | 0.98–1.05 | $7,874 | 0.0% | 0.0% |
| STRIKE/ADA | 5.6–6 | $7,419 | 0.0% | 0.0% |
| ADA/BTC | 2.8e-06–4.86e-06 | $7,255 | 2.2% | 2.2% |
| ADA/USDM | 0.22–0.28 | $7,020 | 0.0% | 0.0% |
| STRIKE/ADA | 6–6.3 | $6,676 | 0.0% | 0.0% |
| ADA/USDCx | 0.13–0.16 | $6,571 | 53.2% | 281.1% |
| STRIKE/USDM | 1.07–1.5 | $4,336 | 0.0% | 0.0% |
| NIGHT/ADA | 0.323–0.393 | $3,441 | 63.9% | 63.9% |
| ADA/BTC | 3.25e-06–4.5e-06 | $2,267 | 0.0% | 0.0% |
| STRIKE/USDCx | 1.05–1.2 | $1,825 | 0.0% | 0.0% |
| STRIKE/ADA | 1.407–2.613 | $1,523 | 0.0% | 33.2% |
| ADA/USDCx | 0.23–0.27 | $1,250 | 0.0% | 0.0% |
| NIGHT/ADA | 0.1384–0.2569 | $1,217 | 0.0% | 29.4% |

### SundaeSwap's 18% stablecoin pool

SundaeSwap shows 18.2% for USDCx/USDM/USDA. Its own daily fee records give 8.1% over 30 days and **2.1% over the last 7**. All $494,838 in the pool was USDM when checked.

### Rewards that can stop

| Pool | Rate now | From rewards |
|---|--:|--:|
| Minswap ADA/ASCEND | 60.2% | 46.3% |
| Minswap ADA/COCK | 47.2% | 41.6% |
| Minswap MIN/USDM | 32.3% | 29.8% |
| Minswap ADA/FLDT | 32.0% | 29.6% |
| Minswap NIGHT/SNEK | 37.2% | 23.3% |
| Minswap ADA/USDA | 21.1% | 14.8% |
| SundaeSwap ADA/INDY (V3) | 21.5% | 20.5% |

SundaeSwap runs two reward programs: SUNDAE farming on six V3 pools (0.7% to 6.5%) and an INDY farm on ADA/INDY (20.5%, on a pool of about $9,000). Both pay only on LP tokens locked in the farm.

## Every rate

Sorted by rate within each platform. A dash means none, or not published.

### Minswap

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| ADA/ASCEND | LP pair | $278,917 | 60.2% | 46.3% | 69.3% |  |
| ADA/COCK | LP pair | $37,461 | 47.2% | 41.6% | 57.9% |  |
| ADA/LQ | LP pair | $63,473 | 38.0% | 2.1% | 14.1% |  |
| NIGHT/SNEK | LP pair | $373,191 | 37.2% | 23.3% | 36.5% |  |
| ADA/USDM | LP pair | $610,445 | 35.3% | 6.0% | 37.0% |  |
| MIN/USDM | LP pair | $168,731 | 32.3% | 29.8% | 68.9% |  |
| ADA/FLDT | LP pair | $363,601 | 32.0% | 29.6% | 27.1% |  |
| ADA/USDCx | LP pair | $113,361 | 25.8% | 5.2% | 56.7% |  |
| ADA/BOS | LP pair | $10,051 | 22.6% | 22.4% | 23.4% |  |
| ADA/BODEGA | LP pair | $27,352 | 21.3% | 16.5% | 34.6% |  |
| ADA/USDA | LP pair | $555,807 | 21.1% | 14.8% | 31.4% |  |
| ADA/SURF | LP pair | $109,497 | 19.7% | 1.1% | 14.8% |  |
| ADA/STRIKE | LP pair | $344,208 | 18.6% | 3.6% | 26.9% |  |
| ADA/IAG | LP pair | $128,806 | 18.2% | 1.2% | 21.2% |  |
| NIGHT/USDCx | LP pair | $205,901 | 17.2% | 1.7% | 33.7% |  |
| ADA/DJED | LP pair | $122,767 | 15.9% | 1.0% | 20.7% |  |
| ADA/NIGHT | LP pair | $1,307,359 | 15.9% | 0.5% | 41.1% |  |
| ADA/SNEK | LP pair | $480,384 | 15.6% | 0.7% | 22.7% |  |
| NIGHT/USDM | LP pair | $22,817 | 14.7% | 4.1% | 27.8% |  |
| ADA/iUSD | LP pair | $121,603 | 14.0% | 1.1% | 25.0% |  |
| ADA/SHEN | LP pair | $15,539 | 11.5% | 4.5% | 65.9% |  |
| ADA/HOSKY | LP pair | $126,857 | 10.4% | 8.5% | 11.1% |  |
| ADA/PALM | LP pair | $16,655 | 10.1% | 7.7% | 8.8% |  |
| ADA/WMTX | LP pair | $64,546 | 9.2% | 1.4% | 6.9% |  |
| ADA/iBTC | LP pair | $59,818 | 8.8% | 1.1% | 6.5% |  |
| NIGHT/MIN | LP pair | $74,568 | 8.1% | 1.9% | 15.9% |  |
| ADA/NTX | LP pair | $26,716 | 7.3% | 7.2% | 6.9% |  |
| USDCx/USDM | Stablecoin pair | $47,811 | 5.3% | 1.1% | 11.7% |  |
| ADA/rsERG | LP pair | $38,288 | 5.2% | 2.4% | 28.6% |  |
| ADA/FET | LP pair | $85,383 | 4.5% | 1.6% | 2.8% |  |
| ADA/RISE | LP pair | $155,716 | 4.4% | 2.5% | 4.6% |  |
| ADA/INDY | LP pair | $65,779 | 4.2% | 2.1% | 7.4% |  |
| ADA/NVL | LP pair | $105,242 | 3.9% | 0.7% | 4.7% |  |
| ADA/MIN | LP pair | $800,733 | 3.3% | 0.7% | 4.7% |  |
| ADA/STUFF | LP pair | $82,425 | 2.6% | 1.4% | 4.0% |  |
| DJED/iUSD | Stablecoin pair | $37,762 | 1.6% | 1.1% | 1.9% | Stableswap pool |
| USDC/DJED | Stablecoin pair | $36,562 | 1.0% | 0.9% | 1.4% | Stableswap pool |

### SundaeSwap

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| ADA/INDY | LP pair | $9,122 | 21.5% | 20.5% | 22.6% | V3 pool. INDY rewards only on LP tokens locked in the farm |
| USDCx/iUSD | Stablecoin pair | $12,285 | 20.4% | – | 35.3% | Stable pool |
| ADA/IAG | LP pair | $13,839 | 20.1% | 6.5% | 22.7% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| ADA/NIGHT | LP pair | $85,538 | 19.1% | – | 9.7% | V4 pool |
| ADA/USDM | LP pair | $26,844 | 18.4% | – | 14.8% | V4 pool |
| ADA/NIGHT | LP pair | $359,441 | 12.2% | 3.3% | 20.6% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| ADA/USDM | LP pair | $22,911 | 12.0% | 5.7% | 16.2% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| ADA/USDCx | LP pair | $554,646 | 11.0% | – | 19.4% | V3 pool |
| ADA/STRIKE | LP pair | $206,618 | 9.9% | – | 16.2% | V3 pool |
| NIGHT/USDCx | LP pair | $242,635 | 9.4% | – | 4.8% | V3 pool |
| ADA/WMTX | LP pair | $27,289 | 8.5% | 4.1% | 7.8% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| ADA/SNEK | LP pair | $14,422 | 8.5% | – | 10.8% | V3 pool |
| NIGHT/USDCx | LP pair | $22,333 | 7.5% | – | 4.6% | V4 pool |
| NIGHT/USDM | LP pair | $85,323 | 6.5% | – | 3.9% | V3 pool |
| ADA/BTN | LP pair | $64,581 | 5.7% | 5.4% | 5.6% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| NIGHT/USDA | LP pair | $88,335 | 4.8% | – | 3.2% | V3 pool |
| USDCx/USDM/USDA | Stablecoin pair | $494,838 | 2.1% | – | 8.1% | V4 pool. SundaeSwap shows 18.2%; its daily fee records give 8.1% |
| ADA/SUNDAE | LP pair | $265,196 | 1.5% | 0.7% | 1.1% | V3 pool. SUNDAE rewards only on LP tokens locked in the farm |
| ADA/INDY | LP pair | $63,406 | 1.2% | – | 1.6% | V1 pool |
| USDCx/USDRF | Stablecoin pair | $873,688 | 0.8% | – | 0.6% | V4 pool |
| USDCx/USDM | Stablecoin pair | $46,750 | 0.8% | – | 0.1% | V4 pool |
| ADA/SUNDAE | LP pair | $71,020 | 0.6% | – | 0.3% | V1 pool |
| USDCx/USDM | Stablecoin pair | $842,544 | 0.5% | – | 0.9% | Stable pool |
| ADA/GERO | LP pair | $10,238 | 0.3% | – | 0.1% | V1 pool |
| ADA/MIDAS | LP pair | $34,707 | 0.2% | – | 0.1% | V3 pool |
| USDRF/SUSDRF | Stablecoin pair | $1,263,501 | 0.2% | – | 0.3% | V4 pool |
| ADA/WMT | LP pair | $58,818 | 0.1% | – | 0.1% | V1 pool |
| ADA/CLARITY | LP pair | $9,827 | 0.1% | – | 0.0% | V3 pool |
| ADA/CARDS | LP pair | $24,169 | 0.0% | – | 0.0% | V1 pool |

### Dano Finance

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| NIGHT/ADA | LP pair | $13,104 | 131.9% | – | 210.1% | Range 0.27–0.35, fee 0.3% |
| NIGHT/ADA | LP pair | $19,125 | 113.4% | – | 113.4% | Range 0.3–0.38, fee 0.69% |
| ADA/USDCx | LP pair | $25,026 | 69.7% | – | 87.2% | Range 0.1–0.3, fee 0.3% |
| NIGHT/ADA | LP pair | $10,284 | 58.6% | – | 128.0% | Range 0.23–0.4, fee 0.3% |
| NIGHT/USDCx | LP pair | $46,818 | 51.7% | – | 33.0% | Range 0.02–0.045, fee 0.5% |
| NIGHT/USDCx | LP pair | $18,762 | 40.6% | – | 74.0% | Range 0.03–0.08, fee 0.3% |
| STRIKE/USDM | LP pair | $1,874 | 25.8% | – | 42.3% | Range 0.2459–0.45, fee 1% |
| NIGHT/USDCx | LP pair | $2,058 | 21.2% | – | 37.8% | Range 0.0335–0.1, fee 0.3% |
| ADA/USDCx | LP pair | $2,207 | 21.2% | – | 20.8% | Range 0.075–0.25, fee 1.25% |
| DJED/USDCx | Stablecoin pair | $78,548 | 15.7% | – | 23.5% | Range 0.95–1.1, fee 0.1% |
| NIGHT/ADA | LP pair | $1,219 | 9.0% | – | 27.7% | Range 0.1–0.3333, fee 0.3% |
| USDM/USDA | Stablecoin pair | $180,230 | 5.3% | – | 2.6% | Range 0.9756–1.026, fee 0.05% |
| USDA/USDCx | Stablecoin pair | $149,466 | 4.0% | – | 3.6% | Range 0.98–1.03, fee 0.05% |
| USDM/USDCx | Stablecoin pair | $170,471 | 3.8% | – | 3.2% | Range 0.98–1.03, fee 0.05% |
| USDM/USDCx | Stablecoin pair | $176,917 | 3.3% | – | 3.3% | Range 0.985–1.015, fee 0.1% |
| USDA/USDCx | Stablecoin pair | $218,528 | 3.3% | – | 3.0% | Range 0.975–1.025, fee 0.1% |
| ADA | Lending | $924,314 | 2.5% | – | – | Dano lending pool; 5% of it is borrowed |
| ADA/BTC | LP pair | $112,618 | 1.5% | – | 2.9% | Range 2.5e-06–8e-06, fee 0.3% |
| USDC/USDCx | Stablecoin pair | $348,128 | 0.5% | – | 2.1% | Range 0.98–1.025, fee 0.2% |

### Indigo

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| iUSD ROB position | Other | not given | 95.1% | – | – | Indigo publishes this rate without a size or method |
| iUSD stability pool | Stability pool | $240,175 | 15.6% | – | – | Indigo adds 303% for liquidation gains, estimated from past liquidations. Not counted |
| iETH stability pool | Stability pool | $13,783 | 13.4% | – | – |  |
| iSOL stability pool | Stability pool | $931 | 8.8% | – | – | Plus 33% from liquidation gains, not counted |
| INDY staking | Staking | $1,089,236 | 8.8% | – | – | Paid in iUSD. INDY price risk |
| iBTC stability pool | Stability pool | $86,064 | 7.6% | – | – |  |

### Liqwid

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| USDC | Lending | $280,514 | 129.0% | – | 102.2% | $38 withdrawable now; 365-day average 19.5% |
| DJED | Lending | $2,571,471 | 95.2% | – | 37.1% | $0 withdrawable now; 365-day average 18.0% |
| USDA | Lending | $347,549 | 93.3% | – | 42.9% | $7,922 withdrawable now; 365-day average 15.5% |
| USDT | Lending | $404,131 | 35.6% | – | 32.6% | $99 withdrawable now; 365-day average 16.7% |
| iUSD | Lending | $91,620 | 17.3% | – | 20.6% | $17,963 withdrawable now; 365-day average 10.0% |
| USDM | Lending | $795,238 | 12.4% | – | 32.6% | $257,763 withdrawable now; 365-day average 11.8% |
| USDCx | Lending | $629,254 | 9.7% | – | 23.9% | $22,332 withdrawable now; 365-day average 7.4% |
| ADA | Lending | $3,608,013 | 4.6% | – | 3.1% | $728,474 withdrawable now; 365-day average 2.5% |
| USDrf | Lending | $242,888 | 2.0% | – | 5.8% | $134,664 withdrawable now |
| SNEK | Lending | $18,639 | 1.6% | – | 0.7% | $4,476 withdrawable now |
| MIN | Lending | $13,554 | 1.3% | – | 1.1% | $4,164 withdrawable now |
| BTC | Lending | $6,057 | 0.8% | – | – | $2,905 withdrawable now |
| USDCx-USDM-SUNDAE-LP-STABLESWAP | Lending | $11,872 | 0.7% | – | 3.1% | $9,207 withdrawable now |
| sUSDrf-USDCx | Lending | $161,746 | 0.6% | – | 1.9% | $120,641 withdrawable now |
| ERG | Lending | $10,544 | 0.0% | – | 0.1% | $10,540 withdrawable now |
| IAG | Lending | $19,048 | 0.0% | – | 0.0% | $18,806 withdrawable now |
| LQ | Lending | $69,114 | 0.0% | – | – |  |
| NIGHT | Lending | $359,989 | 0.0% | – | 0.0% | $351,924 withdrawable now |
| POL | Lending | $553,247 | 0.0% | – | – |  |
| sUSDrf | Lending | $50,996 | 0.0% | – | 0.0% |  |
| WMT | Lending | $12,072 | 0.0% | – | – | $12,072 withdrawable now |

### Surf

Each Surf market lends one asset against one kind of collateral.

| Pool or asset | Type | Size | Rate now | Of which rewards | 30-day | Notes |
|---|---|--:|--:|--:|--:|---|
| USDM, against ADA | Lending | $45,998 | 10.8% | – | – | $17,806 not lent out |
| USDCx, against NIGHT | Lending | $871 | 8.8% | – | – | $35 not lent out |
| ADA, against NIGHT | Lending | $27,694 | 8.2% | – | – | $3,791 not lent out |
| ADA, against COCK | Lending | $12,693 | 8.1% | – | – | $4,647 not lent out |
| ADA, against ASCEND | Lending | $36,315 | 8.0% | – | – | $11,437 not lent out |
| USDCx, against SNEK | Lending | $513 | 7.5% | – | – | $0 not lent out |
| ADA, against IAG | Lending | $12,697 | 6.4% | – | – | $3,955 not lent out |
| ADA, against WMTX | Lending | $1,067 | 6.1% | – | – | $140 not lent out |
| ADA, against STRIKE | Lending | $417,006 | 6.1% | – | – | $126,136 not lent out |
| ADA, against SOLADA | Lending | $3,719 | 6.0% | – | – | $1,339 not lent out |
| ADA, against SURF | Lending | $94,246 | 5.5% | – | – | $42,445 not lent out |
| USDA, against ADA | Lending | $12,614 | 5.0% | – | – | $9,246 not lent out |
| ADA, against SNEK | Lending | $216,983 | 4.5% | – | – | $130,784 not lent out |
| ADA, against BODEGA | Lending | $942 | 4.4% | – | – | $653 not lent out |
| ADA, against SURGE | Lending | $733 | 3.3% | – | – | $619 not lent out |
| iUSD, against ADA | Lending | $2,174 | 2.9% | – | – | $1,747 not lent out |
| ADA, against ATLAS | Lending | $624 | 2.5% | – | – | $624 not lent out |
| ADA, against BTN | Lending | $773 | 2.5% | – | – | $773 not lent out |
| USDCx, against ADA | Lending | $6,546 | 1.7% | – | – | $5,502 not lent out |
| NIGHT, against ADA | Lending | $4,668 | 0.0% | – | – | $4,668 not lent out |

## How the numbers were made

| Platform | Rate now | 30-day | Source |
|---|---|---|---|
| Minswap | Last 7 days of fees, plus rewards | DefiLlama's average | `yields.llama.fi/pools` |
| SundaeSwap | Last 7 days of fees, plus rewards on locked LP tokens | Daily fee records, plus today's reward rate; SundaeSwap's own figure for pairs starting with NIGHT and for V4 ADA/NIGHT and USDCx/USDM | `api.sundae.fi/graphql`, `api.yield.sundaeswap.finance/graphql`, Minswap's pool metrics API |
| Dano Finance | Dano's 7-day figure | Dano's 30-day figure | `liquidity-pair-bff.api.danogo.io`, `lending-market-bff.api.danogo.io` |
| Indigo | Published rate, without liquidation gains | Not published | `analytics.indigoprotocol.io/api/v3/apr` |
| Liqwid | Published supply rate | DefiLlama's average | `v2.api.liqwid.finance/graphql` |
| Surf | Published supply rate | Not published | `surflending.org/api/getAllPoolInfos` |

Limits to keep in mind:

- **Minswap's cut isn't taken off.** Its rates are before its share of the fee, a sixth in most pools ([calibration](spec/minswap-lp-fees.md#calibration-what-mainnet-does)).
- **Impermanent loss isn't taken off** any pair.
- **Transaction and batcher fees** aren't included, and matter for small deposits.
- **APR and APY are mixed.** Each platform's own figure is used as published.
- **Sizes are approximate,** at about $0.124 per ADA. Indigo's are worked out from its on-chain pool data.
- **Small positions are left out:** under about $9,000 on SundaeSwap, $5,000 on Liqwid, $1,000 on Dano and $400 on Surf. Minswap covers the pools it reports to DefiLlama.
- **No full security review.** Known incidents were only checked after the rates were collected, on DefiLlama. Audits weren't compared.

Sites: [DefiLlama](https://defillama.com/chain/cardano), [Minswap](https://minswap.org), [SundaeSwap](https://app.sundae.fi), [Dano Finance](https://v2.dano.finance), [Indigo](https://app.indigoprotocol.io), [Liqwid](https://v2.liqwid.finance), [Surf](https://surflending.org).
