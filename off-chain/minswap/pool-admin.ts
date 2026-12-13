// A Minswap DEX V2 pool's fee admin (spec/minswap-lp-fees.md): the three
// transactions Minswap's GlobalSetting roles sign.
//
//   npx tsx minswap/pool-admin.ts <command> …   (from off-chain/; or `just minswap-pool-admin …`)
//
// Commands:
//   update-fee <assetX> <assetY> [--like-mainnet <pool|typical>] [--like-preprod <pool|typical>]
//              [--fee-a N] [--fee-b N] [--fee-sharing N|none]
//            UpdatePoolFee, signed by pool_fee_updater: base fees in /10000
//            (5..2000 each) and the protocol's cut of them (none or 1666..5000).
//            --like-mainnet copies a pool's settings from the saved calibration
//            snapshot (calibrate.ts --save): a sampled pool by label (ADA/MIN) or
//            LP name, or "typical", the most common settings. Flags override it;
//            settings not given keep the pool's current value.
//   dynamic-fee <assetX> <assetY> on|off
//            UpdateDynamicFee, signed by pool_dynamic_fee_updater: whether a
//            batcher may add a vol fee (up to 2%) to this pool's trades.
//   withdraw-fee-sharing <assetX> <assetY>
//            WithdrawFeeSharing, signed by fee_sharing_taker: take the protocol's
//            whole unwithdrawn cut out of the pool.
// Options: [--account N (default 0, the devnet admin)] [--submit]
//
// On the devnet, deploy.ts gives every role to MNEMONIC account 0. On preprod
// and mainnet the roles are Minswap's keys, so these refuse before building;
// they exist so devnet pools can be set up the way Minswap sets up its pools.
// Pools are created with fee sharing None and the dynamic fee off (the factory
// requires it); on mainnet every pool has since been given fee sharing by
// UpdatePoolFee, so a devnet pool needs this step to behave like one.
import { Address, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import { feeSettingsLike, loadCalibration } from "./calibration.js";
import { argParser, fmtAsset, parseAmount, parseAsset, setupMinswap } from "./cli-common.js";
import type { Asset } from "./data.js";
import { protocolFeeBalance } from "./fees.js";
import { fetchReferenceScripts } from "./network.js";
import { lpAssetName, sortPair } from "./pool.js";
import {
  buildUpdateDynamicFeeTx,
  buildUpdatePoolFeeTx,
  buildWithdrawFeeSharingTx,
  findGlobalSetting,
  findPool,
} from "./txs.js";

const COMMANDS = ["update-fee", "dynamic-fee", "withdraw-fee-sharing"] as const;

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submitFlag = has("submit");
const accountArg = flag("account");
const likeMainnet = flag("like-mainnet");
const likePreprod = flag("like-preprod");
const feeAArg = flag("fee-a");
const feeBArg = flag("fee-b");
const feeSharingArg = flag("fee-sharing");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    [
      "usage: npx tsx minswap/pool-admin.ts update-fee <assetX> <assetY> [--like-mainnet <pool|typical>]",
      "              [--like-preprod <pool|typical>] [--fee-a N] [--fee-b N] [--fee-sharing N|none]",
      "       npx tsx minswap/pool-admin.ts dynamic-fee <assetX> <assetY> on|off",
      "       npx tsx minswap/pool-admin.ts withdraw-fee-sharing <assetX> <assetY>",
      "options: [--account N] [--submit]",
      "assets: ada, or <policyId>.<tokenNameHex>; fees in /10000",
    ].join("\n"),
  );
  process.exit(1);
}

if (!command || !(COMMANDS as readonly string[]).includes(command)) usage();
const asset = (s: string | undefined) => (s ? parseAsset(s, usage) : usage());
const num = (s: string) => parseAmount(s, usage);

