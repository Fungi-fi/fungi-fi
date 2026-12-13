// Create Minswap DEX V2 liquidity pools from a wallet, on devnet, preprod or mainnet.
//
//   npx tsx minswap/create-pool.ts <command> …     (from off-chain/; or `just minswap-pool …`)
//
// Commands:
//   create <assetA> <amountA> <assetB> <amountB> [--fee N] [--account N] [--script] [--dry-run] [--submit]
//            build the create-pool transaction; on devnet it is submitted, on
//            preprod and mainnet only with --submit (otherwise a dry run).
//            --script: fungi-fi's txValidator owns the pool's reserves and
//            receives the LP; the fungi-fi protocol wallet (account 4, no
//            --account) signs and pays the fee (spec/minswap-script-owner.md).
//            --dry-run: never submit.
//   pools    list the pools of the deployment
//   mint-token <name> <quantity> [--account N]
//            devnet only: mint a test token to pair with ADA
//
// Assets: `ada` (amounts in lovelace) or `<policyId>.<tokenNameHex>`; amounts
// are in the token's smallest unit. --fee is the trading fee in basis points
// (5..2000, default 30 = 0.3%). --account picks the MNEMONIC account (default 0).
//
// Network: a running devnet (INDEXER_URL set) means devnet, with the deployment
// deploy.ts wrote; otherwise CARDANO_NETWORK (preprod | mainnet) selects
// Minswap's published deployment in vendor/minswap-dex-v2/deployed/. The
// transaction is built the same way on all three.
import { Address, Assets, Bytes, ScriptHash, TransactionHash } from "@evolution-sdk/evolution";

import { argParser, fmtAsset, parseAmount as amountArg, parseAsset as assetArg, setupMinswap } from "./cli-common.js";
import { fetchReferenceScripts } from "./network.js";
import { datumStorePath, loadDatumStore, loadTxValidator, protocolAccount, scriptOwner, storeResolver } from "./script-owner.js";
import { ADA, FEE_DENOMINATOR, lpAssetName, planPool } from "./pool.js";
import { buildCreatePoolTx, buildMintTestTokenTx, listFactoryUtxos, selectFactory } from "./txs.js";

// ---------- arguments ----------

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submitFlag = has("submit");
const scriptFlag = has("script");
const dryRun = has("dry-run");
const accountArg = flag("account");
const feeArg = BigInt(flag("fee") ?? "30");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/create-pool.ts create <assetA> <amountA> <assetB> <amountB> [--fee N] [--account N] [--script] [--dry-run] [--submit]\n" +
      "       npx tsx minswap/create-pool.ts pools\n" +
      "       npx tsx minswap/create-pool.ts mint-token <name> <quantity> [--account N]",
  );
  process.exit(1);
}

const parseAsset = (s: string) => assetArg(s, usage);
const parseAmount = (s: string | undefined) => amountArg(s, usage);

if (!command || !["create", "pools", "mint-token"].includes(command)) usage();

// ---------- setup ----------

const { network, loaded, d, read, walletFor, networkId } = await setupMinswap(usage);
if (scriptFlag && command !== "create") usage("--script applies to create");
if (scriptFlag && accountArg !== undefined) {
  usage(`no --account with --script: the fungi-fi protocol wallet (account ${protocolAccount()}) signs and pays the fee`);
}
// With --script, the fungi-fi protocol wallet always signs and pays the fee.
const account = scriptFlag ? protocolAccount() : Number(accountArg ?? "0");
const wallet = walletFor(account);

// ---------- commands ----------

