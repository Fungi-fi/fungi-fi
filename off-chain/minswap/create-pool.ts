// Create Minswap DEX V2 liquidity pools from a wallet, on devnet, preprod or mainnet.
//
//   npx tsx minswap/create-pool.ts <command> …     (from off-chain/; or `just minswap-pool …`)
//
// Commands:
//   create <assetA> <amountA> <assetB> <amountB> [--fee N] [--account N] [--submit]
//            build the create-pool transaction; on devnet it is submitted, on
//            preprod and mainnet only with --submit (otherwise a dry run)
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

import { createProviderClient, loadEnv } from "../src/node.js";
import type { Asset } from "./data.js";
import { fetchReferenceScripts, loadNetwork, type MinswapNetwork } from "./network.js";
import { ADA, FEE_DENOMINATOR, lpAssetName, planPool } from "./pool.js";
import { loadMinswapBlueprint } from "./scripts.js";
import { buildCreatePoolTx, buildMintTestTokenTx, listFactoryUtxos, selectFactory } from "./txs.js";

// ---------- arguments ----------

const argv = process.argv.slice(2);
const flag = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const has = (name: string) => {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0) argv.splice(i, 1);
  return i >= 0;
};
const submitFlag = has("submit");
const account = Number(flag("account") ?? "0");
const feeArg = BigInt(flag("fee") ?? "30");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/create-pool.ts create <assetA> <amountA> <assetB> <amountB> [--fee N] [--account N] [--submit]\n" +
      "       npx tsx minswap/create-pool.ts pools\n" +
      "       npx tsx minswap/create-pool.ts mint-token <name> <quantity> [--account N]",
  );
  process.exit(1);
}

function parseAsset(s: string): Asset {
  if (s.toLowerCase() === "ada" || s === "lovelace") return ADA;
  const [policyId, tokenName = ""] = s.split(".");
  if (!policyId || !/^[0-9a-f]{56}$/i.test(policyId) || !/^([0-9a-f]{2}){0,32}$/i.test(tokenName)) {
    usage(`bad asset "${s}": use ada or <policyId>.<tokenNameHex>`);
  }
  return { policyId: policyId.toLowerCase(), tokenName: tokenName.toLowerCase() };
}

function parseAmount(s: string | undefined): bigint {
  if (!s || !/^\d+$/.test(s)) usage(`bad amount "${s}": a whole number in the smallest unit`);
  return BigInt(s);
}

if (!command || !["create", "pools", "mint-token"].includes(command)) usage();

// ---------- setup ----------

const bp = loadMinswapBlueprint();
if (!bp) {
  console.error("Minswap's plutus.json is missing: expected vendor/minswap-dex-v2/plutus.json at the project root.");
  process.exit(1);
}

const envResult = loadEnv();
if (!envResult.ok) {
  console.error(`Missing configuration: ${envResult.missing.join(", ")}`);
  process.exit(1);
}
const env = envResult.env;

const network: MinswapNetwork =
  env.provider.kind === "yaci" ? "devnet" : env.network === "preview" ? usage(
    "Minswap DEX V2 has no preview deployment here: set CARDANO_NETWORK to preprod or mainnet, or start the devnet.",
  ) : env.network;

const loadedResult = loadNetwork(bp, network);
if (!loadedResult.ok) {
  console.error(loadedResult.reason);
  process.exit(1);
}
const loaded = loadedResult.value;
const d = loaded.deployment;

const read = await createProviderClient(env);
const wallet = read.withSeed({ mnemonic: env.mnemonic, accountIndex: account });

const fmtAsset = (a: Asset) => (a.policyId === "" ? "ADA" : `${a.policyId}.${a.tokenName}`);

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
  console.log(`wallet          ${Address.toBech32(await wallet.address())} (account ${account})`);
  console.log(`pair            A ${fmtAsset(plan.assetA)} ${plan.amountA}`);
  console.log(`                B ${fmtAsset(plan.assetB)} ${plan.amountB}`);
  console.log(`fee             ${plan.datum.baseFeeANumerator}/${FEE_DENOMINATOR}`);
  console.log(`LP token        ${d.hashes.authenPolicyId}.${plan.lpName}`);
  console.log(`LP to wallet    ${plan.creatorLp} (total ${plan.totalLiquidity}, 10 locked in the pool)`);
  console.log(`factory input   ${TransactionHash.toHex(factory.utxo.transactionId)}#${factory.utxo.index}`);
  console.log(`                (${factory.head.slice(0, 16)}…, ${factory.tail.slice(0, 16)}…)`);
  console.log(`pool address    ${d.addresses.poolCreation}`);

  const built = await buildCreatePoolTx(wallet, d, refScripts, plan, factory);
  const tx = await built.toTransaction();
  console.log(`fee (tx)        ${tx.body.fee} lovelace`);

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
await run();
