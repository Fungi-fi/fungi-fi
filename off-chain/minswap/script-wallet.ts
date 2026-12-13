// fungi-fi's txValidator as a wallet: see it, fund it and empty it
// (spec/minswap-script-owner.md). Trading from it is liquidity-orders.ts
// --script and create-pool.ts create --script.
//
//   npx tsx minswap/script-wallet.ts <command> …   (from off-chain/; or `just minswap-script-wallet …`)
//
// Commands:
//   show     the script's hash, address and UTxOs (with their datums)
//   fund <asset> <amount> [<asset> <amount>…] [--dry-run] [--submit]
//            pay from the fungi-fi protocol wallet to the script, in one
//            output with no datum
//   sweep [--dry-run] [--submit]
//            spend everything the script can spend here back to the protocol
//            wallet
//
// The protocol wallet (MNEMONIC account 4, devnet-traders.ts) always funds the
// script and pays its fees; there is no --account. A datum-hash UTxO (an order
// result with --receiver-datum hash) is spendable once its datum is in
// minswap/deployed/<network>/datums.json, where placing the order records it.
//
// The txValidator always succeeds: anyone can spend what it holds. It is a
// stand-in for the fungi-fi vault on the devnet. On preprod and mainnet
// nothing is submitted without --submit; --dry-run never submits.
import { Address, Assets, Data, DatumHash, TransactionHash } from "@evolution-sdk/evolution";

import { argParser, fmtAsset, parseAmount, parseAsset, setupMinswap } from "./cli-common.js";
import type { Value } from "./liquidity.js";
import { unitOf } from "./pool.js";
import { datumStorePath, loadDatumStore, loadTxValidator, protocolAccount, scriptOwner, storeResolver } from "./script-owner.js";
import { buildFundOwnerTx, buildOwnerSweepTx, type BuiltTx } from "./txs.js";

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submitFlag = has("submit");
const dryRun = has("dry-run");
const accountArg = flag("account");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    [
      "usage: npx tsx minswap/script-wallet.ts show",
      "       npx tsx minswap/script-wallet.ts fund <asset> <amount> [<asset> <amount>...] [--dry-run] [--submit]",
      "       npx tsx minswap/script-wallet.ts sweep [--dry-run] [--submit]",
      "the fungi-fi protocol wallet funds the script and pays its fees",
      "assets: ada, or <policyId>.<tokenNameHex>; amounts in the smallest unit",
    ].join("\n"),
  );
  process.exit(1);
}

if (!command || !["show", "fund", "sweep"].includes(command)) usage();
const account = protocolAccount();
if (accountArg !== undefined) usage(`no --account: the fungi-fi protocol wallet (account ${account}) always funds the script and pays its fees`);

const { network, read, walletFor, networkId } = await setupMinswap(usage);
const v = loadTxValidator();
if (!v.ok) usage(v.reason);
const owner = scriptOwner(v.script, networkId);
const resolve = storeResolver(loadDatumStore(datumStorePath(network)));
const out = (label: string, value: unknown) => console.log(`${label.padEnd(16)}${value}`);

async function submit(built: BuiltTx, what: string) {
  const tx = await built.toTransaction();
  out("fee (tx)", `${tx.body.fee} lovelace`);
  if (dryRun || (network !== "devnet" && !submitFlag)) {
    console.log(dryRun ? "\ndry run (--dry-run): not submitted." : `\ndry run: not submitted. Re-run with --submit to ${what} on ${network}.`);
    return undefined;
  }
  const hash = await built.signAndSubmit();
  process.stdout.write(`submitted ${TransactionHash.toHex(hash)}, waiting… `);
  await read.awaitTx(hash, 2_000, 300_000);
  console.log("confirmed");
  return TransactionHash.toHex(hash);
}

async function show() {
  const utxos = await read.getUtxos(owner.address);
  out("network", network);
  out("script hash", `${owner.hash} (txValidator, PlutusV3)`);
  out("address", Address.toBech32(owner.address));
  out("UTxOs", utxos.length);
  const total: Value = {};
  for (const u of utxos) {
    const units = Assets.getUnits(u.assets);
    for (const unit of units) total[unit] = (total[unit] ?? 0n) + Assets.getByUnit(u.assets, unit);
    const dat = u.datumOption;
    const datum =
      dat === undefined
        ? "no datum"
        : dat._tag === "InlineDatum"
          ? `inline ${Data.toCBORHex(dat.data)}`
          : `hash ${DatumHash.toHex(dat)}${resolve(DatumHash.toHex(dat)) ? "" : " (datum unknown here: can't spend)"}`;
    console.log(`  ${TransactionHash.toHex(u.transactionId)}#${u.index}  ${Assets.getByUnit(u.assets, "lovelace")} lovelace, ${units.length - 1} token(s), ${datum}`);
  }
  for (const [unit, q] of Object.entries(total)) out(unit === "lovelace" ? "total ADA" : "total", unit === "lovelace" ? `${q} lovelace` : `${unit} ${q}`);
}

async function fund() {
  if (rest.length === 0 || rest.length % 2 !== 0) usage("fund takes <asset> <amount> pairs");
  const value: Value = {};
  for (let i = 0; i < rest.length; i += 2) {
    const a = parseAsset(rest[i]!, usage);
    const unit = a.policyId === "" ? "lovelace" : unitOf(a);
    value[unit] = (value[unit] ?? 0n) + parseAmount(rest[i + 1], usage);
  }
  const wallet = walletFor(account);
  out("network", network);
  out("from", `${Address.toBech32(await wallet.address())} (fungi-fi protocol wallet, account ${account})`);
  out("to", `${Address.toBech32(owner.address)} (txValidator script ${owner.hash})`);
  for (const [unit, q] of Object.entries(value)) {
    out("", unit === "lovelace" ? `${q} lovelace` : `${fmtAsset({ policyId: unit.slice(0, 56), tokenName: unit.slice(56) })} ${q}`);
  }
  out("datum", "none");
  await submit(await buildFundOwnerTx(wallet, owner, value), "fund the script");
}

async function sweep() {
  const wallet = walletFor(account);
  const utxos = await read.getUtxos(owner.address);
  out("network", network);
  out("from", `${Address.toBech32(owner.address)} (txValidator script ${owner.hash}, ${utxos.length} UTxO(s))`);
  out("to", `${Address.toBech32(await wallet.address())} (fungi-fi protocol wallet, account ${account})`);
  await submit(await buildOwnerSweepTx(wallet, { owner, utxos, datums: resolve }), "empty the script");
}

await ({ show, fund, sweep } as Record<string, () => Promise<unknown>>)[command]!();
