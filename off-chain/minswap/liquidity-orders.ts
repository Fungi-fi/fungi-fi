// Swap on, add to and remove from Minswap DEX V2 pools from a wallet, on devnet,
// preprod or mainnet.
//
//   npx tsx minswap/liquidity-orders.ts <command> …   (from off-chain/; or `just minswap-liquidity …`)
//
// Commands:
//   pool <assetX> <assetY>
//            show the pool: reserves (datum and value), LP in circulation,
//            fees, the protocol's unwithdrawn cut and the growth index
//   position <assetX> <assetY> [--account N] [--save FILE] [--since FILE]
//            the wallet's LP in the pool and what it is worth now; --save
//            writes a reading of the pool, --since reports the fee yield
//            since such a reading (spec/minswap-lp-fees.md)
//   swap <assetIn> <amountIn> <assetOut> [order options]
//            place a swap order (SwapExactIn): pay exactly amountIn, receive
//            at least the quote less slippage
//   deposit <assetX> <amountX> <assetY> <amountY> [order options]
//            place a deposit order (either amount may be 0: a one-sided deposit)
//   withdraw <assetX> <assetY> <lpAmount|all> [order options]
//            place a withdraw order for that much of the wallet's LP
//   zap-out <assetX> <assetY> <lpAmount|all> <assetOut> [order options]
//            place a zap-out order: hand LP back and receive only assetOut
//            (one of the pool's two assets)
//   orders   list the wallet's pending orders
//   cancel <txHash#index>… [--account N] [--submit]
//            cancel the wallet's own orders; the funds come back
//   cancel-expired [<txHash#index>…] [--account N] [--submit]
//            return expired orders to their owners; anyone may, keeping up to
//            each order's max tip. With no orders named: the wallet's own.
//   batch <assetX> <assetY> [<txHash#index>…] [--vol-fee N] [--account N] [--submit]
//            apply pending swap/deposit/withdraw/zap-out orders to the pool.
//            Only a batcher listed in the deployment's GlobalSetting can do
//            this: on the devnet that is MNEMONIC account 1 (the default
//            here); on preprod and mainnet it is Minswap's batchers.
//            --vol-fee N sends Some(N) as the batch's vol fee (counts only if
//            the pool allows a dynamic fee); without it, None, which is what
//            Minswap's mainnet batcher sends (calibration).
//
// Order options: [--slippage PCT (default 1)] [--max-batcher-fee LOVELACE
// (default 2000000)] [--output-ada LOVELACE (default 2000000)] [--killable]
// [--expires-in MINUTES [--max-tip LOVELACE (default 0)]] [--account N] [--submit]
//
// A script as the owner (spec/minswap-script-owner.md): --script makes
// fungi-fi's txValidator (blueprint/plutus.json) the owner of swap, deposit,
// withdraw, zap-out, orders, cancel, cancel-expired and position. The order is
// funded from the script's UTxOs, cancellable by the script (OAMSpendScript)
// and pays back to the script; the fungi-fi protocol wallet (account 4) builds,
// signs and pays the fee (no --account). --receiver-datum none|hash|inline (default none) is
// the datum the script receives its results with (the datum is Constr 0 [],
// or --datum-cbor HEX); hash and inline datums are recorded in
// minswap/deployed/<network>/datums.json, where batch and cancel-expired find
// the full datum for an InlineDatum receiver. See also script-wallet.ts.
//
// --dry-run builds and prints without submitting, on any network.
//
// On Minswap V2 a swap, deposit, withdraw or zap-out is an order: the wallet locks funds at
// the order script and a batcher fills it against the pool. On preprod and
// mainnet nothing is submitted without --submit (a dry run prints the plan);
// on the devnet it is submitted.
import { readFileSync, writeFileSync } from "node:fs";

