// The devnet's trader wallets (spec/devnet-traders.md): hand the test tokens out
// at random, and show what was handed out and what the wallets hold.
//
//   npx tsx minswap/traders.ts <command> …     (from off-chain/; or `just minswap-traders …`)
//
// Commands:
//   distribute [--seed S] [--submit]
//                    (devnet) draw a fresh seed (or use S), plan every trader's
//                    holdings from it, and build one transaction from the liquidity
//                    provider paying them; stops after building unless --submit is
//                    given. A dry run and a later --submit draw different seeds: pass
//                    the seed the dry run printed to submit exactly that plan.
//                    Refuses once any trader holds a test token on this chain
//   plan [--seed S]  (offline) print a plan without building anything
//   show             (offline) this chain's record: seed, holdings, transaction
//   balances         (devnet) ADA and test tokens of the protocol wallet and every trader
//
// Accounts come from MNEMONIC: the liquidity provider is devnet-tokens.json's
// holderAccount (3); the protocol wallet is the next account (4) and gets nothing;
// the traders are the rest of the accounts genesis funds (5 to 19).
import { Address, Assets, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import { createProviderClient, loadEnv, topupOnDevnet } from "../src/node.js";
import { argParser } from "./cli-common.js";
import { loadPoolConfig, POOL_CONFIG } from "./devnet-pools.js";
import {
  distributionTotals,
  loadTraderRecord,
  newSeed,
  planTraders,
  saveTraderRecord,
  TRADER_ADA,
  TRADER_RECORD,
  traderAccounts,
  traderRecord,
  type TraderPlan,
} from "./devnet-traders.js";
import {
  checkLedgerPolicies,
  deriveTokens,
  formatQuantity,
  loadLedger,
  loadProjectBlueprint,
  loadTokenConfig,
} from "./test-tokens.js";

// ---------- arguments ----------

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const submit = has("submit");
const seedArg = flag("seed");
const [command] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/traders.ts distribute [--seed S] [--submit]\n" +
      "       npx tsx minswap/traders.ts plan [--seed S]\n" +
      "       npx tsx minswap/traders.ts show\n" +
      "       npx tsx minswap/traders.ts balances",
  );
  process.exit(1);
}
if (!command || !["distribute", "plan", "show", "balances"].includes(command)) usage();
if (seedArg !== undefined && seedArg.trim() === "") usage("--seed needs a value");

const tokenConfig = loadTokenConfig();
const label = (i: number) => tokenConfig.tokens.find((t) => t.index === i)?.label ?? `#${i}`;
const decimalsOf = (i: number) => tokenConfig.tokens.find((t) => t.index === i)?.decimals ?? 0;
const ada = (lovelace: bigint) => formatQuantity(lovelace, 6);

function makePlan(): TraderPlan {
  const pools = loadPoolConfig();
  if (!pools) usage(`${POOL_CONFIG} is missing: the traders are priced from the pool list (pools-config.ts generate)`);
  return planTraders(pools, tokenConfig, seedArg ?? newSeed());
}

function printPlan(p: TraderPlan) {
  console.log(`seed ${p.seed}${seedArg ? "" : " (fresh; pass --seed " + p.seed + " to repeat this plan)"}`);
  console.log(`rules: each token held with chance ${p.rules.holdChance}, worth ${p.rules.minAda}–${p.rules.maxAda} ADA (log-uniform), priced from devnet-pools.json\n`);
  console.log(`protocol wallet  account ${p.protocolAccount}  (gets nothing)`);
  console.log(`liquidity        account ${tokenConfig.holderAccount}  (pays)\n`);
  for (const t of p.traders) {
    const worth = t.holdings.reduce((s, h) => s + h.adaValue, 0n);
    console.log(`trader  account ${String(t.account).padStart(2)}  ${t.holdings.length} tokens worth ${worth.toLocaleString("en-US")} ADA`);
    for (const h of t.holdings) {
      console.log(`    ${label(h.token).padEnd(6)} ${formatQuantity(h.amount, decimalsOf(h.token)).padStart(22)}   ≈ ${h.adaValue.toLocaleString("en-US").padStart(6)} ADA`);
    }
  }
  console.log("\ntotal handed out");
  for (const [i, q] of [...distributionTotals(p)].sort(([a], [b]) => a - b)) {
    console.log(`    ${label(i).padEnd(6)} ${formatQuantity(q, decimalsOf(i)).padStart(22)}`);
  }
}

