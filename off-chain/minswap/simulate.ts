// Devnet trading simulator (spec/devnet-simulation.md): random trader wallets
// swap on one or more Minswap pools, and the devnet batcher fills their orders.
//
//   npx tsx minswap/simulate.ts <command> …     (from off-chain/; or `just minswap-simulate …`)
//
// Commands:
//   run [options]      run in the foreground until the limit, Ctrl-C or SIGTERM;
//                      then stop placing orders, let the batcher drain, cancel what
//                      is left of this run's orders and print a summary
//   run --plan         print 20 trades drawn against the live pool; builds nothing
//   start [options]    the same run as a background service (--forever unless a
//                      limit is given); output to deployed/devnet/simulator/service.log
//   stop               stop the service (it drains and prints its summary to the log)
//   status             whether the service runs, and its counters
//   logs [-f]          the service's log (-f follows it)
//
// Options:
//   --token TKNi[,TKNj…]  the pools are ADA/TKNi, … (default TKN0); each order is for one at random
//   --minutes M | --orders N | --forever     when to stop (default: 5 minutes)
//   --rate R              orders per minute on all pools together, a Poisson process (default 20)
//   --chain K             unconfirmed orders one trader may have in flight (default 3)
//   --batch-every S       seconds between the batcher's looks at the pool (default 2)
//   --max-per-batch N     orders in one batch at most (default 10; halved if a batch won't build)
//   --cancel-after MIN    a trader cancels its order still pending after MIN minutes (default 5)
//   --seed S              the trade draws' seed (default: fresh)
//   --no-anchor           a pure random walk instead of leaning back to the starting price
//   --trend up|down       push the price one way: 9 trades in 10 buy the token, or sell it
//
// The traders are accounts 5 to 19 with the holdings `just minswap-traders
// distribute` gave them (deployed/devnet/traders.json); the batcher is account
// 1. Devnet only: every order and batch is submitted.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Address, Assets, KeyHash, ScriptHash, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import { argParser, setupMinswap } from "./cli-common.js";
import { loadTraderRecord, newSeed, seededRandom, TRADER_RECORD } from "./devnet-traders.js";
import {
  batchTimeApproximation,
  DEFAULT_MAX_BATCHER_FEE,
  DEFAULT_OUTPUT_ADA,
  isLive,
  planSwap,
} from "./liquidity.js";
import { fetchReferenceScripts } from "./network.js";
import { ADA, lpAssetName, unitOf } from "./pool.js";
import { loadLedger, loadTokenConfig, TOKEN_LEDGER } from "./test-tokens.js";
import {
  DEFAULT_TRADE_RULES,
  drawTrade,
  eventsOf,
  nextArrivalMs,
  poolGrowth,
  selectFillable,
  spotPrice,
  summarise,
  type Holdings,
  type SimEvent,
} from "./trade-sim.js";
import {
  batchValidity,
  buildBatchTx,
  buildCancelOrdersTx,
  buildOrderTx,
  decodeOrders,
  findGlobalSetting,
  findPool,
  orderAddressFor,
  walletKeyHash,
  type OrderUtxo,
  type PoolUtxo,
} from "./txs.js";

const COMMANDS = ["run", "start", "stop", "status", "logs"] as const;
type Command = (typeof COMMANDS)[number];