import {
  Address,
  Assets,
  Data,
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
import { decodePoolDatum, poolDatum, type Asset, type OrderExpiry, type OrderStep } from "./data.js";
import {
  batchTimeApproximation,
  DEFAULT_MAX_BATCHER_FEE,
  DEFAULT_OUTPUT_ADA,
  isLive,
  planDeposit,
  planSwap,
  planWithdraw,
  planZapOut,
  type Value,
} from "./liquidity.js";
import {
  annualise,
  circulatingLp,
  feeGrowth,
  GROWTH_SCALE,
  growthIndex,
  lpPosition,
  protocolFeeBalance,
} from "./fees.js";
import { fetchReferenceScripts, type OutRef } from "./network.js";
import {
  DATUM_MODES,
  datumStorePath,
  DEFAULT_RECEIVER_DATUM,
  extraOrderDatum,
  loadDatumStore,
  loadTxValidator,
  protocolAccount,
  recordDatums,
  scriptOwner,
  storeResolver,
  type DatumMode,
  type ScriptOwner,
} from "./script-owner.js";
import { FEE_DENOMINATOR, lpAssetName, sortPair, unitOf } from "./pool.js";
import {
  batchValidity,
  buildBatchTx,
  buildCancelExpiredOrdersTx,
  buildCancelOrdersTx,
  buildOrderTx,
  cancellableBy,
  decodeOrders,
  findGlobalSetting,
  findPool,
  orderAddressFor,
  walletKeyHash,
  type OrderUtxo,
  type OwnerFunds,
} from "./txs.js";

// ---------- arguments ----------

const COMMANDS = ["pool", "position", "swap", "deposit", "withdraw", "zap-out", "orders", "cancel", "cancel-expired", "batch"] as const;

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submitFlag = has("submit");
const killable = has("killable");
const accountArg = flag("account");
const slippageArg = flag("slippage") ?? "1";
const maxBatcherFeeArg = flag("max-batcher-fee");
const outputAdaArg = flag("output-ada");
const expiresInArg = flag("expires-in");
const maxTipArg = flag("max-tip");
const volFeeArg = flag("vol-fee");
const saveArg = flag("save");
const sinceArg = flag("since");
const scriptFlag = has("script");
const receiverDatumArg = flag("receiver-datum");
const datumCborArg = flag("datum-cbor");
const dryRun = has("dry-run");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    [
      "usage: npx tsx minswap/liquidity-orders.ts pool <assetX> <assetY>",
      "       npx tsx minswap/liquidity-orders.ts position <assetX> <assetY> [--account N] [--save FILE] [--since FILE]",
      "       npx tsx minswap/liquidity-orders.ts swap <assetIn> <amountIn> <assetOut> [order options]",
      "       npx tsx minswap/liquidity-orders.ts deposit <assetX> <amountX> <assetY> <amountY> [order options]",
      "       npx tsx minswap/liquidity-orders.ts withdraw <assetX> <assetY> <lpAmount|all> [order options]",
      "       npx tsx minswap/liquidity-orders.ts zap-out <assetX> <assetY> <lpAmount|all> <assetOut> [order options]",
      "       npx tsx minswap/liquidity-orders.ts orders [--account N]",
      "       npx tsx minswap/liquidity-orders.ts cancel <txHash#index>... [--account N] [--submit]",
      "       npx tsx minswap/liquidity-orders.ts cancel-expired [<txHash#index>...] [--account N] [--submit]",
      "       npx tsx minswap/liquidity-orders.ts batch <assetX> <assetY> [<txHash#index>...] [--vol-fee N] [--account N] [--submit]",
      "order options: [--slippage PCT] [--max-batcher-fee LOVELACE] [--output-ada LOVELACE] [--killable]",
      "               [--expires-in MINUTES [--max-tip LOVELACE]] [--account N] [--submit]",
      "               [--script [--receiver-datum none|hash|inline] [--datum-cbor HEX]] [--dry-run]",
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

/** --expires-in MINUTES [--max-tip LOVELACE] → the order's expiry, or none. */
function orderExpiry(): OrderExpiry | undefined {
  if (expiresInArg === undefined) {
    if (maxTipArg !== undefined) usage("--max-tip only applies with --expires-in");
    return undefined;
  }
  if (!/^\d+$/.test(expiresInArg) || BigInt(expiresInArg) === 0n) usage(`bad --expires-in "${expiresInArg}": whole minutes, at least 1`);
  return {
    time: BigInt(Date.now()) + BigInt(expiresInArg) * 60_000n,
    maxTip: maxTipArg === undefined ? 0n : amount(maxTipArg),
  };
}

const fmtTime = (ms: bigint) => new Date(Number(ms)).toISOString();

const SCRIPT_COMMANDS = ["position", "swap", "deposit", "withdraw", "zap-out", "orders", "cancel", "cancel-expired"];
if (scriptFlag && !SCRIPT_COMMANDS.includes(command!)) usage(`--script applies to ${SCRIPT_COMMANDS.join(", ")}`);
if (!scriptFlag && (receiverDatumArg !== undefined || datumCborArg !== undefined)) {
  usage("--receiver-datum and --datum-cbor apply with --script (a key receiver's datum is never checked)");
}
const receiverMode = (receiverDatumArg ?? "none") as DatumMode;
if (!DATUM_MODES.includes(receiverMode)) usage(`bad --receiver-datum "${receiverDatumArg}": none, hash or inline`);
if (datumCborArg !== undefined && receiverMode === "none") usage("--datum-cbor needs --receiver-datum hash or inline");
let receiverDatum: Data.Data = DEFAULT_RECEIVER_DATUM;
if (datumCborArg !== undefined) {
  try {
    receiverDatum = Data.fromCBORHex(datumCborArg);
  } catch {
    usage(`bad --datum-cbor "${datumCborArg}": not Plutus data CBOR`);
  }
}

// ---------- setup ----------

const { network, loaded, d, networkId, read, walletFor, horizonMs } = await setupMinswap(usage);
// The devnet's batcher is account 1 (deploy.ts); everything else defaults to 0.
// With --script, the fungi-fi protocol wallet always signs and pays the fees.
if (scriptFlag && accountArg !== undefined) {
  usage(`no --account with --script: the fungi-fi protocol wallet (account ${protocolAccount()}) signs and pays the fees`);
}
const account = scriptFlag ? protocolAccount() : Number(accountArg ?? (command === "batch" ? "1" : "0"));
const wallet = walletFor(account);

// The datum store: full datums by hash (script-owner.ts).
const datumPath = datumStorePath(network);
const datums = () => storeResolver(loadDatumStore(datumPath));

// With --script, the txValidator owns the funds and `wallet` only signs and pays fees.
let owner: ScriptOwner | undefined;
if (scriptFlag) {
  const v = loadTxValidator();
  if (!v.ok) {
    console.error(v.reason);
    process.exit(1);
  }
  owner = scriptOwner(v.script, networkId);
}
const ownerFunds = async (): Promise<OwnerFunds> => ({ owner: owner!, utxos: await read.getUtxos(owner!.address), datums: datums() });
/** The UTxOs of whoever owns the funds: the script, or the wallet. */
const holderUtxos = () => (owner ? read.getUtxos(owner.address) : wallet.getWalletUtxos());
async function holderLine() {
  if (!owner) return `${Address.toBech32(await wallet.address())} (account ${account})`;
  return `${Address.toBech32(owner.address)} (txValidator script ${owner.hash}; the protocol wallet, account ${account}, signs and pays the fee)`;
}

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
  if (dryRun) {
    console.log(`\ndry run (--dry-run): not submitted.`);
    return undefined;
  }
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

const fmtFee = (n: bigint) => `${n}/${FEE_DENOMINATOR} (${(Number(n) / 100).toFixed(2)}%)`;
const fmtIndex = (g: bigint) => (Number(g) / Number(GROWTH_SCALE)).toFixed(12);

async function showPool() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const v = pool.view.datum;
  const st = pool.view.state;
  const bal = protocolFeeBalance(pool.view);
  const per = lpPosition(v, v.totalLiquidity < 1_000_000n ? v.totalLiquidity : 1_000_000n);
  out("network", network);
  out("pool UTxO", ref(pool.utxo));
  out("address", Address.toBech32(pool.utxo.address));
  out("A", `${fmtAsset(v.assetA)}  LP reserve ${v.reserveA}  (in value ${st.valueReserveA})`);
  out("B", `${fmtAsset(v.assetB)}  LP reserve ${v.reserveB}  (in value ${st.valueReserveB})`);
  out("LP token", unitOf(pool.view.lpAsset));
  out("LP total", `${v.totalLiquidity} (${circulatingLp(v)} circulating, 10 locked at creation)`);
  out("trading fee", `A→B ${fmtFee(v.baseFeeANumerator)}, B→A ${fmtFee(v.baseFeeBNumerator)}`);
  out(
    "fee sharing",
    v.feeSharingNumerator === undefined
      ? "None: LPs keep the whole trading fee"
      : `${v.feeSharingNumerator}/${FEE_DENOMINATOR} of the trading fee goes to the protocol`,
  );
  out("dynamic fee", v.allowDynamicFee ? "allowed: a batcher may add up to 2%" : "not allowed");
  out("protocol cut", `A ${bal.a}, B ${bal.b} (in the value, not owned by LPs; WithdrawFeeSharing takes it)`);
  out("growth index", `${fmtIndex(growthIndex(v))} (sqrt(reserve A · reserve B) / LP total)`);
  out(`${per.lp} LP`, `A ${per.amountA}, B ${per.amountB}`);
}

/** A reading of the pool, for `position --since`. */
type PoolReading = { network: string; time: string; lpName: string; utxo: string; datum: string };

async function position() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const v = pool.view.datum;
  const lpUnit = unitOf(pool.view.lpAsset);
  const utxos = await holderUtxos();
  const lp = utxos.reduce((sum, u) => sum + Assets.getByUnit(u.assets, lpUnit), 0n);
  const pos = lpPosition(v, lp);
  out("network", network);
  out(owner ? "owner" : "wallet", await holderLine());
  out("pool UTxO", ref(pool.utxo));
  out("LP held", `${lp} of ${v.totalLiquidity} (${(pos.share * 100).toFixed(6)}%)`);
  out("worth now", `${fmtAsset(v.assetA)} ${pos.amountA}, ${fmtAsset(v.assetB)} ${pos.amountB} (a Withdraw, before the batcher fee)`);
  out("growth index", fmtIndex(growthIndex(v)));

  const now = new Date();
  if (sinceArg !== undefined) {
    const r = JSON.parse(readFileSync(sinceArg, "utf8")) as PoolReading;
    if (r.network !== network || r.lpName !== pool.view.lpAsset.tokenName) {
      usage(`${sinceArg} is a reading of another pool or network (${r.network}, LP ${r.lpName})`);
    }
    const before = decodePoolDatum(Data.fromCBORHex(r.datum));
    const g = feeGrowth(before, v);
    const elapsed = BigInt(now.getTime() - Date.parse(r.time));
    out("since", `${r.time} (${r.utxo})`);
    out("fee growth", `${(g.growth * 100).toFixed(6)}% per LP token (${fmtIndex(g.before)} → ${fmtIndex(g.after)})`);
    if (elapsed > 0n) out("annualised", `${(annualise(g.growth, elapsed) * 100).toFixed(4)}% (if the rate held for a year)`);
    const [a0, b0] = [
      (lp * before.reserveA) / before.totalLiquidity,
      (lp * before.reserveB) / before.totalLiquidity,
    ];
    out("then vs now", `A ${a0} → ${pos.amountA}, B ${b0} → ${pos.amountB} for the same ${lp} LP (includes price moves)`);
  }
  if (saveArg !== undefined) {
    const reading: PoolReading = {
      network,
      time: now.toISOString(),
      lpName: pool.view.lpAsset.tokenName,
      utxo: ref(pool.utxo),
      datum: Data.toCBORHex(poolDatum(v)),
    };
    writeFileSync(saveArg, JSON.stringify(reading, null, 2) + "\n");
    out("saved", saveArg);
  }
}

