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

## 2. Command sheet: run the whole stack locally

The whole thing runs on your own machine: a private blockchain (the devnet), Minswap and its pools, our vault, simulated traders, Porcini (the brain), the keeper (the manager's hands) and the website.

```
 website (frontend, :3100) ──orders──►  vault's order address  ◄──settle── keeper ◄──advice── Porcini (:3000)
        │                                                          │                          ▲
        └── devnet wallet (account 5 or DEV_ACCOUNT) ──────────────┴──── devnet (:8080) ──────┘ pool snapshots
                                                                         ▲
                                              simulator: 15 traders + batcher trade on the pools
```

Use **Git Bash** for everything (the commands use Unix syntax). All paths below start from `~/alwaystrue_hackathon/fungi-fi`.

### Which branch

Use **`minswap`**: it has the vault, Porcini, the keeper, the website (merged in PR #2) and the Windows devnet (`windows-devnet`, merged in `f61abf4`).

```bash
cd ~/alwaystrue_hackathon/fungi-fi
git switch minswap && git pull
```

Check: `just -f devnet/Justfile --list` should show `dev-docker`. If it doesn't, your copy of `minswap` is older than that merge: `git merge windows-devnet`.

### Install once

| Tool | Check it's there | Install |
|---|---|---|
| Node.js 22.5 or newer | `node --version` | nodejs.org |
| just | `just --version` | `winget install Casey.Just` |
| Aiken | `aiken --version` | aiken-lang.org |
| Docker Desktop | `docker ps` (Docker must be running) | docker.com |
| Yaci DevKit (Docker version) | `ls ~/yaci-devkit` (a nested `yaci-devkit-0.12.0` folder inside is fine) | Download the zip from https://github.com/bloxbean/yaci-devkit/releases and unzip it to `~/yaci-devkit` (or set `YACI_DEVKIT_HOME`) |

The npm version of Yaci DevKit (`npm install -g @bloxbean/yaci-devkit`) is what Rhys uses, but it only works on Mac and Linux. On Windows it fails with `Unsupported platform: win32`, so use the Docker version.

Each component installs its own npm packages the first time you run one of its `just` commands.

### Set up the project once

```bash
cd ~/alwaystrue_hackathon/fungi-fi

# 1. Minswap's own contracts (git doesn't download them for you)
rmdir vendor/minswap-dex-v2 2>/dev/null
git clone https://github.com/minswap/minswap-dex-v2 vendor/minswap-dex-v2
git -C vendor/minswap-dex-v2 checkout c3293ad

# 2. The wallet secret. This is Yaci's public test phrase: fine locally, NEVER for real money
echo 'MNEMONIC=test test test test test test test test test test test test test test test test test test test test test test test sauce' > off-chain/.env.local

# 3. Compile our contracts (writes blueprint/plutus.json)
just build-on-chain
```

Optional, for the website: `cp frontend/.env.example frontend/.env.local`. Every value in it is optional (see [The website](#terminal-5-the-website)).

### Mac/Linux shortcut: everything at once

`just -f devnet/Justfile full` makes a **new** devnet and runs it all from one command: it funds the wallets, deploys Minswap and the pools, hands out tokens, deploys the vault, then runs Porcini, the keeper (`--yes`) and the simulator. Ctrl-C stops all of it, and the chain is gone then. Start the website next to it (terminal 5 below). See `devnet/README.md`, "Everything at once".

It needs the npm `yaci-devkit`, so **it doesn't work on Windows**: there, follow the terminals below.

### The terminals at a glance

| Terminal | Runs | Started with | Needed for |
|---|---|---|---|
| 1 | the devnet | `just -f devnet/Justfile dev-docker` | everything |
| 2 | one-off commands, and the simulator (in the background) | `cd off-chain` | setup, trading, batching |
| 3 | Porcini | `just -f porcini/Justfile dev` | the vault's live value, the keeper's decisions |
| 4 | the keeper | `cd off-chain && just vault keeper` | filling users' deposits and withdrawals |
| 5 | the website | `just -f frontend/Justfile dev` | http://localhost:3100 |

| Port | What |
|---|---|
| 8080 | Yaci Store: the devnet's Blockfrost-style API (`INDEXER_URL`) |
| 10000 | Yaci's admin API: genesis and the faucet (`YACI_ADMIN_URL`) |
| 3000 | Porcini |
| 3100 | the website |
| 3001 | the devnet's Cardano node (node-to-node). Taken: that's why the website isn't on it |
| 5173 | Yaci Viewer: a block explorer for the devnet, in your browser |

### Terminal 1: start the local blockchain (every time)

Start Docker Desktop first. Then:

```bash
cd ~/alwaystrue_hackathon/fungi-fi
just -f devnet/Justfile dev-docker
```

This writes the connection details (`INDEXER_URL`, `YACI_ADMIN_URL`) into `.env` and opens the Yaci shell. In the shell:

- On a fresh chain (first time, or after a full reset), type `create-node -o --start`.
- On later days, type `start`.

Wait until blocks are being produced, then leave it running. To check it's up: `curl http://localhost:8080/api/v1/epochs/latest` should return JSON.

Every other component finds the devnet through `.env`. You never copy URLs around.

To stop it: type `exit` in the shell, then `just -f devnet/Justfile stop-docker` (this also blanks the URLs in `.env`, so the website then falls back to preprod).

(On Mac/Linux, Rhys runs `just -f devnet/Justfile dev`, then `yaci-devkit` → `devnet` → `start`. It's the same chain on the same ports.)

### Terminal 2: deploy everything (once per fresh chain)

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
just minswap wallets                                     # gives the deployment wallets ADA from the faucet
just minswap all                                         # deploys Minswap, mints test tokens, creates the 11 pools
just minswap-traders distribute                          # dry run: prints a seed
just minswap-traders distribute --seed <SEED> --submit   # hands tokens to the 15 trader wallets
just vault setup                                         # the vault on ADA/TKN0 and ADA/TKN1, with 1,000 ADA
just vault status                                        # check: params, NAV, shares, nothing in flight
```

- `vault setup` writes `off-chain/minswap/deployed/devnet/vault.json`. Porcini and the website read it to find the vault.
- Each step remembers what it did, so re-running is safe.
- After rebuilding the contracts (`just build-on-chain`), run `just vault setup` again: it upgrades the vault in place, or makes a new one if it has to (see `spec/vault.md`, "On the devnet").

Optional, to watch the vault work once end to end before adding the website: `just vault flow` runs every operation once (deposit, settle, zap in, batch, collect, withdraw…), with checks.

### Terminal 2: the trading simulator (so pools earn fees)

Pools only earn fees when people trade, and Porcini only invests in pools with at least an hour of trading history. So start the simulator early and leave it running.

`minswap-simulate` always needs a command word (`run`, `start`, `status`, `logs`, `stop`). On its own it only prints its usage.

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
just minswap-simulate start               # in the background, until you stop it; returns the prompt
just minswap-simulate status              # running? how many orders so far
just minswap-simulate logs -f             # watch trades live (Ctrl+C stops watching, not the simulator)
just minswap-simulate stop                # finishes pending orders, then prints the summary (can take a minute)
just minswap-simulate run --minutes 3     # or: in the foreground, with a summary at the end
```

- It trades on ADA/TKN0 by default (`--token TKN1` for the vault's other pool), with traders 5–19 and the batcher (account 1).
- `start` runs invisibly: no window, and its output goes to `off-chain/minswap/deployed/devnet/simulator/service.log`.
- The simulator and the vault both use the pools and the batcher. If a vault command fails because "an input is gone", run it again, or stop the simulator for a moment.

### Terminal 3: Porcini (the brain)

```bash
cd ~/alwaystrue_hackathon/fungi-fi
POLL_INTERVAL=30s just -f porcini/Justfile dev   # http://localhost:3000; waits for the devnet first
```

Check it: `curl localhost:3000/health`, and `curl localhost:3000/vault` (the vault's NAV, holdings and waiting orders). Or, in plain text: `just -f porcini/Justfile report vault` says what the manager should do now. More URLs and checks are in [section 3](#3-porcini-what-were-building).

Porcini is optional for the website: without it, the site shows the vault's value at the latest settle. But the keeper needs it.

### Terminal 4: the keeper (the manager's hands)

Deposits and withdrawals from the website are **orders**. Nothing happens to them until the vault's manager runs `settle`. The keeper does that, and the rest of the manager's job (investing, collecting, cancelling stuck orders), as Porcini decides:

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
just vault keeper                 # options: --porcini http://127.0.0.1:3000 --every 15
```

- It shows each transaction (amounts, fees, users' orders) and **asks before sending it**: `y` sends, `n` skips it for 5 minutes, `q` or Ctrl-C quits. If a price is too old, publishing a new one is its own question: answer `y`.
- **Unattended:** `just vault keeper --yes` agrees to everything Porcini decides, and prints what it sent. Devnet only: that's how website orders get filled without you at the keyboard.
- It signs as account 4 (manager, admin and oracle on the devnet).
- When it says **`wait`**, the vault has orders on Minswap. While the simulator runs, its batcher fills them for you, as Minswap's batchers would on a real network. With the simulator stopped, fill them yourself in terminal 2:

  ```bash
  just vault batch
  ```

- **Without the keeper**, do the manager's steps by hand in terminal 2: `just vault prices`, then `just vault settle` fills every waiting order.

### Terminal 5: the website

```bash
cd ~/alwaystrue_hackathon/fungi-fi
just -f frontend/Justfile dev      # http://localhost:3100
```

- The header badge should say **Local devnet**. It does whenever `INDEXER_URL` is set in `.env`; otherwise the site uses preprod.
- Browser wallets (Lace, Eternl) can't reach a local chain. So on the devnet the wallet menu offers **Devnet wallet**: the server signs for account 5 of the `MNEMONIC` in `off-chain/.env.local`, the same user as `just vault deposit`. It's refused on any other network.
- **While the simulator runs, use another account for the website.** The simulator trades from accounts 5–19, and two programs spending from the same wallet clash. Put this in `frontend/.env.local`, then restart the website:

  ```bash
  DEV_ACCOUNT=20
  ```

  (and add `--account 20` to the vault CLI's user commands, e.g. `just vault deposit 50 --account 20`, if you want them to act as the same user).

| `frontend/.env.local` | Default | What |
|---|---|---|
| `DEV_ACCOUNT` | `5` | Which account the devnet wallet uses |
| `DEV_MNEMONIC` | `MNEMONIC` from `off-chain/.env.local` | Its phrase. Never a real one |
| `PORCINI_URL` | `http://127.0.0.1:3000` | For the vault's live value |

### A user's journey, end to end

With terminals 1–5 running:

1. Open http://localhost:3100, open the wallet menu, choose **Devnet wallet**.
2. In the wallet menu, **Get 1,000 ADA from the devnet faucet**. The balance shows in the header after a few seconds.
3. **Deposit** 100 ADA, then **Place deposit order**. It shows under *Your waiting orders*. It locks 103 ADA: 1 ADA is the manager's fee, and 2 ADA come back with your shares.
4. In the keeper (terminal 4), answer `y` to the **settle** (or run `just vault settle` in terminal 2). Within about 10 s the order disappears and *Your position* shows your shares and what they're worth.
5. **Withdraw** an ADA value (or **Withdraw all**), and settle again: the ADA comes back to the wallet.
6. Place an order and **Cancel** it before a settle: everything comes back, less the network fee.

Cross-check from the manager's side: `just vault status` (terminal 2) and `curl localhost:3000/vault`.

### Optional: try things by hand

```bash
cd ~/alwaystrue_hackathon/fungi-fi/off-chain
just vault deposit 100                   # a user (account 5) places a deposit order
just vault withdraw all                  # … or a withdrawal of all its shares
just vault cancel-order                  # … or cancels its orders
just vault send zap-in TKN0 200          # the manager invests 200 ADA in ADA/TKN0; then `just vault batch`, `just vault collect`
just minswap-user-flow --plan            # what a full Minswap user journey would do (prints only)
just minswap-user-flow                   # do it for real with trader wallet 5
just minswap-traders balances            # who holds what
just minswap-tokens list                 # the test tokens and their IDs
just minswap-liquidity pool ada <policyId>.<nameHex>   # one pool's balances and fees
```

The vault's full command list is at the top of `off-chain/vault/cli.ts` and in `spec/vault.md`.

### Wallets (all from the one phrase above)

| Account | Who |
|---|---|
| 0 | Minswap admin: deploys Minswap, sets fees |
| 1 | batcher: fills everyone's Minswap orders (the simulator's and `vault batch`). Never trade from it |
| 2 | holds Minswap's published contracts. Never spend from it |
| 3 | liquidity provider: minted the tokens, created the pools |
| 4 | **fungi-fi**: the vault's manager, admin, treasury and price oracle (the keeper signs as it) |
| 5 | the vault CLI's user, the website's devnet wallet by default, and a simulated trader |
| 5–19 | the 15 simulated traders |
| 20+ | free: use one for the website while the simulator runs (`DEV_ACCOUNT=20`) |

### Start again from a fresh chain

`create-node -o` wipes the chain. `start`, `exit` and `stop-docker` keep it. After a wipe, the tools still remember the old chain in `off-chain/minswap/deployed/devnet/` and trust those records, so steps get skipped and later ones fail (e.g. `the liquidity provider holds 0 TKN0`).

To tell whether the records belong to this chain, look up Minswap's first transaction. `404` means they're from an old chain:

```bash
cd ~/alwaystrue_hackathon/fungi-fi
curl -s -o /dev/null -w "%{http_code}\n" localhost:8080/api/v1/txs/$(node -p "require('./off-chain/minswap/deployed/devnet/state.json').initTx")
```

Then clear them:

```bash
cd ~/alwaystrue_hackathon/fungi-fi
just -f off-chain/Justfile minswap-simulate stop 2>/dev/null
rm -rf off-chain/minswap/deployed/devnet       # Minswap, traders, simulator and vault.json (or mv it aside to keep a copy)
rm -f porcini/porcini.sqlite*                  # Porcini's pool history from the old chain
```

Then redo "deploy everything", and restart Porcini. The website needs no reset: reload the page.

### If something breaks

| You see | Do this |
|---|---|
| `Minswap's plutus.json is missing` | Redo setup step 1 |
| `Missing configuration: MNEMONIC` | Redo setup step 2 (the file must be `off-chain/.env.local`) |
| `blueprint/plutus.json is missing` | `just build-on-chain` from the project root |
| `INDEXER_URL is not set` | Terminal 1 isn't running |
| `just dev-docker`: "Justfile does not contain recipe" | Your `minswap` predates the Windows merge: see [Which branch](#which-branch) |
| Weird errors after wiping the chain | See [Start again from a fresh chain](#start-again-from-a-fresh-chain) |
| `the liquidity provider holds 0 TKN0` (or any TKNn), or `every test token is already minted` / `params.json already exists` on a new chain | The records are from a wiped chain: see [Start again from a fresh chain](#start-again-from-a-fresh-chain) |
| `just minswap all` stopped partway | Run it again: each step checks the chain and skips what's done |
| `trader account N already holds …` | Tokens were already handed out on this chain. That's fine |
| `minswap-simulate` prints only `usage: …` | Add the command word, e.g. `just minswap-simulate start` |
| `the simulator already runs (pid …)` | It's still going, or still finishing its last orders after `stop`/`--minutes`. Check with `status`, and wait or `stop` it |
| `No Yaci DevKit Docker distribution …` | Unzip the Yaci DevKit zip to `~/yaci-devkit` (a nested `yaci-devkit-<version>` folder is fine), or set `YACI_DEVKIT_HOME` |
| `the vault isn't on this chain: run its setup first` | `just vault setup` (terminal 2) |
| A vault command: an input is gone / `BadInputsUTxO` | Someone else (usually the simulator) used the pool or wallet first. Run it again |
| `… price is … s old, over the limit` | `just vault prices`, then retry (the keeper offers this itself) |
| Keeper: `wait` for a long time | Nothing is filling the vault's Minswap orders: start the simulator, or run `just vault batch`. After 10 minutes it proposes `cancel` instead |
| Keeper can't reach Porcini | Start terminal 3, or pass `--porcini http://127.0.0.1:3000` |
| Website: "Can't reach the chain" | Terminal 1 isn't running, or not producing blocks yet |
| Website: header says *Preprod testnet* | `.env` has no `INDEXER_URL`: start the devnet with `dev-docker`, then reload |
| Website: "There's no vault on this devnet yet" | `just vault setup`, then reload |
| Website: "vault.json names a vault that isn't on this chain" | The chain was wiped: see [Start again from a fresh chain](#start-again-from-a-fresh-chain) |
| Website: no *Devnet wallet* in the menu | `off-chain/.env.local` has no `MNEMONIC` (or set `DEV_MNEMONIC` in `frontend/.env.local`) |
| Website: "Valued at the latest settle. Porcini isn't running." | Start terminal 3 for the live value. Everything else works without it |
| Website: an order stays under *Your waiting orders* | Nobody has settled yet: say `y` to the keeper's settle, or `just vault settle` |
| Website: deposits fail with "Your wallet hasn't caught up…" while the simulator runs | The website's account is also a trader: set `DEV_ACCOUNT=20` (see [Terminal 5](#terminal-5-the-website)) |
| Port 3000 or 3100 already in use | Another Porcini or website is still running: stop it (Ctrl+C in its terminal) |
| Website: `EADDRINUSE … :::3001` | Your checkout predates the move to port 3100 (the devnet's node holds 3001): pull, or run `npx next dev -p 3100` in `frontend/` |

---

## 3. Porcini: what we're building

**Who does what:**

| Rhys | Us |
|---|---|
| The **vault contract** (holds users' funds safely on-chain) | Porcini's **brain**: pure, tested calculations, no transactions |
| The **transactions** that move funds in and out of Minswap | |
| The **one-command devnet init** | |

**The brain, piece by piece** (in `porcini/src/`, spec in `spec/porcini.md`):

| Piece | Answers the question |
|---|---|
| `math.ts` | Exactly what Minswap will give back, to the last unit. Copied from the off-chain code, with its tests |
| `quote.ts` | "If I deposit / withdraw / zap out this, what do I get, and what's the worst case after slippage?" |
| `yield.ts` | "How much has each pool actually earned for its LPs lately?" (from Porcini's saved history) |
| `strategy.ts` | "Which pools are worth it after costs and risk? Where should this ADA go? Is moving worth the fees?" Cautious by default: caps per pool, no tiny positions, no moving unless it clearly pays |
| `vault.ts`, `vault-state.ts` | "What is the vault worth, what does it hold, and which users are waiting?" Read from the chain, with the vault contract's own maths |
| `decide.ts` | "What should the vault's manager do now?" Collect, settle, sell for a withdrawal, move, invest, or nothing. See it with `just -f porcini/Justfile report vault` |

**The hand-off:** the brain outputs a list of actions (`deposit` / `withdraw` / `zap-out` + pool + exact amounts). It uses the same field names as Rhys's transaction code, so his code can carry them out directly.

**Status:**
- Everything is on the `minswap` branch: Rhys's Minswap tools and vault, the brain, the keeper (`just vault keeper`, which carries out the brain's decisions), the website (`frontend/`, merged in PR #2), and the Windows devnet (`windows-devnet`).
- The old second folder, `../fungi-fi-porcini`, is on `master` (only the initial commit). Don't use it. To remove it: `git worktree remove ../fungi-fi-porcini`.
- Its tests: `just -f porcini/Justfile test`.

**One thing the numbers taught us already:**
- A vault holding only ADA has to swap about half of a deposit into the other token, and swap it back on exit.
- In a 5.28M-ADA pool, a 30,000 ADA position loses ≈0.58% to fees and price movement over that round trip.
- So the brain refuses small or short-lived positions and only moves money when the gain clearly beats that cost.

### Run Porcini against the devnet

This is terminals 2 and 3 of the [command sheet](#the-terminals-at-a-glance), on their own: what you need to test the brain without the vault's keeper or the website. Start them after "deploy everything". Porcini finds the deployment record, `vault.json` and `.env` by itself:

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
| NAV | Net asset value: what the whole vault is worth in ADA. Shares are bought and sold at it |
| Vault order | A user's deposit or withdrawal, waiting at the vault's order address until it's filled or cancelled |
| Settle | The manager's transaction that values the vault and fills every waiting order at that NAV |
| Keeper | `just vault keeper`: carries out what Porcini decides (settle, invest, collect…), asking before each transaction, or agreeing to all of them with `--yes` |
| Devnet wallet | The website's wallet on the devnet only: the server signs with the test phrase, since browser wallets can't reach a local chain |
| High-water mark | Your best value so far. We only charge on profit above it |