const rawArgs = process.argv.slice(2);
const argv = [...rawArgs];
const { flag, has } = argParser(argv);
const planOnly = has("plan");
const serviceChild = has("service"); // set by `start` on the child it spawns
const forever = has("forever");
const noAnchor = has("no-anchor");
const follow = (() => {
  const i = argv.indexOf("-f");
  if (i >= 0) argv.splice(i, 1);
  return i >= 0;
})();
const trendArg = flag("trend");
const tokenArg = flag("token") ?? "TKN0";
const minutesArg = flag("minutes");
const ordersArg = flag("orders");
const rateArg = flag("rate") ?? "20";
const chainArg = flag("chain") ?? "3";
const batchEveryArg = flag("batch-every") ?? "2";
const maxPerBatchArg = flag("max-per-batch") ?? "10";
const cancelAfterArg = flag("cancel-after") ?? "5";
const seedArg = flag("seed");
const [command, ...extra] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/simulate.ts run [--token TKNi[,TKNj…]] [--minutes M | --orders N | --forever] [--rate R] [--chain K]\n" +
      "                                   [--batch-every S] [--max-per-batch N] [--cancel-after MIN] [--seed S] [--no-anchor | --trend up|down] [--plan]\n" +
      "       npx tsx minswap/simulate.ts start [the run options]\n" +
      "       npx tsx minswap/simulate.ts stop | status | logs [-f]",
  );
  process.exit(1);
}
if (!COMMANDS.includes(command as Command)) usage(command ? `unknown command "${command}"` : undefined);
if (extra.length > 0) usage(`unknown arguments: ${extra.join(" ")}`);
const trend: "up" | "down" | undefined = trendArg === undefined || trendArg === "up" || trendArg === "down" ? trendArg : usage("--trend is up or down");
if (trend && noAnchor) usage("give at most one of --trend and --no-anchor");
if ([minutesArg, ordersArg, forever || undefined].filter((x) => x !== undefined).length > 1) {
  usage("give at most one of --minutes, --orders and --forever");
}

const num = (name: string, s: string, integer = false) => {
  const v = Number(s);
  if (!Number.isFinite(v) || v <= 0 || (integer && !Number.isInteger(v))) usage(`--${name} must be a positive ${integer ? "whole " : ""}number`);
  return v;
};
const rate = num("rate", rateArg);
const chainDepth = num("chain", chainArg, true);
const batchEveryMs = num("batch-every", batchEveryArg) * 1000;
let maxPerBatch = num("max-per-batch", maxPerBatchArg, true);
const cancelAfterMs = num("cancel-after", cancelAfterArg) * 60_000;
const orderLimit = ordersArg !== undefined ? num("orders", ordersArg, true) : undefined;
const minutes = minutesArg !== undefined ? num("minutes", minutesArg) : orderLimit !== undefined || forever ? undefined : 5;

// ---------- the service's files ----------

const SIM_DIR = fileURLToPath(new URL("./deployed/devnet/simulator/", import.meta.url));
const SERVICE_FILE = SIM_DIR + "service.json";
const STATUS_FILE = SIM_DIR + "status.json";
const SERVICE_LOG = SIM_DIR + "service.log";
// Windows can't deliver SIGTERM (process.kill ends the process at once, with no
// drain and no summary), so there `stop` drops this file and the service polls it.
const STOP_FILE = SIM_DIR + "stop.request";
const OFF_CHAIN = fileURLToPath(new URL("..", import.meta.url));