/** The LP amount argument: a number, or `all` of the wallet's LP for this pool. */
async function lpAmount(lpUnit: string, lpArg: string | undefined) {
  if (lpArg !== "all") return amount(lpArg);
  const utxos = await holderUtxos();
  const lp = utxos.reduce((s, u) => s + Assets.getByUnit(u.assets, lpUnit), 0n);
  if (lp === 0n) usage(`this ${owner ? "script" : "wallet"} holds none of the pool's LP token`);
  return lp;
}

async function placeOrder(kind: "swap" | "deposit" | "withdraw" | "zap-out") {
  const opts = orderOpts();
  const expiry = orderExpiry();
  const ownerAddress = owner ? owner.address : await wallet.address();
  let pool, step: OrderStep, value: Value, summary: [string, unknown][];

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
  } else if (kind === "zap-out") {
    const [x, y, lpArg, o] = rest;
    const assetOut = asset(o);
    pool = await poolFor(asset(x), asset(y));
    const v = pool.view.datum;
    const aToB = unitOf(assetOut) === unitOf(v.assetB);
    if (!aToB && unitOf(assetOut) !== unitOf(v.assetA)) usage("the asset to receive must be one of the pool's two assets");
    const plan = planZapOut(pool.view, aToB, await lpAmount(unitOf(pool.view.lpAsset), lpArg), opts);
    step = {
      type: "ZapOut" as const,
      aToB,
      amount: { type: "Specific" as const, lp: plan.lp },
      minimumReceive: plan.minimumReceive,
      killable,
    };
    value = plan.orderValue;
    const [kept, swapped] = aToB ? [v.assetB, v.assetA] : [v.assetA, v.assetB];
    summary = [
      ["zap out LP", plan.lp],
      ["withdraws", `${fmtAsset(v.assetA)} ${plan.withdrawnA} + ${fmtAsset(v.assetB)} ${plan.withdrawnB}`],
      ["swaps", `the ${fmtAsset(swapped)} share into ${fmtAsset(kept)}`],
      ["expected", `${fmtAsset(assetOut)} ${plan.expectedOut}`],
      ["minimum", `${fmtAsset(assetOut)} ${plan.minimumReceive} (slippage ${slippageArg}%)`],
      ["trading fee", `${plan.tradingFeeNumerator}/${FEE_DENOMINATOR} on the swapped share`],
    ];
    if (v.allowDynamicFee) {
      console.warn(
        "note: this pool allows a dynamic fee: a batcher may add up to 2% on top of the base fee on the swapped share, " +
          "so a non-killable order with a tight --slippage may wait.",
      );
    }
  } else {
    const [x, y, lpArg] = rest;
    pool = await poolFor(asset(x), asset(y));
    const plan = planWithdraw(pool.view, await lpAmount(unitOf(pool.view.lpAsset), lpArg), opts);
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
  out(owner ? "owner" : "wallet", await holderLine());
  out("pool", ref(pool.utxo));
  for (const [k, v] of summary) out(k, v);
  out("max batcher fee", `${opts.maxBatcherFee} lovelace`);
  out("killable", killable ? "yes: refunded if slippage fails" : "no: waits until it can fill, or you cancel it");
  out(
    "expires",
    expiry
      ? `${fmtTime(expiry.time)}; after that no batch fills it and anyone may return it (tip up to ${expiry.maxTip} lovelace)`
      : "never",
  );
  out("order address", Address.toBech32(orderAddressFor(d, ownerAddress)));

  let funds;
  if (owner) {
    const extra = extraOrderDatum(receiverMode, receiverDatum);
    out("canceller", `the script (OAMSpendScript ${owner.hash})`);
    out("receiver datum", extra.type === "NoDatum" ? "none" : `${extra.type} ${extra.hash} (${Data.toCBORHex(receiverDatum)})`);
    // A batcher or canceller needs the full datum for an InlineDatum receiver, and the
    // script needs it to spend a datum-hash output: record it before the order exists.
    if (extra.type !== "NoDatum") recordDatums(datumPath, [receiverDatum]);
    funds = { ...(await ownerFunds()), receiverDatum: extra };
  }
  const built = await buildOrderTx(
    wallet,
    d,
    { lpAsset: pool.view.lpAsset, step, maxBatcherFee: opts.maxBatcherFee, value, expiry },
    funds,
  );
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  const hash = await submit(built, `place the ${kind} order`);
  if (hash) {
    // The order is the first output (payToAddress before change).
    console.log(`order ${hash}#0`);
    if (network === "devnet") console.log(`fill it: just -f off-chain/Justfile minswap-liquidity batch ${rest[0]} ${rest[kind === "withdraw" || kind === "zap-out" ? 1 : 2]} ${hash}#0`);
  }
}

