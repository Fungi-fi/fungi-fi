// One user's swap and liquidity orders, end to end, on the devnet: each step
// places an order with the real CLI (liquidity-orders.ts), fills it with the
// devnet batcher (account 1) and checks what the user got back.
//
//   npx tsx minswap/user-flow.ts [--account N] [--token TKNi] [--steps a,b,…] [--plan]
//   npx tsx minswap/user-flow.ts --script [--receiver-datum none|hash|inline] [--token TKNi] [--steps …] [--plan]
//   (from off-chain/; or `just minswap-user-flow …`)
//
// Steps (default: all, in this order):
//   swap        swap 10 ADA for the token
//   deposit     add liquidity: 20 ADA and the token at the pool's price
//               (less if the user holds less of the token)
//   withdraw    withdraw half of the user's LP
//   zap-out     zap out the rest of the LP, all as ADA
//   swap-back   swap half the token the first swap bought back to ADA
//
// The user is MNEMONIC account 5 (the first trader, devnet-traders.md) by
// default; --script makes it fungi-fi's txValidator, funded by the protocol
// wallet (spec/minswap-script-owner.md: fund it first with
// `just minswap-script-wallet fund ada 200000000`). The token defaults to TKN0
// (the ADA/TKN0 pool). --plan prints the commands and amounts without
// submitting anything.
//
// Devnet only: every order and batch is submitted. Each step stops the run if
// a check fails: the order must be filled (no pending order left), and the
// user's balances must move as the order promised (at least the minimum out).
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Assets, type UTxO } from "@evolution-sdk/evolution";

import { argParser, setupMinswap } from "./cli-common.js";
import { DEFAULT_MAX_BATCHER_FEE } from "./liquidity.js";
import { ADA, lpAssetName, unitOf } from "./pool.js";
import { loadTxValidator, protocolAccount, scriptOwner } from "./script-owner.js";
import { loadLedger, loadTokenConfig, TOKEN_LEDGER } from "./test-tokens.js";
import { findPool } from "./txs.js";

const STEPS = ["swap", "deposit", "withdraw", "zap-out", "swap-back"] as const;
type Step = (typeof STEPS)[number];

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const scriptFlag = has("script");
const planOnly = has("plan");
const accountArg = flag("account");
const tokenArg = flag("token") ?? "TKN0";
const stepsArg = flag("steps");
const receiverDatumArg = flag("receiver-datum");

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error(
    "usage: npx tsx minswap/user-flow.ts [--account N | --script [--receiver-datum none|hash|inline]] [--token TKNi] [--steps " +
      STEPS.join(",") +
      "] [--plan]",
  );
  process.exit(1);
}
if (argv.length > 0) usage(`unknown arguments: ${argv.join(" ")}`);
if (scriptFlag && accountArg !== undefined) usage(`no --account with --script: the protocol wallet (account ${protocolAccount()}) signs`);
if (!scriptFlag && receiverDatumArg !== undefined) usage("--receiver-datum applies with --script");
const steps = (stepsArg ? stepsArg.split(",") : [...STEPS]) as Step[];
for (const s of steps) if (!STEPS.includes(s)) usage(`unknown step "${s}"`);

const OFF_CHAIN = fileURLToPath(new URL("..", import.meta.url));
const ADA_UNIT = 1_000_000n;

// ---------- setup ----------

const { network, d, read, walletFor, networkId } = await setupMinswap(usage);
if (network !== "devnet") usage(`user-flow runs on the devnet only (this is ${network}): it submits every order and batch`);

const config = loadTokenConfig();
const spec = config.tokens.find((t) => t.label === tokenArg);
if (!spec) usage(`no test token ${tokenArg} (devnet-tokens.json has ${config.tokens.map((t) => t.label).join(", ")})`);
const policyId = loadLedger()?.tokens[String(spec.index)]?.policyId;
if (!policyId) usage(`${tokenArg} isn't minted on this devnet (${TOKEN_LEDGER})`);
const token = { policyId, tokenName: "" };
const tokenArgCli = policyId; // `<policyId>` = empty token name
const tokenUnit = unitOf(token);
const lpUnit = d.hashes.authenPolicyId + lpAssetName(ADA, token);

