// Mint, burn and list the devnet's test tokens (spec/devnet-tokens.md).
//
//   npx tsx minswap/tokens.ts <command> …     (from off-chain/; or `just minswap-tokens …`)
//
// Commands (devnet only; each builds the transaction and stops there unless
// --submit is given):
//   list                               the token list: index, label, policy id,
//                                      net minted on this chain, holder's balance
//   mint [--submit]                    the initial supply of every token this chain
//                                      has never minted, in one transaction (what
//                                      `just minswap tokens` does during deployment)
//   mint <index>… --amount N [--submit]
//                                      N more units (smallest unit) of each index
//   burn <index> <amount|all> [--submit]
//                                      burn from the holder's wallet
//
// The holder is the MNEMONIC account named in devnet-tokens.json (account 3,
// the liquidity provider). Every confirmed transaction is recorded in
// deployed/devnet/tokens.json.
import { Address, Assets, TransactionHash } from "@evolution-sdk/evolution";

import { createProviderClient, loadEnv } from "../src/node.js";
import { argParser } from "./cli-common.js";
import {
  TOKEN_LEDGER,
  buildTokenMintTx,
  checkLedgerPolicies,
  deriveTokens,
  formatQuantity,
  initialMints,
  loadLedger,
  loadProjectBlueprint,
  loadTokenConfig,
  mintedOf,
  recordMint,
  saveLedger,
  type DevnetToken,
} from "./test-tokens.js";

// ---------- arguments ----------

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submit = has("submit");
const amountArg = flag("amount");
const [command, ...rest] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/tokens.ts list\n" +
      "       npx tsx minswap/tokens.ts mint [<index>… --amount N] [--submit]\n" +
      "       npx tsx minswap/tokens.ts burn <index> <amount|all> [--submit]",
  );
  process.exit(1);
}
if (!command || !["list", "mint", "burn"].includes(command)) usage();

// ---------- setup ----------

const bp = loadProjectBlueprint();
if (!bp) {
  console.error("blueprint/plutus.json is missing: build the on-chain component first (just -f on-chain/Justfile build).");
  process.exit(1);
}
const config = loadTokenConfig();
const tokens = deriveTokens(bp, config);
const byIndex = new Map(tokens.map((t) => [t.index, t]));

const envResult = loadEnv();
if (!envResult.ok) {
  console.error(`Missing configuration: ${envResult.missing.join(", ")}`);
  process.exit(1);
}
const env = envResult.env;
if (env.provider.kind !== "yaci") usage("the test tokens are for the devnet only: start the devnet (INDEXER_URL)");

const read = await createProviderClient(env);
const holder = read.withSeed({ mnemonic: env.mnemonic, accountIndex: config.holderAccount });
const holderAddress = Address.toBech32(await holder.address());
const ledger = loadLedger();
checkLedgerPolicies(ledger, tokens);

const tokenArg = (s: string | undefined): DevnetToken => {
  const t = s !== undefined && /^\d+$/.test(s) ? byIndex.get(Number(s)) : undefined;
  if (!t) usage(`unknown token index "${s}": one of ${[...byIndex.keys()].join(", ")}`);
  return t;
};

async function holderBalances(): Promise<Map<string, bigint>> {
  const utxos = await read.getUtxos(await holder.address());
  const total = new Map<string, bigint>();
  for (const u of utxos) {
    for (const unit of Assets.getUnits(u.assets)) total.set(unit, (total.get(unit) ?? 0n) + Assets.getByUnit(u.assets, unit));
  }
  return total;
}

// ---------- commands ----------

async function list() {
  const bal = await holderBalances();
  console.log(`holder  account ${config.holderAccount}  ${holderAddress}`);
  console.log(`record  ${ledger ? TOKEN_LEDGER : "none yet (nothing minted on this chain)"}\n`);
  console.log("idx  label  policy id (= asset unit; token name is empty)                minted on chain       holder balance");
  for (const t of tokens) {
    const minted = mintedOf(ledger, t.index);
    const held = bal.get(t.unit) ?? 0n;
    console.log(
      `${String(t.index).padStart(3)}  ${t.label.padEnd(5)}  ${t.policyId}  ${formatQuantity(minted, t.decimals).padStart(20)}  ${formatQuantity(held, t.decimals).padStart(20)}`,
    );
  }
  console.log(`\nADA at the holder: ${formatQuantity(bal.get("lovelace") ?? 0n, 6)}`);
}

async function run(changes: { token: DevnetToken; quantity: bigint }[], what: string) {
  console.log(`holder  account ${config.holderAccount}  ${holderAddress}`);
  for (const { token, quantity } of changes) {
    console.log(`  ${quantity > 0n ? "mint" : "burn"}  ${String(token.index).padStart(2)} ${token.label.padEnd(5)} ${token.policyId}  ${formatQuantity(quantity < 0n ? -quantity : quantity, token.decimals)}`);
  }
  const built = await buildTokenMintTx(holder, changes);
  const tx = await built.toTransaction();
  console.log(`fee (tx)  ${tx.body.fee} lovelace`);
  if (!submit) {
    console.log(`\ndry run: not submitted. Re-run with --submit to ${what}.`);
    return;
  }
  const hash = await built.signAndSubmit();
  const hex = TransactionHash.toHex(hash);
  process.stdout.write(`submitted ${hex}, waiting… `);
  await read.awaitTx(hash, 2_000, 120_000);
  console.log("confirmed");
  saveLedger(
    recordMint(ledger ?? { holder: { account: config.holderAccount, address: holderAddress }, tokens: {} }, changes, hex),
  );
  console.log(`recorded in ${TOKEN_LEDGER}`);
}

async function mint() {
  if (rest.length === 0) {
    if (amountArg !== undefined) usage("--amount needs token indexes: mint <index>… --amount N");
    const changes = initialMints(tokens, ledger);
    if (changes.length === 0) return console.log("every token's initial supply is already minted on this chain (see `list`).");
    return run(changes, "mint the initial supplies");
  }
  if (!amountArg || !/^\d+$/.test(amountArg) || BigInt(amountArg) === 0n) usage("mint <index>… needs --amount N (a positive whole number)");
  const indexes = [...new Set(rest)];
  return run(indexes.map((i) => ({ token: tokenArg(i), quantity: BigInt(amountArg) })), "mint them");
}

async function burn() {
  const [i, amount] = rest;
  const token = tokenArg(i);
  const held = (await holderBalances()).get(token.unit) ?? 0n;
  let q: bigint;
  if (amount === "all") q = held;
  else if (amount && /^\d+$/.test(amount)) q = BigInt(amount);
  else usage(`bad amount "${amount}": a whole number in the smallest unit, or all`);
  if (q <= 0n) usage(`the holder has no ${token.label} to burn`);
  if (q > held) usage(`the holder has only ${formatQuantity(held, token.decimals)} ${token.label}`);
  return run([{ token, quantity: -q }], "burn them");
}

const commands: Record<string, () => Promise<unknown>> = { list, mint, burn };
await commands[command!]!();