/** The owner's orders: at its own order address, cancellable by its key (or, with --script, by the script). */
async function myOrders(): Promise<OrderUtxo[]> {
  if (owner) {
    const utxos = await read.getUtxos(orderAddressFor(d, owner.address));
    return decodeOrders(d, utxos).filter((o) => cancellableBy(o, { type: "SpendScript", hash: owner!.hash }));
  }
  const me = await wallet.address();
  const utxos = await read.getUtxos(orderAddressFor(d, me));
  return decodeOrders(d, utxos).filter((o) => cancellableBy(o, { type: "Signature", hash: KeyHash.toHex(walletKeyHash(me)) }));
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
        : s.type === "ZapOut"
          ? `zap out ${s.amount.type === "Specific" ? s.amount.lp : "all"} LP to ${s.aToB ? "B" : "A"}, min ${s.minimumReceive}`
          : `order step ${s.index}`;
  const e = o.datum.expiry;
  const when = e
    ? `, ${isLive(o.datum, BigInt(Date.now())) ? "expires" : "EXPIRED"} ${fmtTime(e.time)} (tip ≤ ${e.maxTip})`
    : "";
  return `${ref(o.utxo)}  ${what}${when}  (LP ${o.datum.lpAsset.tokenName.slice(0, 12)}…)`;
}

