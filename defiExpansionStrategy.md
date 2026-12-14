# DeFi expansion: recommendation

How fungi-fi should grow into more of Cardano's DeFi, based on [`defiExpansionResearch.md`](defiExpansionResearch.md), further checks on 14 December 2026, and what our contracts allow today. Options such as S15 are those of [`yieldStrategies.md`](yieldStrategies.md#all-the-options). Nothing here is built. What has been decided is [below](#decisions).

## The recommendation

**Don't grow by adding the highest yields. Grow by adding places that can hold a lot of ADA safely, in this order:**

1. **ADA staking (S15): decided.** It has no practical limit, no counterparty, and pays about 2.1% a year. It has to be in the mainnet vault from its creation, because it can't be added later.
2. **More from Minswap,** which we already support: more pools, and 2% of a pool instead of 1% where it's cheap to leave. That adds more room than a second DEX would.
3. **SundaeSwap V3** as the second DEX. It adds about 30% more room, and its deepest pool is ADA with a stablecoin.
4. **Lending ADA (S16), but only after a safety gate.** Liqwid is the candidate, and doesn't pass today.

**Don't integrate Surf, Dano or Indigo now.** The reasons are [below](#each-protocol).

**Mix protocols inside vaults that differ by risk,** instead of making one vault for each protocol ([why](#separate-vaults-or-mixed-ones)).

## Decisions

| Question | Answer (14 December 2026) |
|---|---|
| Does the vault stake the ADA that it holds? | **Yes** |
| Record mainnet's pools now? | **Not yet.** Until then, no strategy can be compared with staking on real trading |
| How many vaults at launch? | **Open.** There's one today. The next section is what each choice can achieve |

## Why: room is the limit, not yield

Our own rules decide how much the vault can invest. Porcini takes at most 1% of a pool, because larger positions lose more when they leave.

| Where | Pools that fit | Room | Fee yield, last 7 days |
|---|--:|--:|--:|
| Minswap, at 1% of each pool | 29 | **$63,000** | 10.0% |
| Minswap, at 2% | 29 | $126,000 | 10.0% |
| Minswap, Conservative's rules (stablecoins, 0.5%) | 5 | $7,600 | 17.8% |
| SundaeSwap, at 1% | 19 | $19,000 | 7.5% |
| SundaeSwap, Conservative's rules | 1 | $2,800 | 11.0% |
| ADA staking | – | no practical limit | about 2.1% |

These are ceilings. They take ADA pools with at least 20,000 ADA a side (250,000 for Conservative), and leave out token rewards and impermanent loss. Minswap's yield has its usual one-sixth cut taken off. Porcini would turn some of these pools down.

Past about $63,000, every new deposit sits idle and lowers everyone's return. Staking fixes that:

| Vault size | Today | With staking | Staking, 2% of Minswap pools and SundaeSwap |
|--:|--:|--:|--:|
| $250,000 | 2.5% | 4.1% | 6.5% |
| $1,000,000 | 0.6% | 2.6% | 3.2% |

This is a year at last week's fee rates with all the room used, before impermanent loss, costs and our fee. It's for comparing the options, and not a forecast.

Two things follow:

- **Staking is the bar we're judged against.** An ADA holder earns about 2.1% by doing nothing. A vault whose idle ADA earns 0% starts behind.
- **Fees alone won't fund the project at this size.** Our 10% of the earnings is about $2,600 a year on $1M at 2.6%. Set spending, and the audit, against that and not against headline yields.

## Separate vaults, or mixed ones?

There are three ways to bring more DeFi in:

| | One vault for each protocol | One vault with everything | **Vaults by risk, each mixed** |
|---|---|---|---|
| Example | Minswap vault, SundaeSwap vault, lending vault | One vault on all of them | Conservative, Balanced and Aggressive, each with its own list |
| Users choose | A protocol, which few can judge | Nothing | How much risk they want |
| Idle ADA | High: a protocol that's full or quiet has nowhere else to go | Lowest | Low |
| If a protocol fails | Only its own vault is hit, but that one can lose nearly all that's invested | Everyone loses the part that was in it | Only the vaults that list it, up to their part in it |
| If a lending market is locked | Its vault can't pay anyone | Others pay first, and those who stay are left with the locked part | The same, only in vaults that lend |
| Work to run | Most: a keeper, prices and an address each | Least | In between |

**I recommend the third.** It's also what [`yieldStrategies.md`](yieldStrategies.md) already plans, with more protocols behind each strategy.

### What each can achieve

Yearly return by the size of the vault, with idle ADA staked:

| Vault | $25,000 | $50,000 | $100,000 | $250,000 | $1,000,000 |
|---|--:|--:|--:|--:|--:|
| **One protocol** | | | | | |
| Minswap only | 15.4% | 12.1% | 7.2% | 4.1% | 2.6% |
| SundaeSwap only | 6.6% | 4.4% | 3.3% | 2.6% | 2.3% |
| Lending only (Liqwid's ADA market) | 4.3% | 4.3% | 3.9% | 2.9% | 2.3% |
| **Mixed, by risk** | | | | | |
| Balanced: Minswap and SundaeSwap | 15.7% | 13.2% | 8.3% | 4.6% | 2.8% |
| …and 10% lent | 15.7% | 13.2% | 8.5% | 4.8% | 2.9% |
| Conservative: Minswap only | 6.0% | 4.1% | 3.1% | 2.5% | 2.2% |
| Conservative: Minswap and SundaeSwap | 7.0% | 4.6% | 3.4% | 2.6% | 2.3% |
| …and 10% lent | 7.2% | 4.8% | 3.6% | 2.9% | 2.4% |
| Aggressive: Minswap and SundaeSwap | 11.6% | 7.3% | 4.7% | 3.2% | 2.4% |

**These are ceilings for comparing structures, not returns to promise.** They use one week of trading fees, put as much as our limits allow into the best pools, and leave out impermanent loss, costs, token rewards and our fee. Lending is there to show its size: it hasn't passed [the gate](#the-gate-for-any-new-protocol).

What the table says:

- **Size matters more than structure.** Going from $50,000 to $250,000 costs Balanced 8.6 points. Adding SundaeSwap to it gives back at most 1.1.
- **SundaeSwap and lending are useful parts, and weak vaults.** Alone, each starts far below Minswap. Inside Balanced, they earn on ADA that would only be staked.
- **Lending adds little at 10%.** It isn't worth a new audit by itself yet.
- **Aggressive doesn't pay for its risk today.** With these fees it earns less than Balanced, because its four tokens offer little room. That's a reason to launch it last.
- **More vaults don't make more room.** Three vaults in the same pool compete for the same fees, and together move its price as one large vault would. Our 1% has to count all of them.

### When a protocol does deserve its own vault

- **It isn't measured in ADA,** like the dollar vault below.
- **Funds can be locked,** and it would hold more than about 10% of the vault. Lending as a main strategy is the example.
- **It's new or unproven,** and we want to try it with a small cap, and only with users who chose it.

### What mixing needs that we don't have

| Missing | Why it matters | Where |
|---|---|---|
| **A cap for each protocol** | The contract only limits each pool. Several SundaeSwap pools at 50% each could put nearly everything there | `rebalance` and the params. I'd start at 25% for a second DEX and 10% for lending |
| **A cap over all vaults** | Each vault takes its own 1% without knowing about the others | Porcini, which follows one vault today |
| **A measure of `settle` with many positions** | It values every position in one transaction, and needs a fresh price for each. We've measured small cases only | A test on the emulator, with 10 positions |

**One set of contracts can serve every vault.** Each vault has its own params, so its list of pools decides which protocols it uses. A Conservative vault that lists no SundaeSwap pool never runs that adapter, and one audit covers the code of all of them.

## The market is shrinking

| | A year ago | Now |
|---|--:|--:|
| Deposits in Cardano DeFi | $184.8M | $36.3M |
| Stablecoins on Cardano | $38.4M | $55.4M |

Part of the first fall is ADA's price. Still, it argues for few integrations, each one deep, and for a design that earns something when DeFi is quiet. Stablecoins are the one part that grew, by 44%.

## Each protocol

| Protocol | Verdict | Why |
|---|---|---|
| **ADA staking** | First | Part of Cardano itself. ADA stays liquid |
| **Minswap V2** | Deepen | Works today. Largest DEX, with two audits listed |
| **SundaeSwap V3** | Next DEX | Orders can belong to a script and pay out to one, as our vault needs. ADA/USDCx holds $555,000. Takes no cut of the trading fee. Audited by TxPipe in April 2024 |
| **Liqwid** | Wait for the gate | 4.6% on ADA, but withdrawable ADA fell from 20.4M to 5.9M in ten days. V2's source isn't public, and V3 is being rewritten in Aiken |
| **Surf** | No, for now | Its admin key was compromised in August 2026. The team moved users' assets to its own multisig, so an admin can move deposits. No loss is recorded |
| **Dano** | No | Its ADA pools in range hold $184,000 in total, in narrow ranges that need constant care. Its ADA lending pays 2.5%, barely more than staking |
| **Indigo** | No | Its pools hold synthetic dollars, bitcoin and so on, and can swap them for collateral. That doesn't fit a vault measured in ADA |

### What worries me about Liqwid

- **The DAO borrows from its own markets.** In August it reported $1.49M of stablecoin loans taken to repay investors: $715,000 of DJED, $537,000 of USDM and $239,000 of USDC. It planned to repay about $25,000 a month.
- **That may be most of some markets.** Everything lent out in the USDM market today is $537,475, almost exactly the DAO's August loan. If that loan is still open, the rate depends on one borrower. **This is my inference:** I haven't traced the loans on chain.
- I found no report of a hack or of bad debt.

## The roadmap

Each phase starts when the one before has passed its gate, not on a date.

### Phase 0: ready for real money

| Work | Why |
|---|---|
| **Give the vault's address a staking part** (decided) | Every action requires the vault to keep its exact address, so this has to be in the first mainnet setup. It also makes one audit cover it |
| A real price oracle | Ours is a placeholder. Indigo V3's docs name Pyth, so look there first |
| **A cap for each protocol** in the params | Needed for [mixed vaults](#what-mixing-needs-that-we-dont-have), and cheapest to add before the audit |
| Record mainnet's pools, read-only (later, date open) | Nobody knows yet what Porcini would have earned |
| Limits for the keeper, separate keys, a multisig admin, an audit | Already [open points](spec/vault.md#open-points) |
| One small order on mainnet | To check that its batchers fill orders like ours |

**Gate:** the audit is closed. I'd also want about 60 days of recorded history that shows Balanced beating plain staking after costs, so recording has to start at least that long before launch.

### Phase 1: launch small, on Minswap and staking

- **Start with Balanced, and a deposit cap** of about $50,000, so that nearly all of it can work. More vaults at launch are possible, but they share the same room: Conservative is the one that offers users something different.
- **Idle ADA is staked** from the first day.
- Then raise the cap with the room: 2% of deep 0.3% pools, and smaller positions where 1% doesn't pay (M2).
- Show the return next to staking's, in ADA, from the first day.

**Gate:** 90 days live, ahead of staking after fees, no incident, and the room more than 70% used. Without that last one, a second DEX adds risk and nothing else.

### Phase 2: SundaeSwap V3, then Conservative

- Add SundaeSwap's adapter to **Balanced**, starting with ADA/USDCx only and at most 25% of the vault.
- Give **Conservative** both DEXes. On Minswap alone it has room for about $7,600 at 0.5% of a pool. At 1% of a pool, with SundaeSwap, that's about $20,800.
- Hold **Aggressive** back. It needs the most trading, in the thinnest pools, in a falling market.

**Gate:** both vaults ahead of staking over 90 days.

### Phase 3: lend ADA, if a market passes

Start with at most 10% of a vault and 2% of the market's ADA. Liqwid V3 is the natural moment to look again.

### Later: a dollar vault

Stablecoins are what's growing, and their holders don't want ADA's swings. But the vault counts everything in ADA, so this is a new contract. Today's safe stablecoin pools mostly pay 1 to 5%. Look again when one pays more than 5% over 90 days, with money free to leave.

## What each integration takes

| Integration | Contracts | Off-chain |
|---|---|---|
| **Staking** | A new script that lets rewards go only to the vault, and lets the manager choose the stake pool and voting delegation. `rebalance` already takes in ADA that arrives at the vault, and counts it as earnings, so it may not need to change | Setup, collecting rewards, the address in Porcini and the web app |
| **SundaeSwap V3** | A second `DexId`, with its pool and order formats. It has **no one-step deposit from ADA**: the vault must first swap ADA for the token, which `rebalance` doesn't allow today | Orders, its pool maths in Porcini, a copy on the devnet. Getting in and out takes more orders, so costs are higher |
| **Lending** | More than an adapter: the vault has to value a receipt token whose price grows, and cope with a market that can't pay out | Reading rates and free liquidity, and leaving early |

Any change of `settle`, `rebalance` or `exit` needs a new audit. These scripts have full control of a vault's funds, so a bug in an adapter puts at risk everything in the vaults that use it, and not just the part in that protocol.

## The gate for any new protocol

All of these, checked again every quarter:

1. **The code is public and audited,** in the version that's running.
2. **A script can own the position,** and everything comes back to the vault.
3. **No admin can move deposits,** or only after a delay long enough for us to leave.
4. **No security incident in the last 12 months.**
5. **We can leave.** Free liquidity is at least 10 times our position, and was on every day of the last 90.
6. **It pays.** At least 2 points more than staking over 90 days, after costs and without token rewards.
7. **It has room** for at least $25,000 within our limits.

The numbers are first guesses to agree on. Liqwid fails 1 today, and 5 for any position over about $73,000.

## How this becomes growth

- **Who it's for:** ADA holders who stake and do nothing else. About 56% of ADA was staked in September, far more than all of DeFi holds.
- **The promise:** "your ADA is staked, and earns more when pools are worth it." It's easier to trust than a 35% headline, and true on quiet days.
- **The proof:** a public record of every decision, and of the return against staking. Porcini already produces most of it.
- **The moat:** safe exits and honest numbers. Many rates in the research couldn't be collected in practice. Optim Finance lists strategy vaults as "coming soon", so a record made early is worth having.
- **What to measure:** return over staking in ADA, the share of the room used, time to pay a withdrawal, and deposits that stay for 90 days. Not total deposits alone.

## What to decide next

1. **The structure:** vaults by risk, each mixed, as [above](#separate-vaults-or-mixed-ones)?
2. **The cap for each protocol:** in the contract, as I recommend, or only in Porcini? In Porcini it's quicker, but nothing on chain enforces it.
3. **Who picks the stake pool** that the vault's ADA goes to, and how its vote is delegated. Rewards can't be withdrawn without a vote delegation.

## What would change this

- **Pools get busier or deeper:** SundaeSwap and Aggressive move up.
- **Mainnet history shows Balanced doesn't beat staking:** stop, and fix the strategy before any integration.
- **Liqwid V3 ships with public, audited code,** and its free liquidity recovers: lending moves ahead of Conservative.

## Where the numbers come from

Rates and pool sizes are from the [research](defiExpansionResearch.md), on 14 December 2026, at about $0.124 per ADA. Also used:

- Market size, stablecoins, Liqwid's history and incidents: [DefiLlama](https://defillama.com/chain/cardano), and its page on [Surf](https://defillama.com/protocol/surf-lending).
- Liqwid: its [loan update](https://liqwidfinance.substack.com/p/update-on-liqwid-pol-loan-repayments) (28 August 2026), the [proposal to publish V2's source](https://gov.liqwid.finance/t/liqwid-v2-source-availability-busl-1-1/1990), and its [roadmap](https://liqwidfinance.substack.com/p/liqwid-2025-26-12-month-product-development).
- SundaeSwap V3: the [order format](https://github.com/SundaeSwap-finance/sundae-contracts/blob/main/lib/types/order.ak) and [TxPipe's audit](https://cdn.sundaeswap.finance/audits/sundae-v3.pdf). I haven't checked that the audited version is the one running.
- Staking: [2.14% a year in September 2026](https://zelcore.io/academy/coin-guides/cardano-ouroboros-ada-refresher-2026), the latest dated figure I found.
- [Optim Finance](https://www.optim.finance/) and [Indigo V3](https://docs.indigoprotocol.io/readme/indigo-protocol-v3).
- Our side: [`spec/vault.md`](spec/vault.md), [`spec/porcini.md`](spec/porcini.md), and the code in `on-chain/`.
