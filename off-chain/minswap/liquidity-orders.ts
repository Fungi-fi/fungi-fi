// Swap on, add to and remove from Minswap DEX V2 pools from a wallet, on devnet,
// preprod or mainnet.
//
//   npx tsx minswap/liquidity-orders.ts <command> …   (from off-chain/; or `just minswap-liquidity …`)
//
// Commands:
//   pool <assetX> <assetY>
//            show the pool: reserves, LP in circulation, fee
//   swap <assetIn> <amountIn> <assetOut> [order options]
//            place a swap order (SwapExactIn): pay exactly amountIn, receive
//            at least the quote less slippage
//   deposit <assetX> <amountX> <assetY> <amountY> [order options]
//            place a deposit order (either amount may be 0: a one-sided deposit)
//   withdraw <assetX> <assetY> <lpAmount|all> [order options]
//            place a withdraw order for that much of the wallet's LP
//   orders   list the wallet's pending orders
//   cancel <txHash#index>… [--account N] [--submit]
//            cancel the wallet's own orders; the funds come back
//   batch <assetX> <assetY> [<txHash#index>…] [--account N] [--submit]
//            apply pending swap/deposit/withdraw orders to the pool. Only a
//            batcher listed in the deployment's GlobalSetting can do this:
//            on the devnet that is MNEMONIC account 1 (the default here);
//            on preprod and mainnet it is Minswap's batchers.
//
// Order options: [--slippage PCT (default 1)] [--max-batcher-fee LOVELACE
// (default 2000000)] [--output-ada LOVELACE (default 2000000)] [--killable]
// [--account N] [--submit]
//
// On Minswap V2 a swap, deposit or withdraw is an order: the wallet locks funds at
// the order script and a batcher fills it against the pool. On preprod and
// mainnet nothing is submitted without --submit (a dry run prints the plan);
// on the devnet it is submitted.
import {
  Address,
  Assets,
  KeyHash,
  ScriptHash,
  TransactionHash,
  TransactionInput,
  type UTxO,
} from "@evolution-sdk/evolution";

import {
  argParser,
  fmtAsset,
  parseAmount,
  parseAsset,
  parseOutRefArg,
  setupMinswap,
} from "./cli-common.js";
import type { Asset } from "./data.js";
import {
  DEFAULT_MAX_BATCHER_FEE,
  DEFAULT_OUTPUT_ADA,
  planDeposit,
  planSwap,
  planWithdraw,
} from "./liquidity.js";
import { fetchReferenceScripts, type OutRef } from "./network.js";
import { FEE_DENOMINATOR, lpAssetName, sortPair, unitOf } from "./pool.js";
import {
  buildBatchTx,
  buildCancelOrdersTx,
  buildOrderTx,
  decodeOrders,
  findGlobalSetting,
  findPool,
  orderAddressFor,
  walletKeyHash,
  type OrderUtxo,
} from "./txs.js";

// ---------- arguments ----------

const COMMANDS = ["pool", "swap", "deposit", "withdraw", "orders", "cancel", "batch"] as const;

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submitFlag = has("submit");
const killable = has("killable");
const accountArg = flag("account");
const slippageArg = flag("slippage") ?? "1";
const maxBatcherFeeArg = flag("max-batcher-fee");
const outputAdaArg = flag("output-ada");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    [
      "usage: npx tsx minswap/liquidity-orders.ts pool <assetX> <assetY>",
      "       npx tsx minswap/liquidity-orders.ts swap <assetIn> <amountIn> <assetOut> [order options]",
      "       npx tsx minswap/liquidity-orders.ts deposit <assetX> <amountX> <assetY> <amountY> [order options]",
      "       npx tsx minswap/liquidity-orders.ts withdraw <assetX> <assetY> <lpAmount|all> [order options]",
      "       npx tsx minswap/liquidity-orders.ts orders [--account N]",
      "       npx tsx minswap/liquidity-orders.ts cancel <txHash#index>... [--account N] [--submit]",
      "       npx tsx minswap/liquidity-orders.ts batch <assetX> <assetY> [<txHash#index>...] [--account N] [--submit]",
      "order options: [--slippage PCT] [--max-batcher-fee LOVELACE] [--output-ada LOVELACE] [--killable] [--account N] [--submit]",
      "assets: ada, or <policyId>.<tokenNameHex>; amounts in the smallest unit",
    ].join("\n"),
  );
  process.exit(1);
}

if (!command || !(COMMANDS as readonly string[]).includes(command)) usage();