async function listOrders() {
  const orders = await myOrders();
  console.log(`${orders.length} pending order(s) for ${owner ? `script ${owner.hash}` : `account ${account}`} on ${network}`);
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
  const built = await buildCancelOrdersTx(wallet, refScripts, orders, owner ? await ownerFunds() : undefined);
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(built, "cancel these orders");
}

async function cancelExpired() {
  const now = BigInt(Date.now());
  const orders =
    rest.length > 0
      ? await fetchOrders(rest.map((s) => parseOutRefArg(s, usage)))
      : (await myOrders()).filter((o) => o.datum.expiry && !isLive(o.datum, now));
  if (orders.length === 0) {
    console.log(`no expired orders for ${owner ? `script ${owner.hash}` : `account ${account}`} on ${network}`);
    return;
  }
  const refScripts = await fetchReferenceScripts(read, loaded, ["order", "expiredOrderCancel"] as const);
  const { built, refunds } = await buildCancelExpiredOrdersTx(wallet, d, { refScripts, networkId, now, datums: datums() }, orders);
  for (const r of refunds) console.log(`return  ${describe(r.order)}  tip ${r.tip}`);
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(built, "return these expired orders");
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
    // Skip orders that will have expired by the batch's time (they can only be cancelled).
    const { from, to } = batchValidity(BigInt(Date.now()), horizonMs);
    const batchTime = batchTimeApproximation(from, to);
    orders = decodeOrders(d, utxos)
      .filter((o) => unitOf(o.datum.lpAsset) === lpUnit)
      .filter((o) => ["SwapExactIn", "Deposit", "Withdraw", "ZapOut"].includes(o.datum.step.type))
      .filter((o) => isLive(o.datum, batchTime))
      .sort((x, y) => (ref(x.utxo) < ref(y.utxo) ? -1 : 1));
    if (orders.length === 0) {
      console.error(
        "no live swap/deposit/withdraw/zap-out orders found for this pool by payment credential. If the indexer doesn't " +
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

  let volFee: bigint | undefined;
  if (volFeeArg !== undefined) {
    volFee = amount(volFeeArg);
    if (!pool.view.datum.allowDynamicFee) {
      console.warn(`warning: this pool doesn't allow a dynamic fee, so the validator ignores --vol-fee ${volFee}`);
    }
  }
  const { built, plan } = await buildBatchTx(
    wallet,
    d,
    { refScripts, globalSetting: gs.utxo, batcherIndex, networkId, volFee, datums: datums(), horizonMs },
    pool,
    orders,
  );
  out("network", network);
  out("pool", ref(pool.utxo));
  out("vol fee", volFee === undefined ? "None" : `Some(${volFee})`);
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
  position,
  swap: () => placeOrder("swap"),
  deposit: () => placeOrder("deposit"),
  withdraw: () => placeOrder("withdraw"),
  "zap-out": () => placeOrder("zap-out"),
  orders: listOrders,
  cancel,
  "cancel-expired": cancelExpired,
  batch,
};
try {
  await run[command as (typeof COMMANDS)[number]]();
} catch (err) {
  // With --script, the usual failure is the script's funds: say so without a stack trace.
  if (!owner) throw err;
  console.error((err as Error).message);
  process.exit(1);
}
