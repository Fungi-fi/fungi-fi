# fungi-fi / Porcini: where we are and how to run it


## 1. How this makes money, in plain words

- **A DEX** (decentralised exchange, e.g. Minswap) lets people swap one crypto token for another. It has no company in the middle, only smart contracts.
- **A liquidity pool** is a pot holding two tokens, e.g. ADA and NIGHT. Traders swap against the pot.
- **Liquidity providers (LPs)** are the people who put tokens into the pot. In return they get **LP tokens**, a receipt for their share of the pot.
- **Fees:** every swap pays a fee (0.3% here). The fee stays in the pot, so each LP token slowly becomes worth more. That's the LP's income.
- **Porcini's job:** do this for people automatically.
  - Watch every pool.
  - Put the money where it earns the most fees *after* costs and risks.
  - Move it when that changes.
  - Return it when the user withdraws.
- **We earn** a small cut of the *profit* (plus maybe tiny deposit/withdraw fees). We never take a cut of the money itself.

**The risks to understand before we use our own ADA:**

| Risk | What it means |
|---|---|
| **Impermanent loss** | If one token's price moves a lot against the other, an LP ends up with more of the token that fell. You can end up worth less than if you'd just held the tokens. Fees have to outweigh this. |
| **Costs per move** | Every Minswap order costs up to **2 ADA** for the batcher, plus a ~0.3 ADA network fee. (The other 2 ADA you send with an order comes back.) Moving money between pools takes 2 orders: out, then in. On small amounts, constant moving eats the profit. |
| **Price impact** | A big deposit into a small pool moves its price against you. |
| **Smart-contract risk** | A bug in the vault contract could lose funds. That's why the real vault gets a spec, tests and a review before any real money goes in. |

---

## 2. Command sheet: run his setup locally

Use **Git Bash** (the commands use Unix syntax). You need **two terminals** (three once Porcini runs). Make sure the folder is on the `porcini` branch: `git -C ~/alwaystrue_hackathon/fungi-fi branch --show-current`.

### Install once