const asset = (s: string | undefined) => (s ? parseAsset(s, usage) : usage());
const amount = (s: string | undefined) => parseAmount(s, usage);

function slippageBps(s: string): bigint {
  if (!/^\d+(\.\d{1,2})?$/.test(s)) usage(`bad --slippage "${s}": a percentage such as 1 or 0.5`);
  const bps = BigInt(Math.round(Number(s) * 100));
  if (bps >= 10_000n) usage("--slippage must be below 100");
  return bps;
}

const orderOpts = () => ({
  slippageBps: slippageBps(slippageArg),
  maxBatcherFee: maxBatcherFeeArg === undefined ? DEFAULT_MAX_BATCHER_FEE : amount(maxBatcherFeeArg),
  outputAda: outputAdaArg === undefined ? DEFAULT_OUTPUT_ADA : amount(outputAdaArg),
});

// ---------- setup ----------

const { network, loaded, d, networkId, read, walletFor } = await setupMinswap(usage);
// The devnet's batcher is account 1 (deploy.ts); everything else defaults to 0.
const account = Number(accountArg ?? (command === "batch" ? "1" : "0"));
const wallet = walletFor(account);

const out = (label: string, value: unknown) => console.log(`${label.padEnd(16)}${value}`);
const ref = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${u.index}`;

/** Sorted pair → the live pool, or exit. */
async function poolFor(x: Asset, y: Asset) {
  const [a, b] = sortPair({ asset: x }, { asset: y });
  const lpName = lpAssetName(a.asset, b.asset);
  const pool = await findPool(read, d, lpName);
  if (!pool) {
    console.error(`no ${fmtAsset(a.asset)} / ${fmtAsset(b.asset)} pool on ${network} (LP ${lpName})`);
    process.exit(1);
  }
  return pool;
}

async function submit(built: { signAndSubmit: () => Promise<TransactionHash.TransactionHash> }, what: string) {
  if (network !== "devnet" && !submitFlag) {
    console.log(`\ndry run: not submitted. Re-run with --submit to ${what} on ${network}.`);
    return undefined;
  }
  const hash = await built.signAndSubmit();
  process.stdout.write(`submitted ${TransactionHash.toHex(hash)}, waiting… `);
  await read.awaitTx(hash, 2_000, 300_000);
  console.log("confirmed");
  return TransactionHash.toHex(hash);
}

// ---------- commands ----------

async function showPool() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const v = pool.view.datum;
  out("network", network);
  out("pool UTxO", ref(pool.utxo));
  out("address", Address.toBech32(pool.utxo.address));
  out("A", `${fmtAsset(v.assetA)}  reserve ${v.reserveA}`);
  out("B", `${fmtAsset(v.assetB)}  reserve ${v.reserveB}`);
  out("LP token", unitOf(pool.view.lpAsset));
  out("LP circulating", v.totalLiquidity);
  out("fee", `${v.baseFeeANumerator}/${FEE_DENOMINATOR} (A), ${v.baseFeeBNumerator}/${FEE_DENOMINATOR} (B)`);
}

async function placeOrder(kind: "swap" | "deposit" | "withdraw") {
  const opts = orderOpts();
  const owner = await wallet.address();
  let pool, step, value, summary: [string, unknown][];

  if (kind === "swap") {
    const [x, ax, y] = rest;
    const assetIn = asset(x);
    const assetOut = asset(y);
    if (unitOf(assetIn) === unitOf(assetOut)) usage("swap two different assets");
    pool = await poolFor(assetIn, assetOut);
    const aToB = unitOf(assetIn) === unitOf(pool.view.datum.assetA);
    const plan = planSwap(pool.view, aToB, amount(ax), opts);
    step = {
      type: "SwapExactIn" as const,
      aToB,
      amount: { type: "Specific" as const, amountIn: plan.amountIn },
      minimumReceive: plan.minimumReceive,
      killable,
    };
    value = plan.orderValue;
    summary = [
      ["pay", `${fmtAsset(assetIn)} ${plan.amountIn}`],
      ["expected", `${fmtAsset(assetOut)} ${plan.expectedOut}`],
      ["minimum", `${fmtAsset(assetOut)} ${plan.minimumReceive} (slippage ${slippageArg}%)`],
      ["trading fee", `${plan.tradingFeeNumerator}/${FEE_DENOMINATOR}`],
      ["price impact", `${Number(plan.priceImpactBps) / 100}% (trading fee included)`],
    ];
    if (pool.view.datum.allowDynamicFee) {
      console.warn(
        "note: this pool allows a dynamic fee: a batcher may add up to 2% on top of the base fee, " +
          "so a non-killable order with a tight --slippage may wait.",
      );
    }
  } else if (kind === "deposit") {
    const [x, ax, y, ay] = rest;
    const [p, q] = sortPair({ asset: asset(x), amount: amount(ax) }, { asset: asset(y), amount: amount(ay) });
    pool = await poolFor(p.asset, q.asset);
    const plan = planDeposit(pool.view, p.amount, q.amount, opts);
    step = {
      type: "Deposit" as const,
      amount: { type: "Specific" as const, amountA: plan.amountA, amountB: plan.amountB },
      minimumLp: plan.minimumLp,
      killable,
    };
    value = plan.orderValue;
    summary = [
      ["deposit A", `${fmtAsset(p.asset)} ${plan.amountA}`],
      ["deposit B", `${fmtAsset(q.asset)} ${plan.amountB}`],
      ["expected LP", plan.expectedLp],
      ["minimum LP", `${plan.minimumLp} (slippage ${slippageArg}%)`],
    ];
  } else {
    const [x, y, lpArg] = rest;
    pool = await poolFor(asset(x), asset(y));
    const lpUnit = unitOf(pool.view.lpAsset);
    let lp: bigint;
    if (lpArg === "all") {
      const utxos = await wallet.getWalletUtxos();
      lp = utxos.reduce((s, u) => s + Assets.getByUnit(u.assets, lpUnit), 0n);
      if (lp === 0n) usage("this wallet holds none of the pool's LP token");
    } else lp = amount(lpArg);
    const plan = planWithdraw(pool.view, lp, opts);
    step = {
      type: "Withdraw" as const,
      amount: { type: "Specific" as const, lp: plan.lp },
      minimumA: plan.minimumA,
      minimumB: plan.minimumB,
      killable,
    };
    value = plan.orderValue;
    const v = pool.view.datum;
    summary = [
      ["withdraw LP", plan.lp],
      ["expected A", `${fmtAsset(v.assetA)} ${plan.expectedA} (minimum ${plan.minimumA})`],
      ["expected B", `${fmtAsset(v.assetB)} ${plan.expectedB} (minimum ${plan.minimumB}, slippage ${slippageArg}%)`],
    ];
  }

  out("network", network);
  out("wallet", `${Address.toBech32(owner)} (account ${account})`);
  out("pool", ref(pool.utxo));
  for (const [k, v] of summary) out(k, v);
  out("max batcher fee", `${opts.maxBatcherFee} lovelace`);
  out("killable", killable ? "yes: refunded if slippage fails" : "no: waits until it can fill, or you cancel it");
  out("order address", Address.toBech32(orderAddressFor(d, owner)));

  const built = await buildOrderTx(wallet, d, {
    lpAsset: pool.view.lpAsset,
    step,
    maxBatcherFee: opts.maxBatcherFee,
    value,
  });
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  const hash = await submit(built, `place the ${kind} order`);
  if (hash) {
    // The order is the first output (payToAddress before change).
    console.log(`order ${hash}#0`);
    if (network === "devnet") console.log(`fill it: just -f off-chain/Justfile minswap-liquidity batch ${rest[0]} ${rest[kind === "withdraw" ? 1 : 2]} ${hash}#0`);
  }
}