let holderUtxos: () => Promise<readonly UTxO.UTxO[]>;
let who: string;
const ownerFlags: string[] = [];
if (scriptFlag) {
  const v = loadTxValidator();
  if (!v.ok) usage(v.reason);
  const owner = scriptOwner(v.script, networkId);
  holderUtxos = () => read.getUtxos(owner.address);
  who = `txValidator script ${owner.hash} (fees: protocol wallet, account ${protocolAccount()})`;
  ownerFlags.push("--script");
  if (receiverDatumArg) ownerFlags.push("--receiver-datum", receiverDatumArg);
} else {
  const account = Number(accountArg ?? "5");
  const wallet = walletFor(account);
  holderUtxos = () => wallet.getWalletUtxos();
  who = `account ${account}`;
  ownerFlags.push("--account", String(account));
}

type Holdings = { ada: bigint; token: bigint; lp: bigint };
async function holdings(): Promise<Holdings> {
  const us = await holderUtxos();
  const sum = (unit: string) => us.reduce((s, u) => s + Assets.getByUnit(u.assets, unit), 0n);
  return { ada: sum("lovelace"), token: sum(tokenUnit), lp: sum(lpUnit) };
}

const fmt = (h: Holdings) => `ADA ${h.ada}, ${tokenArg} ${h.token}, LP ${h.lp}`;
const delta = (a: Holdings, b: Holdings): Holdings => ({ ada: b.ada - a.ada, token: b.token - a.token, lp: b.lp - a.lp });
const signed = (n: bigint) => (n >= 0n ? `+${n}` : `${n}`);