| Tool | Check it's there | Install |
|---|---|---|
| Node.js 22.5 or newer | `node --version` | nodejs.org |
| just | `just --version` | `winget install Casey.Just` |
| Aiken | `aiken --version` | aiken-lang.org |
| Docker Desktop | `docker ps` (Docker must be running) | docker.com |
| Yaci DevKit (Docker version) | `ls ~/yaci-devkit` (the zip may add a `yaci-devkit-0.12.0` folder inside; that's fine) | Download the zip from https://github.com/bloxbean/yaci-devkit/releases and unzip it to `~/yaci-devkit` |

The npm version of Yaci DevKit (`npm install -g @bloxbean/yaci-devkit`) is what Rhys uses, but it only works on Mac and Linux. On Windows it fails with `Unsupported platform: win32`, so use the Docker version.

### Set up the project once

None of these exist yet on this machine.

```bash
cd ~/alwaystrue_hackathon/fungi-fi

# 1. Minswap's own contracts (git doesn't download them for you)
rmdir vendor/minswap-dex-v2
git clone https://github.com/minswap/minswap-dex-v2 vendor/minswap-dex-v2
git -C vendor/minswap-dex-v2 checkout c3293ad

# 2. The wallet secret. This is Yaci's public test phrase: fine locally, NEVER for real money
echo 'MNEMONIC=test test test test test test test test test test test test test test test test test test test test test test test sauce' > off-chain/.env.local

# 3. Compile our contracts (writes blueprint/plutus.json)
just build-on-chain
```

### Every time: terminal 1, start the local blockchain

Start Docker Desktop first. Then:

```bash
cd ~/alwaystrue_hackathon/fungi-fi
just -f devnet/Justfile dev-docker
```

This writes the connection details into `.env` and opens the Yaci shell. In the shell:

- On a fresh chain (first time, or after a full reset), type `create-node -o --start`.
- On later days, type `start`.

Wait until blocks are being produced, then leave it running. To check it's up: `curl http://localhost:8080/api/v1/epochs/latest` should return JSON.

To stop it: type `exit` in the shell, then run `just -f devnet/Justfile stop-docker`.

(On Mac/Linux, Rhys runs `just -f devnet/Justfile dev`, then `yaci-devkit` → `devnet` → `start`. It's the same chain on the same ports.)

### Once per fresh chain: terminal 2, deploy everything

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
just minswap wallets          # gives the deployment wallets ADA from the faucet
just minswap all              # deploys Minswap, mints test tokens, creates the 11 pools
just minswap-traders distribute                    # dry run: prints a seed
just minswap-traders distribute --seed <SEED> --submit   # hands tokens to the 15 trader wallets
```

Each step remembers what it did, so re-running is safe.

### Run the trading simulator (like his test)

From `~/alwaystrue_hackathon/fungi-fi/off-chain`. `minswap-simulate` always needs a command word (`run`, `start`, `status`, `logs`, `stop`). On its own it only prints its usage.

```bash
just minswap-simulate run --minutes 3     # in the foreground; prints his summary at the end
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

### Wallets (all from the one phrase above)

| Account | Who |
|---|---|
| 0 | admin: deploys Minswap, sets fees |
| 1 | batcher: fills everyone's orders. Never trade from it |
| 2 | holds the published contracts. Never spend from it |
| 3 | liquidity provider: minted the tokens, created the pools |
| 4 | **fungi-fi's own wallet**. Pays the fees for the placeholder contract |
| 5–19 | the 15 simulated traders |

### If something breaks

| You see | Do this |
|---|---|
| `Minswap's plutus.json is missing` | Redo setup step 1 |
| `Missing configuration: MNEMONIC` | Redo setup step 2 (the file must be `off-chain/.env.local`) |
| `blueprint/plutus.json is missing` | `just build-on-chain` from the project root |
| `INDEXER_URL is not set` | Terminal 1 isn't running |
| Weird errors after wiping the chain | The tools remember the old chain: `rm -rf off-chain/minswap/deployed/devnet`, then rerun "deploy everything" |
| `trader account N already holds …` | Tokens were already handed out on this chain. That's fine |
| `minswap-simulate` prints only `usage: …` | Add the command word, e.g. `just minswap-simulate start` |
| `the simulator already runs (pid …)` | It's still going, or still finishing its last orders after `stop`/`--minutes`. Check with `status`, and wait or `stop` it |
| `No Yaci DevKit Docker distribution …` | Unzip the Yaci DevKit zip to `~/yaci-devkit` (a nested `yaci-devkit-<version>` folder is fine), or set `YACI_DEVKIT_HOME` |

---

## 3. Porcini: what we're building

**Who does what:**

| Rhys | Us |
|---|---|
| The **vault contract** (holds users' funds safely on-chain) | Porcini's **brain**: pure, tested calculations, no transactions |
| The **transactions** that move funds in and out of Minswap | |
| The **one-command devnet init** | |

**The brain, piece by piece** (on the `porcini` branch, spec in `spec/porcini.md`):

| Piece | Answers the question |
|---|---|
| `math.ts` | Exactly what Minswap will give back, to the last unit. Copied from the off-chain code, with its tests |
| `quote.ts` | "If I deposit / withdraw / zap out this, what do I get, and what's the worst case after slippage?" |
| `yield.ts` | "How much has each pool actually earned for its LPs lately?" (from Porcini's saved history) |
| `strategy.ts` | "Which pools are worth it after costs and risk? Where should this ADA go? Is moving worth the fees?" Cautious by default: caps per pool, no tiny positions, no moving unless it clearly pays |
| `vault.ts`, `vault-state.ts` | "What is the vault worth, what does it hold, and which users are waiting?" Read from the chain, with the vault contract's own maths |
| `decide.ts` | "What should the vault's manager do now?" Collect, settle, sell for a withdrawal, move, invest, or nothing. See it with `just -f porcini/Justfile report vault` |

**The hand-off:** the brain outputs a list of actions (`deposit` / `withdraw` / `zap-out` + pool + exact amounts). It uses the same field names as Rhys's transaction code, so his code can carry them out directly.

**Status: first version built and committed (`16a1919`, "Porcini initial decision logic").**
- The `porcini` branch has all of `minswap` merged in (merge commit `2c765fb`, no conflicts), so the main folder on `porcini` has both Rhys's Minswap tools and the brain.
- The old second folder, `../fungi-fi-porcini`, is on `master` and has no Porcini code. Don't use it. To remove it: `git worktree remove ../fungi-fi-porcini`.
- 76 tests pass (`just -f porcini/Justfile test`), and the typecheck is clean.

**One thing the numbers taught us already:**
- A vault holding only ADA has to swap about half of a deposit into the other token, and swap it back on exit.
- In a 5.28M-ADA pool, a 30,000 ADA position loses ≈0.58% to fees and price movement over that round trip.
- So the brain refuses small or short-lived positions and only moves money when the gain clearly beats that cost.

### Run Porcini against the devnet

After "deploy everything". Everything runs from the same folder. Porcini finds the deployment record and `.env` there by itself:

```bash
# terminal 2: trading, so pools earn fees (returns straight away; runs in the background)
cd ~/alwaystrue_hackathon/fungi-fi/off-chain && just minswap-simulate start

# terminal 3: Porcini (keeps running; Ctrl+C to stop)
cd ~/alwaystrue_hackathon/fungi-fi
POLL_INTERVAL=30s just -f porcini/Justfile dev   # http://localhost:3000
```

Then, in a browser or with `curl`:

| URL                                                      | Shows                                               |
| -------------------------------------------------------- | --------------------------------------------------- |
| `localhost:3000/pools`                                   | Every pool, latest state                            |
| `localhost:3000/strategies/rank?window=1h`               | Pools ranked by net yield, and why any are left out |
| `localhost:3000/strategies/allocate?ada=10000&window=1h` | Where 10,000 ADA would go, as exact deposit orders  |
| `localhost:3000/pools/<poolId>/yield?window=1h`          | One pool's fee growth, APY and impermanent loss     |

A pool needs an hour of history before the strategy will use it. Until then, `rank` says "history too short".

### Is Porcini working? Three checks, and how to read the numbers

Porcini doesn't move money yet. It only gives advice. So "working" means three separate things, each with its own check. Run them in order: each one relies on the one before.

#### Check 1: are its numbers exact? (5 minutes)

Porcini predicts what Minswap will give you. Compare its prediction with Rhys's tool, which builds the real transaction. Use any ADA pool's id (`just -f porcini/Justfile report pools`) and its token unit (`just minswap-tokens list`):

```bash
curl "localhost:3000/pools/<poolId>/quote/deposit?amountA=1000000000"              # Porcini: 1,000 ADA in
just minswap-liquidity deposit ada 1000000000 <policyId>.<nameHex> 0 --account 4 --dry-run   # Rhys's tool, same deposit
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
cd ~/alwaystrue_hackathon/fungi-fi
just -f porcini/Justfile report backtest --ada 100000 --since 1h
```

**b) A real deposit (the final truth).** Do what Porcini advises with the protocol wallet (account 4, 10,000 ADA), then track it:

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
curl "localhost:3000/strategies/allocate?ada=5000&window=1h"   # what Porcini advises
just minswap-liquidity deposit ada <amount> <token> 0 --account 4   # do it (one-sided ADA)
just minswap-liquidity batch ada <token>                            # fill it (the simulator's batcher may already have)
just minswap-liquidity position ada <token> --account 4             # note "LP held" and the time
# … let the simulator run for a few hours …
cd ~/alwaystrue_hackathon/fungi-fi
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
- **"Not yet" early on is normal and correct.** Getting in and out costs ≈0.6% up front, and fees pay it back over time. The question is whether `break-even` is reasonable: Porcini only invests if it expects to break even well within 30 days.
- **Fees are what show Porcini's skill. Price effect is luck.** If the verdict says "in profit only because the token's price moved", the profit came from the token going up, not from Porcini.
- **How fast fees come depends on trading.** Rhys's 3-minute test grew the pool 0.0008%, about 0.24 ADA per 3 minutes on 30,000 ADA. At that pace, break-even takes about a day and a half of simulator time. In a 3-minute run the verdict will always be "not yet". To see profit sooner, leave the simulator running (`minswap-simulate start`) or raise its `--rate`.

#### Red flags (tell me or Rhys)

| You see | It means |
|---|---|
| Check 1: the LP numbers differ | Porcini's math doesn't match Minswap's: a bug |
| Check 2: Porcini's growth is far off (e.g. 2×) from the other two | Porcini is measuring wrong. (Or, if the simulator alone disagrees, that's the same question as his fee table) |
| `fees earned` is 0 while the simulator is trading that pool | Porcini isn't seeing new snapshots: check `localhost:3000/health` |
| Profit keeps falling while fees rise | The token's price is falling faster than fees come in. That's the strategy's risk, and worth a look |
| `backtest` says "kept everything as ADA" | No pool was worth it at that time. Normal for the first hour (not enough history) or with little trading |

### Questions for Rhys

1. Your fee table (≈98 ADA in total) vs 0.3% of the 16,221 ADA volume (≈48.7 ADA): which line is off?
2. What will the vault's datum and redeemer look like? The brain's vault math should match them.
3. ~~Who runs the "keeper" that turns the brain's actions into transactions?~~ `just vault keeper` in `off-chain/`. It asks before each transaction; running it unattended comes later.
4. Fee levels: what % of profit, and do we want deposit/withdraw fees at all?
5. Which wallet collects fungi-fi's fees: account 4?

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
| High-water mark | Your best value so far. We only charge on profit above it |