type ServiceRecord = { pid: number; startedAt: string; args: string[]; log: string };
const readService = (): ServiceRecord | undefined =>
  existsSync(SERVICE_FILE) ? (JSON.parse(readFileSync(SERVICE_FILE, "utf-8")) as ServiceRecord) : undefined;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const runningService = () => {
  const s = readService();
  return s && alive(s.pid) ? s : undefined;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- start / stop / status / logs ----------

async function start() {
  const running = runningService();
  if (running) usage(`the simulator already runs (pid ${running.pid}, since ${running.startedAt}): stop it first`);
  if (planOnly) usage("--plan is for run");
  mkdirSync(SIM_DIR, { recursive: true });
  const args = rawArgs.slice(1);
  if (minutesArg === undefined && ordersArg === undefined && !forever) args.push("--forever");
  rmSync(STOP_FILE, { force: true });
  const fd = openSync(SERVICE_LOG, "a");
  appendFileSync(SERVICE_LOG, `\n=== start ${new Date().toISOString()} ${args.join(" ")}\n`);
  const child = spawn(process.execPath, ["--import", "tsx", "minswap/simulate.ts", "run", "--service", ...args], {
    cwd: OFF_CHAIN,
    detached: true,
    windowsHide: true, // otherwise Windows opens an empty console window for it
    stdio: ["ignore", fd, fd],
    env: process.env,
  });
  child.unref();
  const rec: ServiceRecord = { pid: child.pid!, startedAt: new Date().toISOString(), args, log: SERVICE_LOG };
  writeFileSync(SERVICE_FILE, JSON.stringify(rec, null, 2) + "\n");
  await sleep(3_000);
  if (!alive(rec.pid)) {
    console.error(`the simulator stopped at once; see ${SERVICE_LOG}`);
    process.exit(1);
  }
  console.log(`simulator started: pid ${rec.pid}, ${args.join(" ")}`);
  console.log(`log      ${SERVICE_LOG}`);
  console.log(`status   just -f off-chain/Justfile minswap-simulate status`);
  console.log(`stop     just -f off-chain/Justfile minswap-simulate stop`);
}

async function stop() {
  const s = readService();
  if (!s || !alive(s.pid)) {
    console.log("the simulator isn't running");
    if (s) rmSync(SERVICE_FILE);
    return;
  }
  if (process.platform === "win32") writeFileSync(STOP_FILE, new Date().toISOString() + "\n");
  else process.kill(s.pid, "SIGTERM");
  process.stdout.write(`stopping pid ${s.pid} (it drains its orders first)… `);
  const deadline = Date.now() + 300_000;
  while (alive(s.pid) && Date.now() < deadline) await sleep(1_000);
  if (alive(s.pid)) {
    console.log(`still running after 5 minutes; kill it with: kill ${s.pid}`);
    process.exit(1);
  }
  console.log("stopped");
  rmSync(SERVICE_FILE);
  const tail = readFileSync(SERVICE_LOG, "utf-8").split("\n");
  const i = tail.lastIndexOf("=== summary");
  if (i >= 0) console.log(tail.slice(i).join("\n"));
}

function status() {
  const s = readService();
  if (!s) return console.log("the simulator isn't running (no service record)");
  const up = alive(s.pid);
  console.log(`service  ${up ? "running" : "not running"} (pid ${s.pid}, started ${s.startedAt}, ${s.args.join(" ")})`);
  if (existsSync(STATUS_FILE)) console.log(readFileSync(STATUS_FILE, "utf-8").trimEnd());
}

function logs() {
  if (!existsSync(SERVICE_LOG)) return console.log("no service log yet");
  spawn("tail", follow ? ["-n", "40", "-f", SERVICE_LOG] : ["-n", "40", SERVICE_LOG], { stdio: "inherit" });
}

// ---------- run ----------

async function run() {
  const service = runningService();
  if (service && !(serviceChild && service.pid === process.pid)) {
    usage(`the simulator service runs (pid ${service.pid}); stop it before a foreground run, as both would use the batcher`);
  }

  const { network, d, loaded, read, walletFor, networkId, horizonMs } = await setupMinswap(usage);
  if (network !== "devnet") usage(`the simulator runs on the devnet only (this is ${network}): it submits every order and batch`);

  const config = loadTokenConfig();
  const labels = tokenArg.split(",");
  if (new Set(labels).size !== labels.length) usage("--token has the same token twice");

  const record = loadTraderRecord();
  if (!record) usage(`no trader record (${TRADER_RECORD}): run \`just -f off-chain/Justfile minswap-traders distribute --submit\` first`);

  /** One pool that the traders use. */
  type Market = {
    label: string;
    tokenUnit: string;
    lpName: string;
    lpUnit: string;
    /** As the batcher last left it. */
    pool: PoolUtxo;
    /** The price when the run started. */
    anchor: number;
  };
  const markets: Market[] = [];
  for (const label of labels) {
    const spec = config.tokens.find((t) => t.label === label);
    if (!spec) usage(`no test token ${label} (devnet-tokens.json has ${config.tokens.map((t) => t.label).join(", ")})`);
    const policyId = loadLedger()?.tokens[String(spec.index)]?.policyId;
    if (!policyId) usage(`${label} isn't minted on this devnet (${TOKEN_LEDGER})`);
    const token = { policyId, tokenName: "" };
    const lpName = lpAssetName(ADA, token);
    const pool = await findPool(read, d, lpName);
    if (!pool) usage(`no ADA/${label} pool on this devnet`);
    markets.push({ label, tokenUnit: unitOf(token), lpName, lpUnit: d.hashes.authenPolicyId + lpName, pool, anchor: spotPrice(pool.view) });
  }
  const several = markets.length > 1;
  const names = markets.map((m) => `ADA/${m.label}`).join(", ");
  const seed = seedArg ?? newSeed();
  const rng = seededRandom(seed);
  const rules = { ...DEFAULT_TRADE_RULES, ...(noAnchor ? { anchorStrength: 0 } : {}), trend };
  const leaning = noAnchor ? " (no anchor)" : trend ? ` (the price goes ${trend})` : "";

  type TraderState = {
    account: number;
    client: ReturnType<typeof walletFor>;
    address: string;
    keyHash: string;
    /** The wallet's UTxOs as its own chained transactions left them; undefined: read from the chain. */
    utxos: readonly UTxO.UTxO[] | undefined;
    /** Where its orders wait: the order script with its stake key. */
    orderAddress: ReturnType<typeof orderAddressFor>;
    /** Its order transactions submitted and not yet confirmed. */
    inFlight: Set<string>;
    busy: boolean;
  };
  const traders: TraderState[] = await Promise.all(
    record.traders.map(async (t) => {
      const client = walletFor(t.account);
      const addr = await client.address();
      return {
        account: t.account,
        client,
        address: Address.toBech32(addr),
        keyHash: KeyHash.toHex(walletKeyHash(addr)),
        orderAddress: orderAddressFor(d, addr),
        utxos: undefined,
        inFlight: new Set<string>(),
        busy: false,
      };
    }),
  );
  const byKey = new Map(traders.map((t) => [t.keyHash, t]));
  /** One draw more only if there is a choice, so that a seed still gives the same trades on one pool. */
  const pickMarket = () => (several ? markets[Math.floor(rng() * markets.length)]! : markets[0]!);
  const holdings = (utxos: readonly UTxO.UTxO[], tokenUnit: string): Holdings => {
    let lovelace = 0n;
    let tokens = 0n;
    for (const u of utxos) {
      lovelace += Assets.getByUnit(u.assets, "lovelace");
      tokens += Assets.getByUnit(u.assets, tokenUnit);
    }
    return { lovelace, token: tokens };
  };
  const price = (m: Market) => spotPrice(m.pool.view);
  const fmtPrice = (p: number) => p.toPrecision(6);

  if (planOnly) {
    for (const m of markets) console.log(`pool      ADA/${m.label}, price ${fmtPrice(m.anchor)} lovelace per unit (anchor)`);
    console.log(`seed      ${seed}${leaning}\n`);
    const held = new Map<number, readonly UTxO.UTxO[]>();
    for (const t of traders) held.set(t.account, await t.client.getWalletUtxos());
    for (let i = 0; i < 20; i++) {
      const t = traders[Math.floor(rng() * traders.length)]!;
      const m = pickMarket();
      const trade = drawTrade(rng, holdings(held.get(t.account)!, m.tokenUnit), m.pool.view, m.anchor, rules);
      const at = (nextArrivalMs(rng, rate) / 1000).toFixed(1);
      if (!trade) {
        console.log(`  +${at.padStart(5)} s  account ${t.account}: can't afford a trade`);
        continue;
      }
      const what = trade.aToB ? `buy  ${several ? `${m.label} ` : ""}with ${trade.amountIn} lovelace` : `sell ${trade.amountIn} ${m.label}`;
      console.log(`  +${at.padStart(5)} s  account ${String(t.account).padEnd(2)} ${what.padEnd(36)} ≈ ${trade.adaValue.toFixed(1)} ADA, slippage ${Number(trade.slippageBps) / 100}%`);
    }
    console.log("\nplan only: nothing was built or submitted.");
    return;
  }

  // The batcher: account 1, which the GlobalSetting must list.
  const batcher = walletFor(1);
  const gs = await findGlobalSetting(read, d);
  const batcherKey = KeyHash.toHex(walletKeyHash(await batcher.address()));
  const batcherIndex = gs.batchers.findIndex((b) => b.type === "Signature" && b.hash === batcherKey);
  if (batcherIndex < 0) usage(`account 1 (${batcherKey}) is not a batcher in this deployment's GlobalSetting`);
  const refScripts = await fetchReferenceScripts(read, loaded, ["pool", "order", "poolBatching"] as const);

  // ---------- events ----------
  mkdirSync(SIM_DIR, { recursive: true });
  const runId = new Date().toISOString().replace(/[:.]/g, "-");
  const eventLog = `${SIM_DIR}${runId}.jsonl`;
  const events: SimEvent[] = [];
  /** This run's orders: ref → when placed and by whom. */
  const placed = new Map<string, { at: number; account: number }>();
  const settled = new Set<string>();
  let failures = 0;
  let stopReason = "";
  const emit = (e: SimEvent) => {
    events.push(e);
    appendFileSync(eventLog, JSON.stringify(e) + "\n");
    const t = new Date(e.at).toISOString().slice(11, 19);
    const on = several && "token" in e ? ` ${e.token!.padEnd(5)}` : "";
    switch (e.type) {
      case "order":
        console.log(`${t} order  ${on} account ${String(e.account).padEnd(2)} ${e.aToB ? "buy " : "sell"} ≈ ${e.adaValue.toFixed(1).padStart(7)} ADA  ${e.ref}  (in flight ${e.inFlight})`);
        break;
      case "batch":
        console.log(`${t} batch  ${on} ${e.orders.length} order(s)${e.skipped ? `, ${e.skipped} left pending` : ""}  ${e.tx}  price ${fmtPrice(e.price)}`);
        break;
      case "cancel":
        console.log(`${t} cancel  account ${e.account}: ${e.orders.length} order(s)  ${e.tx}`);
        break;
      case "error":
        console.log(`${t} error   ${e.who}: ${e.message.split("\n")[0]}`);
        break;
      default:
        console.log(`${t} ${e.type}${on}`);
    }
  };
  const fail = (who: string, err: unknown) => {
    emit({ type: "error", at: Date.now(), who, message: (err as Error)?.message ?? String(err) });
    if (++failures >= 10 && !stopReason) stopReason = "10 failures in a row";
  };

  for (const m of markets) {
    emit({ type: "start", at: Date.now(), token: m.label, seed, pool: m.lpName, price: m.anchor, growth: String(poolGrowth(m.pool.view)) });
  }
  console.log(
    `simulating on ${names}: ${rate} orders/min, ${traders.length} traders (accounts ${traders[0]!.account}–${traders[traders.length - 1]!.account}), ` +
      `chain ${chainDepth}, batch every ${batchEveryMs / 1000} s, ` +
      (minutes !== undefined ? `${minutes} min` : orderLimit !== undefined ? `${orderLimit} orders` : "until stopped") +
      `\nseed ${seed}${leaning}; events in ${eventLog}`,
  );

  let placing = true;
  const startedAt = Date.now();
  const stopPlacing = (reason: string) => {
    if (!placing) return;
    placing = false;
    if (!stopReason) stopReason = reason;
    console.log(`\nstopping (${reason}): no new orders; the batcher drains what is pending`);
  };
  let interrupts = 0;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (++interrupts > 1) {
        console.log("stopping now, without draining");
        process.exit(130);
      }
      stopPlacing(sig === "SIGINT" ? "interrupted" : "SIGTERM");
    });
  }
  if (serviceChild) {
    setInterval(() => {
      if (!existsSync(STOP_FILE)) return;
      rmSync(STOP_FILE, { force: true });
      stopPlacing("stop requested");
    }, 1_000).unref();
  }

  // ---------- traders ----------
  async function placeOrder(t: TraderState) {
    t.busy = true;
    try {
      if (!t.utxos) t.utxos = await t.client.getWalletUtxos();
      const m = pickMarket();
      const trade = drawTrade(rng, holdings(t.utxos, m.tokenUnit), m.pool.view, m.anchor, rules);
      if (!trade) return;
      const plan = planSwap(m.pool.view, trade.aToB, trade.amountIn, {
        slippageBps: trade.slippageBps,
        maxBatcherFee: DEFAULT_MAX_BATCHER_FEE,
        outputAda: DEFAULT_OUTPUT_ADA,
      });
      const built = await buildOrderTx(
        t.client,
        d,
        {
          lpAsset: m.pool.view.lpAsset,
          step: {
            type: "SwapExactIn",
            aToB: trade.aToB,
            amount: { type: "Specific", amountIn: plan.amountIn },
            minimumReceive: plan.minimumReceive,
            killable: false,
          },
          maxBatcherFee: DEFAULT_MAX_BATCHER_FEE,
          value: plan.orderValue,
        },
        undefined,
        { availableUtxos: t.utxos },
      );
      const chain = built.chainResult!();
      const hash = TransactionHash.toHex(await built.signAndSubmit());
      // What the wallet holds once this lands: the rest, and its change (not the order).
      t.utxos = chain.available.filter((u) => Address.toBech32(u.address) === t.address);
      t.inFlight.add(hash);
      const ref = `${hash}#0`;
      placed.set(ref, { at: Date.now(), account: t.account });
      failures = 0;
      emit({
        type: "order",
        at: Date.now(),
        token: m.label,
        account: t.account,
        ref,
        aToB: trade.aToB,
        amountIn: String(trade.amountIn),
        minimumReceive: String(plan.minimumReceive),
        adaValue: trade.adaValue,
        inFlight: t.inFlight.size,
      });
      read
        .awaitTx(TransactionHash.fromHex(hash), 1_000, 180_000)
        .catch((err) => {
          t.utxos = undefined;
          fail(`account ${t.account} order ${hash}`, err);
        })
        .finally(() => {
          t.inFlight.delete(hash);
          // Nothing of its own in flight: read the wallet from the chain again next time.
          if (t.inFlight.size === 0 && !t.busy) t.utxos = undefined;
        });
      if (orderLimit !== undefined && placed.size >= orderLimit) stopPlacing(`${orderLimit} orders placed`);
    } catch (err) {
      t.utxos = undefined;
      fail(`account ${t.account}`, err);
    } finally {
      t.busy = false;
    }
  }

  async function traderLoop() {
    const deadline = minutes !== undefined ? startedAt + minutes * 60_000 : Infinity;
    while (placing) {
      await sleep(nextArrivalMs(rng, rate));
      if (!placing) break;
      if (Date.now() >= deadline) {
        stopPlacing(`${minutes} min elapsed`);
        break;
      }
      if (stopReason) {
        stopPlacing(stopReason);
        break;
      }
      const free = traders.filter((t) => !t.busy && t.inFlight.size < chainDepth);
      if (free.length === 0) continue; // every trader is waiting: this arrival is lost
      void placeOrder(free[Math.floor(rng() * free.length)]!);
    }
  }

  // ---------- batcher ----------
  const refOf = (o: OrderUtxo) => `${TransactionHash.toHex(o.utxo.transactionId)}#${o.utxo.index}`;

  /**
   * Every order under the order script's payment credential, as a mainnet
   * batcher finds them through its indexer. The devnet's indexer answers that
   * query with nothing, so the traders' own order addresses are read as well,
   * and the one without a stake key, where the vault's orders wait.
   */
  async function pendingOrders(): Promise<OrderUtxo[]> {
    const lists = await Promise.all([
      read.getUtxos(ScriptHash.fromHex(d.hashes.orderHash)).catch(() => [] as UTxO.UTxO[]),
      read.getUtxos(Address.fromBech32(d.addresses.order)),
      ...traders.map((t) => read.getUtxos(t.orderAddress)),
    ]);
    const utxos = [...new Map(lists.flat().map((u) => [`${TransactionHash.toHex(u.transactionId)}#${u.index}`, u])).values()];
    const { from, to } = batchValidity(BigInt(Date.now()), horizonMs);
    const batchTime = batchTimeApproximation(from, to);
    return decodeOrders(d, utxos)
      .filter((o) => ["SwapExactIn", "Deposit", "Withdraw", "ZapOut"].includes(o.datum.step.type))
      .filter((o) => isLive(o.datum, batchTime))
      .sort((x, y) => (refOf(x) < refOf(y) ? -1 : 1));
  }

  /**
   * Orders on the pools that this run doesn't trade on, which only the vault and users of the CLIs place while this
   * runs: Minswap's batcher would fill them too. An order that fails is left for `cancel`.
   */
  async function batchElsewhere(orders: OrderUtxo[]) {
    for (const name of new Set(orders.map((o) => o.datum.lpAsset.tokenName))) {
      const label = `batcher, pool ${name.slice(0, 8)}…`;
      try {
        const other = await findPool(read, d, name);
        if (!other) continue;
        const { from, to } = batchValidity(BigInt(Date.now()), horizonMs);
        const { kept } = selectFillable(other, orders.filter((o) => o.datum.lpAsset.tokenName === name), batchTimeApproximation(from, to), maxPerBatch);
        if (kept.length === 0) continue;
        const { built } = await buildBatchTx(batcher, d, { refScripts, globalSetting: gs.utxo, batcherIndex, networkId, horizonMs }, other, kept);
        const hash = await built.signAndSubmit();
        await read.awaitTx(hash, 1_000, 180_000);
        console.log(`${new Date().toISOString().slice(11, 19)} batch   ${kept.length} order(s) on another pool, ${name.slice(0, 8)}…  ${TransactionHash.toHex(hash)}`);
      } catch (err) {
        console.log(`${label}: ${(err as Error).message.split("\n")[0]}`);
      }
    }
  }

  async function batchOnce(m: Market, orders: OrderUtxo[]): Promise<void> {
    const { from, to } = batchValidity(BigInt(Date.now()), horizonMs);
    const { kept, skipped } = selectFillable(m.pool, orders, batchTimeApproximation(from, to), maxPerBatch);
    if (kept.length === 0) return;
    let built;
    try {
      ({ built } = await buildBatchTx(
        batcher,
        d,
        { refScripts, globalSetting: gs.utxo, batcherIndex, networkId, horizonMs },
        m.pool,
        kept,
      ));
    } catch (err) {
      if (kept.length > 1) {
        maxPerBatch = Math.max(1, Math.floor(kept.length / 2));
        fail("batcher", new Error(`a batch of ${kept.length} won't build (${(err as Error).message.split("\n")[0]}); now at most ${maxPerBatch}`));
        return;
      }
      throw err;
    }
    const fee = (await built.toTransaction()).body.fee;
    const hash = await built.signAndSubmit();
    await read.awaitTx(hash, 1_000, 180_000);
    m.pool = (await findPool(read, d, m.lpName)) ?? m.pool;
    for (const o of kept) settled.add(refOf(o));
    failures = 0;
    emit({
      type: "batch",
      at: Date.now(),
      token: m.label,
      tx: TransactionHash.toHex(hash),
      orders: kept.map(refOf),
      skipped: skipped.length,
      price: price(m),
      fee: String(fee),
    });
  }

  /** Cancel a trader's pending orders (those it has nothing in flight for). */
  async function cancelFor(t: TraderState, orders: OrderUtxo[]) {
    t.busy = true;
    try {
      const built = await buildCancelOrdersTx(t.client, refScripts, orders);
      const hash = await built.signAndSubmit();
      await read.awaitTx(hash, 1_000, 180_000);
      for (const o of orders) settled.add(refOf(o));
      t.utxos = undefined;
      emit({ type: "cancel", at: Date.now(), account: t.account, tx: TransactionHash.toHex(hash), orders: orders.map(refOf) });
    } catch (err) {
      fail(`account ${t.account} cancel`, err);
    } finally {
      t.busy = false;
    }
  }

  /** This run's orders still pending among `orders`, older than `ageMs`, by trader. */
  function staleByTrader(orders: OrderUtxo[], ageMs: number) {
    const out = new Map<TraderState, OrderUtxo[]>();
    for (const o of orders) {
      const p = placed.get(refOf(o));
      if (!p || Date.now() - p.at < ageMs) continue;
      if (o.datum.canceller.type !== "Signature") continue;
      const t = byKey.get(o.datum.canceller.hash);
      if (!t || t.busy || t.inFlight.size > 0) continue;
      out.set(t, [...(out.get(t) ?? []), o]);
    }
    return out;
  }

  const summaryOf = (m: Market, at: number) => summarise(eventsOf(events, m.label), { at, price: price(m), growth: poolGrowth(m.pool.view) });
  /** All pools together. A price and the fees earned only mean something for one of them. */
  const totals = (at: number) => {
    const { priceStart, priceEnd, growth, ...rest } = summarise(events, { at, price: 0, growth: 0n });
    return rest;
  };

  const writeStatus = () => {
    const at = Date.now();
    const s = several
      ? { ...totals(at), pools: Object.fromEntries(markets.map((m) => [m.label, summaryOf(m, at)])) }
      : { ...summaryOf(markets[0]!, at), errors: totals(at).errors };
    writeFileSync(
      STATUS_FILE,
      JSON.stringify({ pid: process.pid, updatedAt: new Date().toISOString(), placing, maxPerBatch, eventLog, ...s }, null, 2) + "\n",
    );
  };

  async function batcherLoop() {
    let drainUntil = Infinity;
    let lastStatus = 0;
    for (;;) {
      await sleep(batchEveryMs);
      if (Date.now() - lastStatus > 10_000) {
        writeStatus();
        lastStatus = Date.now();
      }
      if (!placing && drainUntil === Infinity) drainUntil = Date.now() + 60_000;
      let orders: OrderUtxo[];
      try {
        const all = await pendingOrders();
        const ours = new Set(markets.map((m) => m.lpUnit));
        orders = all.filter((o) => ours.has(unitOf(o.datum.lpAsset)));
        let failed = false;
        for (const m of markets) {
          try {
            await batchOnce(m, orders.filter((o) => unitOf(o.datum.lpAsset) === m.lpUnit));
          } catch (err) {
            fail(several ? `batcher, ADA/${m.label}` : "batcher", err);
            // Something else may have used the pool: the next batch needs it as it is now
            m.pool = (await findPool(read, d, m.lpName)) ?? m.pool;
            failed = true;
          }
        }
        if (failed) {
          if (stopReason && placing) stopPlacing(stopReason);
          if (Date.now() <= drainUntil) continue;
        }
        await batchElsewhere(all.filter((o) => !ours.has(unitOf(o.datum.lpAsset))));
      } catch (err) {
        fail("batcher", err);
        if (stopReason && placing) stopPlacing(stopReason);
        // The chain is gone, so there's nothing left to drain
        if (Date.now() > drainUntil) return;
        continue;
      }
      if (placing) {
        for (const [t, os] of staleByTrader(orders.filter((o) => !settled.has(refOf(o))), cancelAfterMs)) void cancelFor(t, os);
        continue;
      }
      // Draining: done when none of this run's orders is in flight or fillable, or after a minute.
      const inFlight = traders.some((t) => t.inFlight.size > 0 || t.busy);
      const mine = (await pendingOrders().catch(() => orders)).filter((o) => placed.has(refOf(o)));
      const fillable = markets.some((m) => selectFillable(m.pool, mine.filter((o) => unitOf(o.datum.lpAsset) === m.lpUnit), BigInt(Date.now()), 1).kept.length > 0);
      if ((!inFlight && !fillable) || Date.now() > drainUntil) {
        // What is left can't be filled at today's price: its owners cancel it.
        const left = staleByTrader(mine, 0);
        await Promise.all([...left].map(([t, os]) => cancelFor(t, os)));
        return;
      }
    }
  }

  await Promise.all([traderLoop(), batcherLoop()]);

  const endedAt = Date.now();
  for (const m of markets) {
    emit({ type: "stop", at: endedAt, token: m.label, reason: stopReason, price: price(m), growth: String(poolGrowth(m.pool.view)) });
  }
  writeStatus();
  const s = totals(endedAt);
  const pct = (x: number) => `${(x * 100).toFixed(4)}%`;
  console.log("\n=== summary");
  console.log(`ran        ${s.seconds.toFixed(0)} s (${stopReason})`);
  console.log(`orders     ${s.ordersPlaced} placed (${s.buys} buys, ${s.sells} sells, ≈ ${s.volumeAda.toFixed(0)} ADA), ${s.ordersFilled} filled, ${s.ordersCancelled} cancelled`);
  console.log(`batches    ${s.batches}, ${s.ordersPerBatch.toFixed(2)} orders each`);
  if (s.fillSeconds) console.log(`fill time  median ${s.fillSeconds.median.toFixed(1)} s, p90 ${s.fillSeconds.p90.toFixed(1)} s (order submitted → batch confirmed)`);
  for (const m of markets) {
    const p = summaryOf(m, endedAt);
    if (several) console.log(`ADA/${m.label}: ${p.ordersPlaced} orders ≈ ${p.volumeAda.toFixed(0)} ADA, ${p.ordersFilled} filled, ${p.ordersCancelled} cancelled, in ${p.batches} batches`);
    console.log(`price      ${fmtPrice(p.priceStart)} → ${fmtPrice(p.priceEnd)} lovelace per ${m.label} unit (${pct(p.priceEnd / p.priceStart - 1)})`);
    console.log(`LP growth  ${pct(p.growth)} (growth index: fees earned by LPs)`);
  }
  console.log(`errors     ${s.errors}`);
  console.log(`events     ${eventLog}`);
  if (stopReason === "10 failures in a row") process.exitCode = 1;
}

const commands: Record<Command, () => unknown> = { run, start, stop, status, logs };
await commands[command as Command]();