async function create() {
  const [a, amountA, b, amountB] = rest;
  if (!a || !b) usage();
  const plan = planPool(
    {
      assetA: parseAsset(a),
      amountA: parseAmount(amountA),
      assetB: parseAsset(b),
      amountB: parseAmount(amountB),
      baseFeeNumerator: feeArg,
    },
    d.hashes.poolBatchingHash,
  );

  const factories = await listFactoryUtxos(wallet, d);
  const factory = selectFactory(factories, plan.lpName);
  const refScripts = await fetchReferenceScripts(read, loaded, ["authen", "factory"] as const);

  console.log(`network         ${network}`);
  let funds;
  if (scriptFlag) {
    const v = loadTxValidator();
    if (!v.ok) usage(v.reason);
    const owner = scriptOwner(v.script, networkId);
    funds = { owner, utxos: await read.getUtxos(owner.address), datums: storeResolver(loadDatumStore(datumStorePath(network))) };
    console.log(`owner           ${Address.toBech32(owner.address)} (txValidator script ${owner.hash})`);
    console.log(`fees paid by    ${Address.toBech32(await wallet.address())} (fungi-fi protocol wallet, account ${account})`);
  } else {
    console.log(`wallet          ${Address.toBech32(await wallet.address())} (account ${account})`);
  }
  console.log(`pair            A ${fmtAsset(plan.assetA)} ${plan.amountA}`);
  console.log(`                B ${fmtAsset(plan.assetB)} ${plan.amountB}`);
  console.log(`fee             ${plan.datum.baseFeeANumerator}/${FEE_DENOMINATOR}`);
  console.log(`LP token        ${d.hashes.authenPolicyId}.${plan.lpName}`);
  console.log(`LP to ${funds ? "script " : "wallet "}   ${plan.creatorLp} (total ${plan.totalLiquidity}, 10 locked in the pool)`);
  console.log(`factory input   ${TransactionHash.toHex(factory.utxo.transactionId)}#${factory.utxo.index}`);
  console.log(`                (${factory.head.slice(0, 16)}…, ${factory.tail.slice(0, 16)}…)`);
  console.log(`pool address    ${d.addresses.poolCreation}`);

  const built = await buildCreatePoolTx(wallet, d, refScripts, plan, factory, funds);
  const tx = await built.toTransaction();
  console.log(`fee (tx)        ${tx.body.fee} lovelace`);

  if (dryRun) {
    console.log("\ndry run (--dry-run): not submitted.");
    return;
  }
  if (network !== "devnet" && !submitFlag) {
    console.log(`\ndry run: not submitted. Re-run with --submit to create the pool on ${network}.`);
    return;
  }
  const hash = await built.signAndSubmit();
  process.stdout.write(`submitted ${TransactionHash.toHex(hash)}, waiting… `);
  await read.awaitTx(hash, 2_000, 300_000);
  console.log("confirmed");
}

async function pools() {
  const unit = d.assets.poolAuthen.policyId + d.assets.poolAuthen.tokenName;
  // By payment credential (pools may carry different stake parts after a
  // stake-key update), falling back to the creation address.
  let utxos = await read.getUtxosWithUnit(ScriptHash.fromHex(d.hashes.poolHash), unit).catch(() => []);
  if (utxos.length === 0) {
    utxos = await read.getUtxosWithUnit(Address.fromBech32(d.addresses.poolCreation), unit);
  }
  console.log(`${utxos.length} pool(s) on ${network}`);
  for (const u of utxos) {
    const lpUnits = Assets.getUnits(u.assets).filter(
      (x) => x.startsWith(d.hashes.authenPolicyId) && x !== unit,
    );
    console.log(`  ${TransactionHash.toHex(u.transactionId)}#${u.index}  LP ${lpUnits.map((x) => x.slice(56)).join(",")}`);
  }
}

async function mintToken() {
  if (network !== "devnet") usage("mint-token is for the devnet only");
  const [name, qty] = rest;
  if (!name) usage();
  const nameHex = Bytes.toHex(new TextEncoder().encode(name));
  const { tx, asset } = await buildMintTestTokenTx(wallet, nameHex, parseAmount(qty));
  const hash = await tx.signAndSubmit();
  process.stdout.write(`submitted ${TransactionHash.toHex(hash)}, waiting… `);
  await read.awaitTx(hash, 2_000, 120_000);
  console.log("confirmed");
  console.log(`asset ${asset.policyId}.${asset.tokenName}`);
  console.log(`LP name if paired with ADA: ${lpAssetName(ADA, asset)}`);
}

const commands: Record<string, () => Promise<unknown>> = { create, pools, "mint-token": mintToken };
const run = command ? commands[command] : undefined;
if (!run) usage();
try {
  await run();
} catch (err) {
  if (!scriptFlag) throw err;
  console.error((err as Error).message);
  process.exit(1);
}