/** The wallet's orders: at its own order address, cancellable by its key. */
async function myOrders(): Promise<OrderUtxo[]> {
  const owner = await wallet.address();
  const me = KeyHash.toHex(walletKeyHash(owner));
  const utxos = await read.getUtxos(orderAddressFor(d, owner));
  return decodeOrders(d, utxos).filter((o) => o.datum.canceller.type === "Signature" && o.datum.canceller.hash === me);
}

function describe(o: OrderUtxo) {
  const s = o.datum.step;
  const what =
    s.type === "SwapExactIn"
      ? `swap ${s.amount.type === "Specific" ? s.amount.amountIn : "all"} ${s.aToB ? "A → B" : "B → A"}, min ${s.minimumReceive}`
      : s.type === "Deposit"
      ? s.amount.type === "Specific"
        ? `deposit ${s.amount.amountA} A + ${s.amount.amountB} B, min LP ${s.minimumLp}`
        : `deposit all, min LP ${s.minimumLp}`
      : s.type === "Withdraw"
        ? s.amount.type === "Specific"
          ? `withdraw ${s.amount.lp} LP, min ${s.minimumA} A / ${s.minimumB} B`
          : `withdraw all LP, min ${s.minimumA} A / ${s.minimumB} B`
        : `order step ${s.index}`;
  return `${ref(o.utxo)}  ${what}  (LP ${o.datum.lpAsset.tokenName.slice(0, 12)}…)`;
}