const { network, loaded, d, read, walletFor } = await setupMinswap(usage);
const account = Number(accountArg ?? "0");
const wallet = walletFor(account);
const out = (label: string, value: unknown) => console.log(`${label.padEnd(16)}${value}`);
const ref = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${u.index}`;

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
    return;
  }
  const hash = await built.signAndSubmit();
  process.stdout.write(`submitted ${TransactionHash.toHex(hash)}, waiting… `);
  await read.awaitTx(hash, 2_000, 300_000);
  console.log("confirmed");
}

async function adminContext() {
  const gs = await findGlobalSetting(read, d);
  const refScripts = await fetchReferenceScripts(read, loaded, ["pool"] as const);
  return { refScripts, globalSetting: gs.utxo, setting: gs.setting };
}

const fmtSharing = (x: bigint | undefined) => (x === undefined ? "None" : `${x}/10000`);

async function updateFee() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const cur = pool.view.datum;
  let settings = { feeA: cur.baseFeeANumerator, feeB: cur.baseFeeBNumerator, feeSharing: cur.feeSharingNumerator };
  if (likeMainnet !== undefined && likePreprod !== undefined) usage("use --like-mainnet or --like-preprod, not both");
  const likeNet = likeMainnet !== undefined ? "mainnet" : likePreprod !== undefined ? "preprod" : undefined;
  if (likeNet) {
    const c = loadCalibration(likeNet);
    if (!c) usage(`no ${likeNet} calibration saved: run npx tsx minswap/calibrate.ts ${likeNet} --save`);
    let like: ReturnType<typeof feeSettingsLike>;
    try {
      like = feeSettingsLike(c, (likeMainnet ?? likePreprod)!);
    } catch (e) {
      usage((e as Error).message);
    }
    settings = { feeA: like.feeA, feeB: like.feeB, feeSharing: like.feeSharing };
    out("copying", like.from);
    if (like.allowDynamicFee !== cur.allowDynamicFee) {
      console.log(`note: that pool's dynamic fee is ${like.allowDynamicFee ? "on" : "off"}; use dynamic-fee to match it`);
    }
  }
  if (feeAArg !== undefined) settings.feeA = num(feeAArg);
  if (feeBArg !== undefined) settings.feeB = num(feeBArg);
  if (feeSharingArg !== undefined) settings.feeSharing = feeSharingArg === "none" ? undefined : num(feeSharingArg);

  let r: Awaited<ReturnType<typeof buildUpdatePoolFeeTx>>;
  try {
    r = await buildUpdatePoolFeeTx(wallet, await adminContext(), pool, settings);
  } catch (e) {
    usage((e as Error).message);
  }
  out("network", network);
  out("pool", ref(pool.utxo));
  out("signer", `${Address.toBech32(await wallet.address())} (account ${account})`);
  out("fee A", `${cur.baseFeeANumerator} → ${r.datum.baseFeeANumerator}`);
  out("fee B", `${cur.baseFeeBNumerator} → ${r.datum.baseFeeBNumerator}`);
  out("fee sharing", `${fmtSharing(cur.feeSharingNumerator)} → ${fmtSharing(r.datum.feeSharingNumerator)}`);
  const tx = await r.built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(r.built, "update this pool's fee");
}

async function dynamicFee() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const onOff = rest[2];
  if (onOff !== "on" && onOff !== "off") usage("dynamic-fee takes on or off");
  let r: Awaited<ReturnType<typeof buildUpdateDynamicFeeTx>>;
  try {
    r = await buildUpdateDynamicFeeTx(wallet, await adminContext(), pool, onOff === "on");
  } catch (e) {
    usage((e as Error).message);
  }
  out("network", network);
  out("pool", ref(pool.utxo));
  out("dynamic fee", `${pool.view.datum.allowDynamicFee ? "on" : "off"} → ${onOff}`);
  const tx = await r.built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(r.built, `turn this pool's dynamic fee ${onOff}`);
}

async function withdrawFeeSharing() {
  const pool = await poolFor(asset(rest[0]), asset(rest[1]));
  const bal = protocolFeeBalance(pool.view);
  let r: Awaited<ReturnType<typeof buildWithdrawFeeSharingTx>>;
  try {
    r = await buildWithdrawFeeSharingTx(wallet, await adminContext(), pool);
  } catch (e) {
    usage((e as Error).message);
  }
  const v = pool.view.datum;
  out("network", network);
  out("pool", ref(pool.utxo));
  out("takes", `${fmtAsset(v.assetA)} ${bal.a}, ${fmtAsset(v.assetB)} ${bal.b}`);
  out("to", `${Address.toBech32(await wallet.address())} (account ${account})`);
  const tx = await r.built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  await submit(r.built, "withdraw the protocol's fee share");
}

const run: Record<(typeof COMMANDS)[number], () => Promise<unknown>> = {
  "update-fee": updateFee,
  "dynamic-fee": dynamicFee,
  "withdraw-fee-sharing": withdrawFeeSharing,
};
await run[command as (typeof COMMANDS)[number]]();
