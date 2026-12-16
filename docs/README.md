# FungiFi: how it makes money, and how to try it

In plain words, for anyone new to the project. The exact rules are in [`../spec/vault.md`](../spec/vault.md) and [`../spec/porcini.md`](../spec/porcini.md).

## 1. How this makes money, in plain words

- **A DEX** (decentralised exchange, e.g. Minswap) lets people swap one crypto token for another. It has no company in the middle, only smart contracts.
- **A liquidity pool** is a pot holding two tokens, e.g. ADA and NIGHT. Traders swap against the pot.
- **Liquidity providers (LPs)** are the people who put tokens into the pot. In return they get **LP tokens**, a receipt for their share of the pot.
- **Fees:** every swap pays a fee (often 0.3%; each pool has its own). Most of it stays in the pot, so each LP token slowly becomes worth more. That's the LP's income. Minswap takes a part of it, a sixth in most pools.
- **The vault** does this for people. They put in ADA and get vault shares. It puts the ADA into Minswap V2's ADA pools, the only DEX it works with so far.
- **Porcini's job** is to decide for the vault:
  - Watch the pools.
  - Put the money where it earns the most fees *after* costs and risks.
  - Move it when that changes.
  - Free ADA when a user withdraws.
- **The keeper** carries out what Porcini decides, with the manager's key. It asks a person before each transaction, except with `--yes`, for test networks.
- **We earn** 10% of the *earnings*, when a position is sold for more than it cost. Each deposit or withdrawal order also pays a flat 1 ADA to whoever fills it, the vault's manager. We never take a cut of the money itself.