// ---------- offline ----------

if (command === "plan") {
  printPlan(makePlan());
  process.exit(0);
}

if (command === "show") {
  const r = loadTraderRecord();
  if (!r) {
    console.log(`no distribution on this chain yet (${TRADER_RECORD} is missing): run distribute`);
    process.exit(0);
  }
  console.log(`distributed ${r.distribution.at} in ${r.distribution.txHash}`);
  console.log(`seed ${r.seed}; from account ${r.distribution.from.account}; protocol wallet account ${r.protocol.account} (nothing)\n`);
  for (const t of r.traders) {
    console.log(`trader  account ${String(t.account).padStart(2)}  ${t.address}`);
    for (const h of t.holdings) {
      console.log(`    ${h.label.padEnd(6)} ${formatQuantity(BigInt(h.amount), decimalsOf(h.token)).padStart(22)}   ≈ ${BigInt(h.adaValue).toLocaleString("en-US").padStart(6)} ADA`);
    }
  }
  process.exit(0);
}

// ---------- devnet ----------

const bp = loadProjectBlueprint();
if (!bp) {
  console.error("blueprint/plutus.json is missing: build the on-chain component first (just -f on-chain/Justfile build).");
  process.exit(1);
}
const tokens = deriveTokens(bp, tokenConfig);
const byIndex = new Map(tokens.map((t) => [t.index, t]));

const envResult = loadEnv();
if (!envResult.ok) {
  console.error(`Missing configuration: ${envResult.missing.join(", ")}`);
  process.exit(1);
}
const env = envResult.env;
if (env.provider.kind !== "yaci") usage("the trader wallets are for the devnet only: start the devnet (INDEXER_URL)");

const read = await createProviderClient(env);
const walletFor = (account: number) => read.withSeed({ mnemonic: env.mnemonic, accountIndex: account });
type Wallet = ReturnType<typeof walletFor>;
const holder = walletFor(tokenConfig.holderAccount);
const bech = async (w: Wallet) => Address.toBech32(await w.address());

const lovelaceIn = (us: readonly UTxO.UTxO[]) => us.reduce((s, u) => s + Assets.lovelaceOf(u.assets), 0n);
const unitIn = (us: readonly UTxO.UTxO[], unit: string) => us.reduce((s, u) => s + Assets.getByUnit(u.assets, unit), 0n);
const utxosOf = async (w: Wallet) => read.getUtxos(await w.address());