function cli(args: string[]): string {
  console.log(`\n$ just minswap-liquidity ${args.join(" ")}`);
  if (planOnly) return "";
  const out = execFileSync("npx", ["tsx", "minswap/liquidity-orders.ts", ...args], {
    cwd: OFF_CHAIN,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  process.stdout.write(out.replace(/^/gm, "  "));
  return out;
}

function grab(out: string, re: RegExp, what: string): bigint {
  const m = re.exec(out);
  if (!m) throw new Error(`couldn't read ${what} from the command's output`);
  return BigInt(m[1]!);
}

function check(ok: boolean, msg: string) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
  if (!ok) {
    console.error(`\nstopped: ${msg}`);
    process.exit(1);
  }
}

/** Place an order, fill it, and return the order's output and the balance change. */
async function orderAndBatch(orderArgs: string[]) {
  const before = await holdings();
  const out = cli([...orderArgs, ...ownerFlags]);
  if (planOnly) return { out, change: undefined };
  const ref = /^order ([0-9a-f]{64}#\d+)$/m.exec(out)?.[1];
  if (!ref) throw new Error("the order command printed no order reference");
  cli(["batch", "ada", tokenArgCli, ref]);
  const pending = cli(["orders", ...ownerFlags]);
  check(/^0 pending order/m.test(pending), "the order was filled (no pending orders)");
  const after = await holdings();
  const change = delta(before, after);
  console.log(`  change: ADA ${signed(change.ada)}, ${tokenArg} ${signed(change.token)}, LP ${signed(change.lp)}`);
  return { out, change };
}

// The user pays, in ADA, the batcher fee (taken from the order) and the order
// transaction's fee; 1 ADA covers the latter.
const ADA_COSTS = DEFAULT_MAX_BATCHER_FEE + ADA_UNIT;

// ---------- the steps ----------

let swapBought = 0n;

async function swap() {
  const amount = 10n * ADA_UNIT;
  const { out, change } = await orderAndBatch(["swap", "ada", String(amount), tokenArgCli]);
  if (!change) return;
  const min = grab(out, /^minimum\s+\S+ (\d+)/m, "the minimum to receive");
  swapBought = change.token;
  check(change.token >= min, `received ${change.token} ${tokenArg}, at least the minimum ${min}`);
  check(change.ada <= -amount && change.ada >= -(amount + ADA_COSTS), `paid 10 ADA plus fees (ADA ${signed(change.ada)})`);
}

async function deposit() {
  const pool = await findPool(read, d, lpAssetName(ADA, token));
  if (!pool) throw new Error(`no ADA/${tokenArg} pool`);
  const { reserveA, reserveB } = pool.view.datum;
  const have = await holdings();
  let ada = 20n * ADA_UNIT;
  let tok = (ada * reserveB) / reserveA;
  const cap = (have.token * 8n) / 10n;
  if (tok > cap) {
    tok = cap;
    ada = (tok * reserveA) / reserveB;
  }
  if (tok === 0n) throw new Error(`the user holds no ${tokenArg} to deposit: run the swap step first`);
  const { out, change } = await orderAndBatch(["deposit", "ada", String(ada), tokenArgCli, String(tok)]);
  if (!change) return;
  const min = grab(out, /^minimum LP\s+(\d+)/m, "the minimum LP");
  check(change.lp >= min, `received ${change.lp} LP, at least the minimum ${min}`);
  check(change.token <= 0n && change.token >= -tok, `paid at most ${tok} ${tokenArg} (${signed(change.token)})`);
}

async function withdraw() {
  const { lp } = await holdings();
  if (!planOnly && lp < 2n) throw new Error("the user holds no LP to withdraw: run the deposit step first");
  const half = planOnly ? "<half of the LP>" : String(lp / 2n);
  const { out, change } = await orderAndBatch(["withdraw", "ada", tokenArgCli, half]);
  if (!change) return;
  const minB = grab(out, /^expected B .*\(minimum (\d+),/m, "the minimum token out");
  const minA = grab(out, /^expected A .*\(minimum (\d+)\)/m, "the minimum ADA out");
  check(change.lp === -(lp / 2n), `gave back exactly ${lp / 2n} LP (${signed(change.lp)})`);
  check(change.token >= minB, `received ${change.token} ${tokenArg}, at least the minimum ${minB}`);
  check(change.ada >= minA - ADA_COSTS, `received about ${minA} lovelace or more, less fees (ADA ${signed(change.ada)})`);
}

async function zapOut() {
  const { lp } = await holdings();
  if (!planOnly && lp === 0n) throw new Error("the user holds no LP to zap out: run the deposit step first");
  const { out, change } = await orderAndBatch(["zap-out", "ada", tokenArgCli, "all", "ada"]);
  if (!change) return;
  const min = grab(out, /^minimum\s+\S+ (\d+)/m, "the minimum to receive");
  check(change.lp === -lp, `gave back all ${lp} LP (${signed(change.lp)})`);
  check(change.token === 0n, `received no ${tokenArg} (all as ADA)`);
  check(change.ada >= min - ADA_COSTS, `received at least ${min} lovelace, less fees (ADA ${signed(change.ada)})`);
}

async function swapBack() {
  const { token: held } = await holdings();
  const amount = swapBought > 0n ? swapBought / 2n : held / 10n;
  if (!planOnly && amount === 0n) throw new Error(`the user holds no ${tokenArg} to swap back`);
  const { out, change } = await orderAndBatch(["swap", tokenArgCli, planOnly ? "<half the first swap's token>" : String(amount), "ada"]);
  if (!change) return;
  const min = grab(out, /^minimum\s+\S+ (\d+)/m, "the minimum to receive");
  check(change.token === -amount, `paid exactly ${amount} ${tokenArg} (${signed(change.token)})`);
  check(change.ada >= min - ADA_COSTS, `received at least ${min} lovelace, less fees (ADA ${signed(change.ada)})`);
}

const run: Record<Step, () => Promise<void>> = { swap, deposit, withdraw, "zap-out": zapOut, "swap-back": swapBack };

console.log(`network   ${network}`);
console.log(`user      ${who}`);
console.log(`pool      ADA/${tokenArg} (${policyId})`);
console.log(`steps     ${steps.join(" → ")}${planOnly ? "  (plan only: nothing is submitted)" : ""}`);
const start = await holdings();
console.log(`holds     ${fmt(start)}`);
if (!planOnly) {
  // A leftover order would be counted as this run's; fill or cancel it first.
  const pending = cli(["orders", ...ownerFlags]);
  const refs = [...pending.matchAll(/^\s+([0-9a-f]{64}#\d+)/gm)].map((m) => m[1]!);
  if (refs.length > 0) {
    console.error(
      `\nstopped: the user has ${refs.length} pending order(s). Fill them (the batch takes orders of the same pool) or cancel them, then run again:\n` +
        refs.map((r) => `  just -f off-chain/Justfile minswap-liquidity batch ada <token> ${r}\n`).join("") +
        `  just -f off-chain/Justfile minswap-liquidity cancel ${refs.join(" ")} ${ownerFlags.join(" ")}`,
    );
    process.exit(1);
  }
}
if (scriptFlag && !planOnly && start.ada < 60n * ADA_UNIT) {
  usage(`the script holds ${start.ada} lovelace: fund it first (just -f off-chain/Justfile minswap-script-wallet fund ada 200000000)`);
}

for (const s of steps) {
  console.log(`\n=== ${s} ===`);
  await run[s]();
}
const end = await holdings();
console.log(`\nholds     ${fmt(end)}`);
const total = delta(start, end);
console.log(`overall   ADA ${signed(total.ada)}, ${tokenArg} ${signed(total.token)}, LP ${signed(total.lp)}`);
console.log(planOnly ? "\nplan only: nothing was submitted." : `\nall ${steps.length} step(s) passed.`);