There are **three vaults, each with its own strategy**: Conservative, Balanced and Aggressive ([how they live side by side](../spec/vault.md#more-than-one-vault)). So far Balanced and Conservative are on preprod. What each does, how it can lose ADA, and every other option are in [`yieldStrategies.md`](../yieldStrategies.md).

**The risks to understand before we use our own ADA:**

| Risk | What it means |
|---|---|
| **Impermanent loss** | If one token's price moves a lot against the other, an LP ends up with more of the token that fell. You can end up worth less than if you'd just held the tokens. Fees have to outweigh this. |
| **Price of the token** | About half of a position is the token, so the position falls when the token does. |
| **Costs per move** | Porcini counts 2.4 ADA for each Minswap order: **2 ADA** for the batcher and 0.4 ADA for the network. (The other 2 ADA you send with an order comes back.) Moving money between pools takes 2 orders: out, then in. On small amounts, constant moving eats the profit. |
| **Price impact** | A big deposit into a small pool moves its price against you. |
| **Smart-contract risk** | A bug in the vault contract could lose funds. It has a spec and tests, but **no audit yet**, so no real money goes in ([open points](../spec/vault.md#open-points)). |

### What we measured

| Question | What we found | Where |
|---|---|---|
| What do pools on mainnet charge, and who gets it? | All 3,519 Minswap V2 pools, read on 2026-12-12: 0.3% is the most common fee, every pool gives Minswap a part of it (a sixth in most), and an order pays its batcher 2 ADA | [Calibration](../spec/minswap-lp-fees.md#calibration-what-mainnet-does) |
| What does an LP earn? | The growth in value of one LP token, which only fees move and prices don't | [The yield measure](../spec/minswap-lp-fees.md#what-an-lp-owns-and-the-yield-measure) |
| What does it cost to get out? | In a 0.3% pool, selling a position of 0.1% of the pool loses 0.20%, and one of 5% loses 2.64%. So size matters more than the order fees | [Zapping out](../spec/vault.md#zapping-out-or-removing-and-swapping) |
| What do the vault's transactions cost? | 0.31 to 0.48 ADA each, once it's set up | [Costs](../spec/vault.md#costs) |
| Is our fee paid as intended? | On the devnet: 0.478787 ADA on 5.16 ADA of earnings, and nothing on a sale with a loss | [Open points](../spec/vault.md#open-points) |
| Do Minswap's batchers on preprod fill orders like the vault's? | Yes, 415 of them between August and December 2026. Half of a sample of fills took under 26 s | [What the chain shows](../off-chain/preprod.md#what-the-chain-shows) |

**These aren't returns.** They cover fees, costs and how orders get filled. How much the vault would have earned on mainnet in the past isn't measured yet. Porcini can [backtest](../spec/porcini.md#backtest) its advice, but only over the pool history that it has collected itself.

---

## 2. Run it

**Everything at once:** `just -f devnet/Justfile full` starts a private chain with Minswap, the vault, Porcini, a keeper and simulated traders. What to install, the one-time setup, and how to watch it are in the project's [README](../README.md#run-everything-on-a-local-devnet).

The rest of this page does it **step by step**, without the vault: to see the parts, and to check Porcini's numbers. Do steps 1 to 3 of that README first, then compile the contracts with `just build-on-chain`.

### Start the chain: terminal 1

```bash
just -f devnet/Justfile dev
```

It writes the connection details into `.env`. Leave it running. To check it's up: `curl http://localhost:8080/api/v1/blocks/latest` should return JSON.

### Once per new chain: terminal 2, deploy everything

```bash
cd off-chain
just minswap wallets                               # gives the deployment wallets ADA from the faucet
just minswap all                                   # deploys Minswap, mints test tokens, creates the 16 pools
just minswap-traders distribute --submit           # hands tokens to the 15 trader wallets
```

Each step remembers what it did, so re-running is safe.

### Run the trading simulator

From `off-chain/`. `minswap-simulate` always needs a command word (`run`, `start`, `status`, `logs`, `stop`). On its own it only prints its usage.

```bash
just minswap-simulate run --minutes 3     # in the foreground; prints its summary at the end
# or in the background (keeps trading until you stop it):
just minswap-simulate start               # prints "simulator started: pid …" and gives you the prompt back
just minswap-simulate status              # running? how many orders so far
just minswap-simulate logs -f             # watch trades live (Ctrl+C stops watching, not the simulator)
just minswap-simulate stop                # finishes pending orders, then prints the summary (can take a minute)
```

`start` runs the simulator invisibly in the background: no window, and its output goes to `off-chain/minswap/deployed/devnet/simulator/service.log`. Use `status` or `logs` to see what it's doing.

### Optional: try things by hand

```bash
just minswap-user-flow --plan            # what a full user journey would do (prints only)
just minswap-user-flow                   # do it for real with trader wallet 5
just minswap-user-flow --script          # the same, with the placeholder contract as the owner
just minswap-traders balances            # who holds what
just minswap-tokens list                 # the test tokens and their IDs
just minswap-liquidity pool ada <policyId>.<nameHex>   # one pool's balances and fees
```

The vault's own commands (`just vault setup`, `status`, `deposit`, …) are in [`../spec/vault.md`](../spec/vault.md#on-the-devnet).

### Wallets (all from the one test phrase)

| Account | Who |
|---|---|
| 0 | admin: deploys Minswap, sets fees |
| 1 | batcher: fills everyone's orders. Never trade from it |
| 2 | holds the published contracts. Never spend from it |
| 3 | liquidity provider: minted the tokens, created the pools |
| 4 | **fungi-fi's own wallet**: the vault's manager, admin, treasury and price oracle. Also pays the fees for the placeholder contract |
| 5–19 | the 15 simulated traders. 5 is also the vault's user, in `just vault` and the web app |

### If something breaks

| You see | Do this |
|---|---|
| `Minswap's plutus.json is missing` | Get Minswap's contracts ([README, step 2](../README.md#2-get-the-code-once)) |
| `MNEMONIC` is missing | Set the test wallets ([README, step 3](../README.md#3-set-the-test-wallets-once)). The file must be `off-chain/.env.local` |
| `blueprint/plutus.json is missing` | `just build-on-chain` from the project root |
| `INDEXER_URL is not set` | Terminal 1 isn't running |
| Weird errors after wiping the chain | The tools remember the old chain: `rm -rf off-chain/minswap/deployed/devnet`, then rerun "deploy everything" |
| `trader account N already holds …` | Tokens were already handed out on this chain. That's fine |
| `minswap-simulate` prints only `usage: …` | Add the command word, e.g. `just minswap-simulate start` |
| `the simulator already runs (pid …)` | It's still going, or still finishing its last orders after `stop`/`--minutes`. Check with `status`, and wait or `stop` it |
| The chain stops by itself | Any `yaci-devkit` command kills the running devnet, and so do `just test` and `just test-integration` |

---

## 3. Porcini

It only reads and calculates. It never signs or sends anything.

| Piece | Answers the question |
|---|---|
| `math.ts` | Exactly what Minswap will give back, to the last unit. Copied from the off-chain code, with its tests |
| `quote.ts` | "If I deposit / withdraw / zap out this, what do I get, and what's the worst case after slippage?" |
| `yield.ts` | "How much has each pool actually earned for its LPs lately?" (from Porcini's saved history) |
| `strategy.ts` | "Which pools are worth it after costs and risk? Where should this ADA go? Is moving worth the fees?" Cautious by default: caps per pool, no tiny positions, no moving unless it clearly pays |
| `strategies.ts` | "How careful is each of the three vaults?" The settings that `strategy.ts` works with |
| `vault.ts`, `vault-state.ts` | "What is the vault worth, what does it hold, and which users are waiting?" Read from the chain, with the vault contract's own maths |
| `decide.ts` | "What should the vault's manager do now?" Collect, settle, sell for a withdrawal, move, invest, or nothing. See it with `just -f porcini/Justfile report vault` |

**The hand-off:** Porcini serves one decision at a time for each vault over HTTP (`/vaults/<id>/decision`). `just vault keeper` reads it, checks it, and builds the transaction.

**What the numbers teach:**
- A vault holding only ADA has to swap about half of a deposit into the other token, and swap it back on exit.
- In a 5.28M-ADA pool, a 30,000 ADA position loses ≈0.58% to fees and price movement over that round trip.
- So Porcini refuses small or short-lived positions and only moves money when the gain clearly beats that cost.

### Run Porcini against the devnet

After "deploy everything", from the project root:

```bash
# terminal 2: trading, so pools earn fees (returns straight away; runs in the background)
just -f off-chain/Justfile minswap-simulate start

# terminal 3: Porcini (keeps running; Ctrl+C to stop)
POLL_INTERVAL=30s just -f porcini/Justfile dev   # http://localhost:3000
```

Then, in a browser or with `curl`:

| URL | Shows |
|---|---|
| `localhost:3000/pools` | Every pool, latest state |
| `localhost:3000/strategies/rank?window=1h` | Pools ranked by net yield, and why any are left out |
| `localhost:3000/strategies/allocate?ada=10000&window=1h` | Where 10,000 ADA would go, as exact deposit orders |
| `localhost:3000/pools/<poolId>/yield?window=1h` | One pool's fee growth, APY and impermanent loss |

A pool needs 3 minutes of history before the strategy will use it. Until then, `rank` says "history too short". That's the fast [pace](../spec/porcini.md#pace) of `dev`, for tests; normally it's an hour.

### Is Porcini working? Three checks, and how to read the numbers

Porcini doesn't move money. It only gives advice, which the keeper carries out for the vault. So "working" means three separate things, each with its own check. Run them in order: each one relies on the one before.

#### Check 1: are its numbers exact? (5 minutes)

Porcini predicts what Minswap will give you. Compare its prediction with our Minswap tool, which builds the real transaction. Use any ADA pool's id (`just -f porcini/Justfile report pools`) and its token unit (`just minswap-tokens list`). The `just minswap-…` commands run in `off-chain/`, and `just -f porcini/…` in the project root:

```bash
curl "localhost:3000/pools/<poolId>/quote/deposit?amountA=1000000000"              # Porcini: 1,000 ADA in
just minswap-liquidity deposit ada 1000000000 <policyId>.<nameHex> 0 --account 4 --dry-run   # our tool, same deposit
```

- **Pass:** Porcini's `expectedLp` equals the tool's "expected LP", exactly, digit for digit.
- Both read the pool at a moment in time, so run them while nothing is trading (stop the simulator), or run them twice.
- A different number means the math is wrong, which is a real bug.

#### Check 2: does it measure earnings correctly? (10 minutes)

"Growth" is how much each LP token gained from fees. Three tools measure it independently, and they should agree:

1. `just minswap-liquidity position ada <token> --save before.json`. This saves a reading of the pool.
2. `just minswap-simulate run --minutes 10 --token TKN0`. At the end it prints "LP growth".
3. `just minswap-liquidity position ada <token> --since before.json`. This prints "fee growth".
4. `curl "localhost:3000/pools/<poolId>/yield?window=10m"`. Look at `growth` (0.000008 means 0.0008%).

- **Pass:** all three agree closely.
- Porcini reads the pool every 30 s, so its window starts and ends a little differently. Expect small differences, not 2× ones.

#### Check 3: does following its advice make money?

Two ways to find out.

**a) The backtest (no money moves).** "If someone had followed Porcini's advice an hour ago, how would they be doing now?"

```bash
just -f porcini/Justfile report backtest --ada 100000 --since 1h
```

**b) A real deposit (the final truth).** Do what Porcini advises with the protocol wallet (account 4, 10,000 ADA), then track it. Don't do this while a keeper runs, which uses the same wallet.

```bash
# in off-chain/
curl "localhost:3000/strategies/allocate?ada=5000&window=1h"   # what Porcini advises
just minswap-liquidity deposit ada <amount> <token> 0 --account 4   # do it (one-sided ADA)
just minswap-liquidity batch ada <token>                            # fill it (the simulator's batcher may already have)
just minswap-liquidity position ada <token> --account 4             # note "LP held" and the time
# … let the simulator run for a few hours, then in the project root …
just -f porcini/Justfile report position --pool <poolId> --lp <LP held> --deposited <amount> --since <the time you noted>
```

For a fully hands-on check, cash out at the end: `just minswap-liquidity zap-out ada <token> all ada --account 4`, then batch. Compare account 4's ADA with what it had before (`just minswap-traders balances`). If it has more ADA, the user made money. Nothing else is needed.

#### Reading a report

Here's real output from a test: Porcini put 30,000 ADA into a copy of the biggest pool, followed by 22 hours of steady trading:

```
  put in              30,000.00
  fees earned         +13.164269     ← what trading paid you. This is the whole point
  price effect        +0.000001      ← what price moves did. Half your position is the token, so this goes up and down with it
  cost to get in      -89.89009      ← one-time: the swap inside the deposit, plus the order's fees
  cost to get out     -89.41248      ← one-time: the swap inside cashing out, plus the order's fees
  cash-out value now  29,836.2617    ← ADA you'd get back if you cashed out right now
  profit              -166.1383 (-0.5538%)
  fees per day        14.36102
  break-even          12.49 days of fees
  verdict             not yet: fees so far 13.164269 ADA, costs 179.30257 ADA; ≈ 11.57 more days of fees at this rate to break even
```

How to read it:
- **The bottom line is `profit`.** It's what you'd get back now, minus what you put in and the deposit's order fee, so every cost is already counted. The lines above it always add up to it exactly: 13.16 + 0.00 − 89.89 − 89.41 = −166.14.
- **"Not yet" early on is normal and correct.** Getting in and out costs ≈0.6% up front, and fees pay it back over time. The question is whether `break-even` is reasonable: Porcini only invests if it expects 30 days of fees to be at least twice the costs.
- **Fees are what show Porcini's skill. Price effect is luck.** If the verdict says "in profit only because the token's price moved", the profit came from the token going up, not from Porcini.
- **How fast fees come depends on trading.** A 3-minute test grew the pool 0.0008%, about 0.24 ADA per 3 minutes on 30,000 ADA. At that pace, break-even takes about a day and a half of simulator time. In a 3-minute run the verdict will always be "not yet". To see profit sooner, leave the simulator running (`minswap-simulate start`) or raise its `--rate`.

#### Red flags

| You see | It means |
|---|---|
| Check 1: the LP numbers differ | Porcini's math doesn't match Minswap's: a bug |
| Check 2: Porcini's growth is far off (e.g. 2×) from the other two | Porcini is measuring wrong. (Or, if the simulator alone disagrees, its summary is) |
| `fees earned` is 0 while the simulator is trading that pool | Porcini isn't seeing new snapshots: check `localhost:3000/health` |
| Profit keeps falling while fees rise | The token's price is falling faster than fees come in. That's the strategy's risk, and worth a look |
| `backtest` says "kept everything as ADA" | No pool was worth it at that time. Normal in the first minutes (not enough history) or with little trading |

---

## Glossary

| Term | Meaning |
|---|---|
| ADA / lovelace | Cardano's currency. 1 ADA = 1,000,000 lovelace (code always uses lovelace) |
| Devnet | A private blockchain on your own computer with free fake ADA. Wipe it any time |
| UTxO | Cardano keeps money as separate "lumps" at addresses, not as account balances |
| Validator / smart contract | Code on the chain that says yes/no to spending what it holds |
| Order / batcher | On Minswap you don't trade with the pool directly: you leave an *order*, and a *batcher* fills many at once |
| Slippage | How much worse than expected you'll accept, e.g. 1% |
| Growth index | Value of one LP token. It only goes up from fees, so its growth = LP earnings |
| APY | Yearly return if the recent rate continued |
| Vault share | Your slice of the whole vault, like a fund unit |
| Performance fee | Our 10% of the earnings. We only charge when a position is sold for more than it cost; a loss has to be recovered first |
| Settle | The manager values the vault and fills the waiting deposits and withdrawals at that price |
| NAV | Net asset value: what the whole vault is worth in ADA. Divided by the shares, it's the price of a share |