async function waitFor(what: string, ok: () => Promise<boolean>, tries = 30) {
  for (let i = 0; i < tries; i++) {
    if (await ok()) return;
    await new Promise((r) => setTimeout(r, 2_000));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function topUp(w: Wallet, need: bigint, what: string) {
  const have = lovelaceIn(await utxosOf(w));
  if (have >= need) return;
  const addr = await bech(w);
  const amount = Number((need - have) / 1_000_000n) + 1;
  console.log(`${what} holds ${ada(have)} ADA, needs ${ada(need)}: topping up ${amount.toLocaleString("en-US")} ADA from the faucet`);
  if (!(await topupOnDevnet(env.provider, addr, amount))) throw new Error(`no devnet faucet (admin URL) to fund ${addr}`);
  await waitFor(`the faucet top-up of ${addr}`, async () => lovelaceIn(await utxosOf(w)) >= need);
}

/** Rough ADA the transaction takes from the liquidity provider: each output's minimum and the fee. */
const LOVELACE_PER_OUTPUT = 4_000_000n;
const TX_MARGIN = 20_000_000n;

async function distribute() {
  checkLedgerPolicies(loadLedger(), tokens);
  const plan = makePlan();

  // Not twice on one chain: the distribution is a starting state, not a faucet.
  const record = loadTraderRecord();
  const traders = plan.traders.map((t) => ({ t, w: walletFor(t.account) }));
  for (const { t, w } of traders) {
    const us = await utxosOf(w);
    const held = tokens.filter((tok) => unitIn(us, tok.unit) > 0n);
    if (held.length > 0) {
      console.log(
        `trader account ${t.account} already holds ${held.map((x) => x.label).join(", ")}: the tokens were handed out on this chain` +
          (record ? ` (${TRADER_RECORD}: seed ${record.seed}, ${record.distribution.txHash})` : "") +
          ". Nothing to do.",
      );
      return;
    }
  }

  printPlan(plan);
  console.log("");

  const holderUtxos = await utxosOf(holder);
  for (const [i, q] of distributionTotals(plan)) {
    const tok = byIndex.get(i)!;
    const held = unitIn(holderUtxos, tok.unit);
    if (held < q) throw new Error(`the liquidity provider holds ${formatQuantity(held, tok.decimals)} ${tok.label}; the traders get ${formatQuantity(q, tok.decimals)}: mint more with tokens.ts`);
  }

  const holderAddr = await bech(holder);
  const protocolAddr = await bech(walletFor(plan.protocolAccount));
  console.log(`from     liquidity account ${tokenConfig.holderAccount}  ${holderAddr}`);
  console.log(`skipped  protocol  account ${plan.protocolAccount}  ${protocolAddr}`);

  // Traders start with genesis' 10 000 ADA; on a devnet whose MNEMONIC genesis
  // did not fund, the faucet gives them the same.
  const lowAda: typeof traders = [];
  for (const x of traders) if (lovelaceIn(await utxosOf(x.w)) < TRADER_ADA * 1_000_000n) lowAda.push(x);
  const holderNeed = LOVELACE_PER_OUTPUT * BigInt(plan.traders.length) + TX_MARGIN;
  if (submit) {
    await topUp(holder, holderNeed, `liquidity account ${tokenConfig.holderAccount}`);
    for (const { t, w } of lowAda) await topUp(w, TRADER_ADA * 1_000_000n, `trader account ${t.account}`);
  } else {
    const have = lovelaceIn(holderUtxos);
    if (have < holderNeed) console.log(`with --submit: the faucet tops the liquidity account up from ${ada(have)} to ${ada(holderNeed)} ADA first`);
    if (lowAda.length > 0) console.log(`with --submit: the faucet tops accounts ${lowAda.map((x) => x.t.account).join(", ")} up to ${TRADER_ADA} ADA first`);
  }

  let builder = holder.newTx();
  const addresses = new Map<number, string>();
  for (const { t, w } of traders) {
    const address = await w.address();
    addresses.set(t.account, Address.toBech32(address));
    let assets = Assets.fromLovelace(0n);
    for (const h of t.holdings) assets = Assets.addByHex(assets, byIndex.get(h.token)!.policyId, "", h.amount);
    builder = builder.payToAddress({ address, assets, autoMinUtxo: true });
  }
  const built = await builder.build();
  const tx = await built.toTransaction();
  const outAda = tx.body.outputs.slice(0, plan.traders.length).reduce((s, o) => s + Assets.lovelaceOf(o.assets), 0n);
  console.log(`\n${plan.traders.length} outputs carrying ${ada(outAda)} ADA (each output's minimum), fee ${ada(tx.body.fee)} ADA`);
  if (!submit) {
    console.log(`\ndry run: not submitted. Re-run with --submit for a fresh draw, or --seed ${plan.seed} --submit for this one.`);
    return;
  }
  const hash = await built.signAndSubmit();
  const hex = TransactionHash.toHex(hash);
  process.stdout.write(`submitted ${hex}, waiting… `);
  await read.awaitTx(hash, 2_000, 120_000);
  console.log("confirmed");
  saveTraderRecord(
    traderRecord(plan, label, { protocol: protocolAddr, from: { account: tokenConfig.holderAccount, address: holderAddr }, traders: addresses }, hex),
  );
  console.log(`recorded in ${TRADER_RECORD} (seed ${plan.seed})`);
}

async function balances() {
  const { protocolAccount, traders: accounts } = traderAccounts(tokenConfig);
  const rows = [{ name: "protocol", account: protocolAccount }, ...accounts.map((account) => ({ name: "trader", account }))];
  for (const r of rows) {
    const w = walletFor(r.account);
    const us = await utxosOf(w);
    const held = tokens
      .map((tok) => ({ tok, q: unitIn(us, tok.unit) }))
      .filter((x) => x.q > 0n)
      .map((x) => `${formatQuantity(x.q, x.tok.decimals)} ${x.tok.label}`);
    console.log(`${r.name.padEnd(8)} account ${String(r.account).padStart(2)}  ${ada(lovelaceIn(us)).padStart(14)} ADA  ${await bech(w)}`);
    if (held.length > 0) console.log(`            ${held.join(", ")}`);
  }
}

await (command === "distribute" ? distribute() : balances());