async function listOrders() {
  const orders = await myOrders();
  console.log(`${orders.length} pending order(s) for account ${account} on ${network}`);
  for (const o of orders) console.log(`  ${describe(o)}`);
}

async function fetchOrders(refs: OutRef[]): Promise<OrderUtxo[]> {
  const utxos = await read.getUtxosByOutRef(
    refs.map(
      (r) =>
        new TransactionInput.TransactionInput({
          transactionId: TransactionHash.fromHex(r.txHash),
          index: BigInt(r.outputIndex),
        }),
    ),
  );
  const orders = decodeOrders(d, utxos);
  for (const r of refs) {
    if (!orders.some((o) => ref(o.utxo) === `${r.txHash}#${r.outputIndex}`)) {
      console.error(`${r.txHash}#${r.outputIndex} is not an unspent order`);
      process.exit(1);
    }
  }
  // Keep the order the user gave: it is the processing order for a batch.
  return refs.map((r) => orders.find((o) => ref(o.utxo) === `${r.txHash}#${r.outputIndex}`)!);
}

async function cancel() {
  if (rest.length === 0) usage("name the orders to cancel: <txHash#index>…");
  const orders = await fetchOrders(rest.map((s) => parseOutRefArg(s, usage)));
  const refScripts = await fetchReferenceScripts(read, loaded, ["order"] as const);
  for (const o of orders) console.log(`cancel  ${describe(o)}`);
  const built = await buildCancelOrdersTx(wallet, refScripts, orders);
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(built, "cancel these orders");
}

async function batch() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const lpUnit = unitOf(pool.view.lpAsset);

  let orders: OrderUtxo[];
  if (rest.length > 2) {
    orders = await fetchOrders(rest.slice(2).map((s) => parseOutRefArg(s, usage)));
  } else {
    // Every order for this pool under the order script's payment credential.
    // Needs an indexer that answers credential queries; otherwise name the orders.
    const utxos = await read.getUtxos(ScriptHash.fromHex(d.hashes.orderHash)).catch(() => []);
    orders = decodeOrders(d, utxos)
      .filter((o) => unitOf(o.datum.lpAsset) === lpUnit)
      .filter((o) => ["SwapExactIn", "Deposit", "Withdraw"].includes(o.datum.step.type))
      .sort((x, y) => (ref(x.utxo) < ref(y.utxo) ? -1 : 1));
    if (orders.length === 0) {
      console.error(
        "no swap/deposit/withdraw orders found for this pool by payment credential. If the indexer doesn't " +
          "answer credential queries, name the orders: batch <assetX> <assetY> <txHash#index>…",
      );
      process.exit(1);
    }
  }

  const gs = await findGlobalSetting(read, d);
  const me = KeyHash.toHex(walletKeyHash(await wallet.address()));
  const batcherIndex = gs.batchers.findIndex((b) => b.type === "Signature" && b.hash === me);
  if (batcherIndex < 0) {
    console.error(
      `account ${account} (${me}) is not a batcher in this deployment's GlobalSetting` +
        (network === "devnet" ? "; the devnet's batcher is account 1" : `; on ${network} Minswap's batchers fill orders`),
    );
    process.exit(1);
  }
  const refScripts = await fetchReferenceScripts(read, loaded, ["pool", "order", "poolBatching"] as const);

  const { built, plan } = await buildBatchTx(
    wallet,
    d,
    { refScripts, globalSetting: gs.utxo, batcherIndex, networkId },
    pool,
    orders,
  );
  out("network", network);
  out("pool", ref(pool.utxo));
  for (const r of plan.results) console.log(`${r.applied.outcome.padEnd(8)}${describe(r.order)}`);
  const v = plan.poolOut.datum;
  out("reserves after", `A ${v.reserveA}, B ${v.reserveB}, LP circulating ${v.totalLiquidity}`);
  out("input indexes", plan.inputIndexes.join(","));
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(built, "batch these orders");
}

const run: Record<(typeof COMMANDS)[number], () => Promise<unknown>> = {
  pool: showPool,
  swap: () => placeOrder("swap"),
  deposit: () => placeOrder("deposit"),
  withdraw: () => placeOrder("withdraw"),
  orders: listOrders,
  cancel,
  batch,
};
await run[command as (typeof COMMANDS)[number]]();
