// The vault, trading on Minswap: on the devnet, or on preprod (spec/vault.md).
//
//   npx tsx vault/cli.ts <command> … [--vault conservative|balanced|aggressive]
//                                         (from off-chain/; or `just vault …`)
//
// There can be three vaults, one for each strategy (vaults.ts). A command is about the
// balanced one, unless --vault names another. The keeper follows all that there are.
//
// Setup, once for each chain (it goes on where it stopped, and after a new build of the
// contracts it upgrades the vault, if only the scripts that run it have changed):
//   setup [--pools TKN0,TKN1] [--stakes TKN4,TKN5] [--ada 1000] [--escape-minutes N] [--new]
//         --stakes: pools of less trusted tokens, with a lower limit (aggressive only)
//
// Everything at once, with a check after each step:
//   flow [--pool TKN0] [--deposit 500] [--ada 200] [--account 5]
//
// The manager (account 4):
//   status
//   prices [--times 1.05]                 publish the pools' spot prices as the oracle's
//   send <action> <TKNi> <amount> …       zap-in | zap-out | remove | swap; several at once
//        [--slippage 1] [--killable]
//   collect [--donations]                 take in what Minswap returned
//   cancel                                cancel the vault's orders on Minswap
//   settle                                value the vault, and fill users' orders
//   params [--paused true|false] [--escape-minutes N]
//   add-pools <TKNi> [<TKNj> …] [--stakes <TKNk>,…]
//                                         list more of Minswap's Ada pools, after those it has
//   keeper [--porcini http://127.0.0.1:3000] [--every 60] [--yes]
//                                         do what Porcini decides, and ask before each transaction
//                                         (--yes: agree to all of them, without anyone there)
//   scenario [deposit] [invest] [withdraw] [runaway] [return]   (all, in this order)
//            [--pool TKN0] [--trend down] [--timeout 20] [--account 5]
//                                         users and traders do something, and the vault should react
//
// Minswap's batcher (account 1):
//   batch                                 fill the vault's orders
//
// A user (--account N, 5 by default):
//   deposit <ada>    withdraw <shares|all>    cancel-order    exit <shares|all>
//   `collect --as N` and `cancel --as N` do it as anyone, once the manager is gone
//
// Amounts: Ada in Ada ("12.5"), everything else in the smallest unit; `all` is all that
// the vault (or the user) has. --dry-run builds and evaluates the first transaction, and
// doesn't submit it.
//
// On preprod nothing is sent without --submit, except by the keeper, which asks each time.
// Pools are named by their token there, <policyId>.<nameHex>, and `setup` needs --pools.
// Minswap's own batchers fill the orders: `batch` waits for them. No `flow` or `scenario`.
//
// Never mainnet: its oracle is a wallet, and the contracts aren't audited.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { Address, Assets, Transaction, TransactionHash, type Client } from "@evolution-sdk/evolution";

import { argParser, parseAsset, setupMinswap } from "../minswap/cli-common.js";
import type { Asset } from "../minswap/data.js";
import type { Value } from "../minswap/liquidity.js";
import { deployedDir, DEVNET_DIR, fetchReferenceScripts } from "../minswap/network.js";
import { ADA, lpAssetName, unitOf } from "../minswap/pool.js";
import { protocolAccount } from "../minswap/script-owner.js";
import { loadLedger, loadProjectBlueprint, loadTokenConfig, PROJECT_BLUEPRINT } from "../minswap/test-tokens.js";
import { findPool, signAndSubmitTx } from "../minswap/txs.js";
import { latestBlockTimeMs, topupOnDevnet } from "../src/node.js";
import { defaultParams, percent } from "./config.js";
import type { ParamsDatum, Rational } from "./data.js";
import { runFlow } from "./flow.js";
import { parseDecision, reasonsOf, runKeeper, type Answer } from "./keeper.js";
import { depositFor, printResults, runScenario, SCENES, type Market, type Scene } from "./scenario.js";
import type { DexAction, PricedPool } from "./plan.js";
import { deriveVault, WITHDRAW_SCRIPTS } from "./scripts.js";
import {
  createVault,
  openVault,
  publishVaultRefs,
  receiptOf,
  registerVault,
  type Receipt,
  type Review,
  type SessionConfig,
  type Step,
  type Submit,
} from "./session.js";
import { deskAddress, readVault, refOf, runsWith } from "./txs.js";
import { DEFAULT_VAULT, isVaultId, recordName, VAULT_IDS, VAULTS, type VaultId } from "./vaults.js";

type Wallet = Client.SigningClient;

/** What deploy.ts and this keep about the vault of this chain. */
type State = {
  /** The UTxO that the one-shot policy, so every script, comes from. */
  seed: string;
  /** Hash of the vault's script, to notice that the contracts were rebuilt. */
  vault: string;
  pools: string[];
  /** The scripts registered for withdrawals. In older files, the transaction that did it. */
  registered?: string[] | string;
  /** Where everything is, for those who only read the chain: Porcini (spec/porcini.md). */
  onChain?: OnChain;
  txs: { label: string; txHash: string; at: string }[];
};

/** Addresses in bech32, and tokens as units: policy id + name, in hex. */
type OnChain = {
  paramsAddress: string;
  vaultAddress: string;
  /** Where users' orders wait. */
  orderAddress: string;
  /** Where the price feeds are. */
  feedsAddress: string;
  paramsToken: string;
  vaultToken: string;
  shareToken: string;
};

const BATCHER_ACCOUNT = 1;
const USER_ACCOUNT = 5;
const COMMANDS = [
  "setup", "flow", "status", "prices", "send", "collect", "cancel", "settle", "params", "add-pools", "batch",
  "deposit", "withdraw", "cancel-order", "exit", "keeper", "scenario",
] as const;

function usage(msg?: string): never {
  if (msg) console.error(`${msg}\n`);
  console.error(`usage: npx tsx vault/cli.ts <${COMMANDS.join("|")}> …\nThe arguments are at the top of vault/cli.ts, and in spec/vault.md.`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const dryRunFlag = has("dry-run");
const submitFlag = has("submit");
const opts = {
  vault: flag("vault"),
  pools: flag("pools"),
  stakes: flag("stakes"),
  pool: flag("pool"),
  ada: flag("ada"),
  deposit: flag("deposit"),
  escape: flag("escape-minutes"),
  fresh: has("new"),
  account: flag("account"),
  as: flag("as"),
  times: flag("times"),
  slippage: flag("slippage"),
  killable: has("killable"),
  donations: has("donations"),
  paused: flag("paused"),
  porcini: flag("porcini"),
  every: flag("every"),
  yes: has("yes"),
  trend: flag("trend"),
  timeout: flag("timeout"),
};
const [command, ...rest] = argv;
if (!(COMMANDS as readonly string[]).includes(command ?? "")) usage(command && `unknown command "${command}"`);
const unknown = rest.find((a) => a.startsWith("--"));
if (unknown) usage(`unknown option ${unknown}`);
if (process.argv.at(-1) === "--vault") usage("--vault needs a name");
if (opts.vault !== undefined && !isVaultId(opts.vault)) usage(`unknown vault "${opts.vault}": they are ${VAULT_IDS.join(", ")}`);
/** The vault that the command is about. */
const vaultId = (opts.vault as VaultId | undefined) ?? DEFAULT_VAULT;
const plan = VAULTS[vaultId];
if (opts.stakes !== undefined && command !== "setup" && command !== "add-pools") usage("--stakes is for setup and add-pools");
if (opts.stakes !== undefined && !plan.stakes) usage(`the ${plan.label} vault has no small stakes: --stakes is for --vault aggressive`);
const stakeLabels = opts.stakes?.split(",") ?? [];
/** How to run a command for a vault. */
const just = (x: string, id: VaultId = vaultId) => `just vault ${x}${id === DEFAULT_VAULT ? "" : ` --vault ${id}`}`;
if (opts.yes && command !== "keeper") usage("--yes is for the keeper");
if (command !== "send" && command !== "scenario" && command !== "add-pools" && rest.length > (["deposit", "withdraw", "exit"].includes(command!) ? 1 : 0)) usage(`too many arguments: ${rest.join(" ")}`);

/** A decimal number as a fraction, without going through a float. */
function decimal(s: string, what: string): Rational {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) usage(`bad ${what} "${s}"`);
  const digits = m![2] ?? "";
  return { num: BigInt(m![1]! + digits), den: 10n ** BigInt(digits.length) };
}
function scaled(s: string | undefined, by: bigint, what: string): bigint {
  if (s === undefined) usage(`${what} is missing`);
  const { num, den } = decimal(s!, what);
  if ((num * by) % den !== 0n) usage(`${what} "${s}" has too many decimals`);
  return (num * by) / den;
}
const adaArg = (s: string | undefined, what: string) => scaled(s, 1_000_000n, what);
const accountArg = (s: string | undefined, otherwise: number) => {
  if (s === undefined) return otherwise;
  if (!/^\d+$/.test(s)) usage(`bad account "${s}"`);
  return Number(s);
};

const ada = (n: bigint) => `${n < 0n ? "-" : ""}${(n < 0n ? -n : n) / 1_000_000n}.${String((n < 0n ? -n : n) % 1_000_000n).padStart(6, "0")} ADA`;
const percentOf = (r: Rational) => `${(Number(r.num) / Number(r.den)) * 100}%`;
const line = (name: string, value: unknown) => console.log(`${name.padEnd(14)}${value}`);

// ---------- the chain ----------

const { env, network, loaded, d, networkId, horizonMs, read, walletFor } = await setupMinswap(usage);
if (network !== "devnet" && network !== "preprod") usage(`the vault's commands are for the devnet and preprod only (this is ${network})`);
const onDevnet = network === "devnet";
if (!onDevnet && (command === "flow" || command === "scenario")) usage(`${command} is for the devnet only: it needs our own batcher and traders`);
/** The keeper asks about each transaction, so it needs no --submit. */
const dryRun = dryRunFlag || (!onDevnet && !submitFlag && command !== "keeper");
/**
 * A year, so that on preprod the manager never has to show that they're there. The devnet's
 * 15 minutes are for testing what happens without them.
 */
const PUBLIC_ESCAPE_TIMEOUT = 365n * 86_400_000n;
const STATE_DIR = onDevnet ? DEVNET_DIR : deployedDir(network);
const stateFile = (id: VaultId) => `${STATE_DIR}${recordName(id)}`;
const project = loadProjectBlueprint();
if (!project) usage(`${PROJECT_BLUEPRINT} is missing: build the on-chain component first (just build)`);

const manager = walletFor(protocolAccount());
const loadState = (id: VaultId = vaultId): State | undefined => (existsSync(stateFile(id)) ? (JSON.parse(readFileSync(stateFile(id), "utf8")) as State) : undefined);
const saveState = (s: State, id: VaultId = vaultId) => {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(stateFile(id), `${JSON.stringify(s, null, 2)}\n`);
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the indexer shows a transaction: what it spent is gone, and some of what it
 * made is there (not all: someone may have spent an output already).
 */
async function awaitIndexer(tx: Transaction.Transaction, txHash: string, wallet: Wallet, everyMs = 500, timeoutMs = 30_000): Promise<boolean> {
  const places = new Map([[Address.toBech32(await wallet.address()), await wallet.address()]]);
  for (const o of tx.body.outputs) places.set(Address.toBech32(o.address as Address.Address), o.address as Address.Address);
  const spent = new Set(tx.body.inputs.map(refOf));
  for (let i = 0; i < timeoutMs / everyMs; i++) {
    try {
      const utxos = (await Promise.all([...places.values()].map((a) => read.getUtxos(a)))).flat();
      if (!utxos.some((u) => spent.has(refOf(u))) && utxos.some((u) => TransactionHash.toHex(u.transactionId) === txHash)) return true;
    } catch (e) {
      // It was sent, so one failed look is no reason to stop: a public API may refuse a few
      if (onDevnet) throw e;
    }
    await sleep(everyMs);
  }
  return false;
}

/**
 * On a public network, the addresses say it first: Demeter may take up to 10 minutes to find
 * a transaction by its hash. Blocks can be minutes apart.
 */
async function awaitPublic(tx: Transaction.Transaction, txHash: string, wallet: Wallet) {
  if (!(await awaitIndexer(tx, txHash, wallet, 5_000, 600_000))) {
    throw new Error(`${txHash} isn't on chain after 10 minutes. It may still get there: look it up before you send anything else`);
  }
  // Demeter's answers can be 20 s old, each on its own
  if (env.provider.kind === "blockfrost" && env.provider.name === "Demeter") await sleep(20_000);
}

/** Sends the transactions of a vault, and keeps a record of them. */
const submitFor = (id: VaultId): Submit => async (label, wallet, tx) => {
  if (dryRun) {
    const r = receiptOf(label, "", Transaction.toCBORBytes(tx).length, tx);
    console.log(`${label}: fee ${ada(r.fee)}, ${r.size} bytes unsigned, ${r.mem} mem, ${r.steps} steps`);
    console.log(`dry run: not submitted${dryRunFlag ? "" : `. With --submit, it's sent to ${network}`}`);
    process.exit(0);
  }
  const hash = await signAndSubmitTx(wallet, tx);
  const txHash = TransactionHash.toHex(hash);
  process.stdout.write(`${label}: ${txHash} … `);
  if (onDevnet) {
    await read.awaitTx(hash, 1_000, 120_000);
    if (!(await awaitIndexer(tx, txHash, wallet))) console.warn("the indexer doesn't show this transaction after 30 s: going on");
  } else await awaitPublic(tx, txHash, wallet);
  const r = receiptOf(label, txHash, Transaction.toCBORBytes(tx).length, tx);
  console.log(`confirmed (fee ${ada(r.fee)}${r.mem > 0n ? `, ${r.mem} mem, ${r.steps} steps` : ""})`);
  const state = loadState(id);
  if (state) saveState({ ...state, txs: [...state.txs, { label, txHash, at: new Date().toISOString() }] }, id);
  return r;
};

// ---------- pools by name ----------

const ledger = onDevnet ? loadLedger() : undefined;
function tokenOf(label: string): Asset {
  if (!onDevnet) {
    const asset = parseAsset(label, usage);
    if (asset.policyId === "") usage("name a pool by its token: each is a pool with Ada");
    return asset;
  }
  const spec = loadTokenConfig().tokens.find((t) => t.label === label);
  const policyId = spec && ledger?.tokens[String(spec.index)]?.policyId;
  if (!policyId) usage(`${label} isn't a test token of this devnet (just minswap-tokens list)`);
  return { policyId: policyId!, tokenName: "" };
}
const labelOf = (a: Asset) =>
  loadTokenConfig().tokens.find((t) => ledger?.tokens[String(t.index)]?.policyId === a.policyId)?.label ?? unitOf(a);

// ---------- setup ----------

const config = async (seed: string, id: VaultId = vaultId): Promise<SessionConfig> => ({
  read,
  manager,
  scripts: deriveVault(project!, seed, networkId),
  d,
  minswapRefs: await fetchReferenceScripts(read, loaded, ["pool", "order", "poolBatching"]),
  submit: submitFor(id),
  clock: () => BigInt(Date.now()),
  horizonMs,
  tip: onDevnet ? undefined : () => latestBlockTimeMs(env.provider),
});

const isLive = async (c: SessionConfig) =>
  (await read.getUtxos(c.scripts.addresses.params)).some((u) => Assets.getByUnit(u.assets, unitOf(c.scripts.tokens.params)) > 0n);

async function topUp(wallet: Wallet, needed: bigint) {
  const has = (await wallet.getWalletUtxos()).reduce((s, u) => s + Assets.lovelaceOf(u.assets), 0n);
  if (has >= needed) return;
  if (!onDevnet) usage(`the wallet has ${ada(has)}, and needs ${ada(needed)}: send it the rest from the ${network} faucet, to ${Address.toBech32(await wallet.address())}`);
  if (dryRun) usage(`the wallet has ${ada(has)}, and needs ${ada(needed)}: run it without --dry-run, so that the faucet can pay`);
  const address = Address.toBech32(await wallet.address());
  const amount = Number((needed - has) / 1_000_000n) + 100;
  if (!(await topupOnDevnet(env.provider, address, amount))) usage(`the wallet needs ${ada(needed)}, and YACI_ADMIN_URL isn't set to ask the faucet: ${address}`);
  console.log(`faucet: ${amount} ADA to ${address}`);
  for (let i = 0; i < 60; i++) {
    const now = (await wallet.getWalletUtxos()).reduce((s, u) => s + Assets.lovelaceOf(u.assets), 0n);
    if (now >= needed) return;
    await sleep(500);
  }
  throw new Error("the faucet's Ada doesn't show after 30 s");
}

/** What nothing here can check (yieldStrategies.md, "Before a less trusted token is listed"). */
function remindOfChecks(stakes: readonly string[]) {
  if (onDevnet || stakes.length === 0) return;
  console.log("Before you list a less trusted token, check by hand that nobody can mint more of it, and that no few wallets hold most of it or of the pool's liquidity.");
}

async function setup() {
  const seedAda = adaArg(opts.ada ?? "1000", "--ada");
  let state = opts.fresh ? undefined : loadState();
  let c = state && (await config(state.seed));
  let live = c !== undefined && (await isLive(c));

  if (!live) {
    // Nothing on this chain: a first run, a devnet that was reset, rebuilt contracts, or
    // a genesis that failed. Any UTxO will do as the seed.
    if (!onDevnet && !opts.pools) usage("setup needs --pools <policyId>.<nameHex>,… here: the token of each Ada pool on Minswap");
    const core = opts.pools?.split(",") ?? [...plan.devnet.pools];
    const stakes = opts.stakes !== undefined || opts.pools !== undefined ? stakeLabels : [...plan.devnet.stakes];
    const labels = [...core, ...stakes];
    if (new Set(labels).size !== labels.length) usage("--pools and --stakes have the same pool twice");
    if (stakes.length > (plan.stakes?.atMost ?? 0)) usage(`the ${plan.label} vault can have ${plan.stakes?.atMost ?? 0} small stakes`);
    remindOfChecks(stakes);
    const tokens = labels.map(tokenOf);
    const prices: Rational[] = [];
    for (const [i, token] of tokens.entries()) {
      const pool = await findPool(read, d, lpAssetName(ADA, token));
      if (!pool) usage(`there is no ADA/${labels[i]} pool on ${onDevnet ? "this devnet (just minswap pools)" : network}`);
      prices.push({ num: pool!.view.datum.reserveA, den: pool!.view.datum.reserveB });
    }
    await topUp(manager, seedAda + 300_000_000n);
    const seed = (await manager.getWalletUtxos())
      .filter((u) => u.scriptRef === undefined)
      .sort((a, b) => (Assets.lovelaceOf(a.assets) < Assets.lovelaceOf(b.assets) ? 1 : -1))[0]!;
    c = await config(refOf(seed));
    const defaults = defaultParams({ scripts: c.scripts, d, treasury: await manager.address(), pools: tokens.slice(0, core.length), stakes: tokens.slice(core.length), vault: vaultId });
    const escapeTimeout = opts.escape !== undefined ? scaled(opts.escape, 60_000n, "--escape-minutes") : onDevnet ? defaults.escapeTimeout : PUBLIC_ESCAPE_TIMEOUT;
    const params: ParamsDatum = { ...defaults, escapeTimeout };
    // Saved first: without the seed, a vault that was created couldn't be found again.
    if (!dryRun) saveState({ seed: refOf(seed), vault: c.scripts.hashes.vault, pools: labels, txs: [] });
    await createVault(c, seed, { params, seedAda, prices });
    live = true;
  } else {
    console.log(`the ${plan.label} vault is on this chain already (${stateFile(vaultId)}); --new makes another one`);
    if (opts.pools ?? opts.stakes ?? opts.ada ?? opts.escape) console.log("its pools, Ada and params are left as they are");
  }

  await publishVaultRefs(c!);
  state = loadState()!;
  const s = await openVault(c!);
  const { datum } = (await s.state()).params;
  const running = [...datum.actions, ...(datum.dexOwner ? [datum.dexOwner.hash] : [])];
  const registered = typeof state.registered === "string" ? running : (state.registered ?? []);
  const { hashes } = c!.scripts;
  const missing = WITHDRAW_SCRIPTS.filter((name) => !registered.includes(hashes[name]));
  if (missing.length > 0) {
    await registerVault(c!, missing);
    saveState({ ...loadState()!, registered: [...registered, ...missing.map((name) => hashes[name])] });
  }
  if (!runsWith(c!.scripts, datum)) await s.upgrade();
  await status();
}

/** Keep `onChain` right: a vault from before it was there has none, and an upgrade moves users' orders. */
async function recordOnChain({ scripts }: SessionConfig, id: VaultId) {
  const { addresses, tokens, shares } = scripts;
  const onChain: OnChain = {
    paramsAddress: Address.toBech32(addresses.params),
    vaultAddress: Address.toBech32(addresses.vault),
    orderAddress: Address.toBech32(addresses.order),
    feedsAddress: Address.toBech32(deskAddress(await manager.address())),
    paramsToken: unitOf(tokens.params),
    vaultToken: unitOf(tokens.vault),
    shareToken: unitOf(shares),
  };
  const state = loadState(id)!;
  if (JSON.stringify(state.onChain) !== JSON.stringify(onChain)) saveState({ ...state, onChain }, id);
}

async function open(review?: Review, id: VaultId = vaultId) {
  const state = loadState(id);
  const { label } = VAULTS[id];
  if (!state) usage(`there is no ${label} vault on ${onDevnet ? "this devnet" : network} yet: run \`${just("setup", id)}\``);
  const c = { ...(await config(state!.seed, id)), review };
  if (!(await isLive(c))) {
    usage(
      c.scripts.hashes.vault === state!.vault
        ? `the ${label} vault of ${recordName(id)} isn't on this chain (was the devnet reset?): run \`${just("setup", id)}\``
        : `the contracts were rebuilt since the ${label} vault was made, so it has other scripts: run \`${just("setup", id)}\` for a new one`,
    );
  }
  if (!runsWith(c.scripts, (await readVault(read, c.scripts)).params.datum)) {
    usage(`the contracts were rebuilt since the ${label} vault was made: run \`${just("setup", id)}\`, which lets the new scripts run the same vault`);
  }
  if (!dryRun) await recordOnChain(c, id);
  return openVault(c);
}

// ---------- commands ----------

async function status() {
  const s = await open();
  const { params, vault, returns } = await s.state();
  const { datum, value } = vault;
  const names = new Map<string, string>([["lovelace", "ADA"]]);
  for (const p of params.datum.pools) {
    names.set(unitOf(p.assetB), labelOf(p.assetB));
    names.set(unitOf(p.lpAsset), `LP ADA/${labelOf(p.assetB)}`);
  }
  const show = (v: Value) =>
    Object.entries(v)
      .filter(([unit]) => unit !== unitOf(s.scripts.tokens.vault))
      .map(([unit, q]) => (unit === "lovelace" ? ada(q) : `${q} ${names.get(unit) ?? unit}`))
      .join(", ");

  console.log();
  line("strategy", `${plan.label}; at least ${percentOf(params.datum.minBuffer)} in ADA, at most ${percentOf(params.datum.maxSlippage)} lost in a trade`);
  line("vault", Address.toBech32(s.scripts.addresses.vault));
  line("shares", `${datum.totalShares} of ${unitOf(s.scripts.shares)}`);
  line("NAV", `${ada(datum.nav)} at the last settlement`);
  line("invested", `${ada(datum.invested)}, at a cost of ${ada(datum.cost)}`);
  line("holds", show(value));
  const left = datum.lastActivity + params.datum.escapeTimeout - BigInt(Date.now());
  line("manager", `last active ${new Date(Number(datum.lastActivity)).toISOString()}; ${left > 0n ? `users can leave alone in ${left / 1000n} s` : "users can leave alone"}`);
  if (params.datum.paused) line("paused", "no deposits");
  for (const [i, p] of await s.pools()) {
    const { reserveA, reserveB } = p.view.datum;
    const off = (Number(reserveA * p.price.den - p.price.num * reserveB) / Number(p.price.num * reserveB)) * 100;
    line(`pool ${i}`, `ADA/${labelOf(p.config.assetB)}: spot ${off.toFixed(2)}% from the oracle's price, which is ${(BigInt(Date.now()) - p.publishedAt) / 1000n} s old; at most ${percentOf(p.config.maxWeight)} of the NAV`);
  }
  for (const [i, o] of datum.pending.entries()) line(`in flight ${i}`, `sent ${show(o.sent)}, for at least ${show(o.minReturn)}`);
  for (const u of returns) {
    const v: Value = {};
    for (const unit of Assets.getUnits(u.assets)) v[unit] = Assets.getByUnit(u.assets, unit);
    line("to collect", `${refOf(u)}: ${show(v)}`);
  }
  line("on Minswap", `${(await s.dexOrders()).length} order(s) waiting for a batcher`);
  for (const o of await s.userOrders()) {
    const { action } = o.order;
    line("user order", `${refOf(o.utxo)}: ${action.type === "Deposit" ? `deposit ${ada(action.lovelace)}` : `withdraw ${action.shares} shares`}`);
  }
}

async function send() {
  if (rest.length === 0 || rest.length % 3 !== 0) usage("send takes <action> <TKNi> <amount>, once or more");
  const s = await open();
  const { params, vault } = await s.state();
  const actions: DexAction[] = [];
  for (let i = 0; i < rest.length; i += 3) {
    const [type, label, amount] = rest.slice(i, i + 3) as [string, string, string];
    if (type !== "zap-in" && type !== "zap-out" && type !== "remove" && type !== "swap") usage(`unknown action "${type}"`);
    const token = unitOf(tokenOf(label));
    const pool = params.datum.pools.findIndex((p) => unitOf(p.assetB) === token);
    if (pool < 0) usage(`the vault has no ADA/${label} pool: its pools are ${params.datum.pools.map((p) => labelOf(p.assetB)).join(", ")}`);
    const unit = type === "swap" ? token : unitOf(params.datum.pools[pool]!.lpAsset);
    if (type === "zap-in" && amount === "all") usage("zap-in takes an amount of Ada: the vault must keep some");
    actions.push({
      type: type as DexAction["type"],
      pool,
      amount: type === "zap-in" ? adaArg(amount, "amount") : amount === "all" ? (vault.value[unit] ?? 0n) : scaled(amount, 1n, "amount"),
    });
  }
  const slippageBps = opts.slippage === undefined ? undefined : scaled(opts.slippage, 100n, "--slippage");
  const { plan } = await s.rebalance(actions, {
    options: { ...(opts.killable && { killable: true }), ...(slippageBps !== undefined && { slippageBps }) },
  });
  console.log(`${plan.orders.length} order(s) on Minswap. ${onDevnet ? "Fill them with" : "Minswap's batchers fill them: wait with"} \`${just("batch")}\`, and then \`${just("collect")}\`.`);
}

/** Signs as a user; gets Ada from the faucet if it has too little. */
async function user(needed = 10_000_000n) {
  const wallet = walletFor(accountArg(opts.account, USER_ACCOUNT));
  await topUp(wallet, needed);
  return wallet;
}

async function sharesOf(wallet: Wallet, unit: string, arg: string | undefined) {
  const has = (await wallet.getWalletUtxos()).reduce((s, u) => s + Assets.getByUnit(u.assets, unit), 0n);
  const n = arg === "all" ? has : scaled(arg, 1n, "shares");
  if (n <= 0n || n > has) usage(`the wallet has ${has} shares`);
  return n;
}

const asAnyone = () => (opts.as === undefined ? undefined : walletFor(accountArg(opts.as, USER_ACCOUNT)));
const FEE = 1_000_000n;

// ---------- the keeper ----------

/** What a transaction does, for who has to agree to it. */
function describe(step: Step, receipt: Receipt): string[] {
  const token = (a: Asset) => labelOf(a);
  const amount = (pool: PricedPool, unit: string, q: bigint) =>
    unit === "lovelace" ? ada(q) : `${q} ${unit === unitOf(pool.config.lpAsset) ? `LP ADA/${token(pool.config.assetB)}` : token(pool.config.assetB)}`;
  const values = (pool: PricedPool, v: Value) => Object.entries(v).map(([unit, q]) => amount(pool, unit, q)).join(" and ");
  const lines: string[] = [];
  switch (step.type) {
    case "prices":
      for (const { pool, after } of step.feeds) {
        const change = (Number(after.num * pool.price.den - pool.price.num * after.den) / Number(pool.price.num * after.den)) * 100;
        lines.push(`publish the price of ${token(pool.config.assetB)}: the pool's own, ${change >= 0 ? "+" : ""}${change.toFixed(2)}% from the last one`);
      }
      break;
    case "rebalance":
      if (step.collected > 0) lines.push(`take in ${step.collected} output(s) that Minswap returned`);
      if (step.fee > 0n) lines.push(`pay the treasury a performance fee of ${ada(step.fee)}`);
      if (step.feeLeft) lines.push(`pay no performance fee now, as it can't be worked out: ${step.feeLeft}`);
      for (const { action, pool, minReturn, expected, value } of step.orders) {
        const sold = action.type === "zap-in" ? "lovelace" : unitOf(action.type === "swap" ? pool.config.assetB : pool.config.lpAsset);
        const overhead = (value.lovelace ?? 0n) - (sold === "lovelace" ? action.amount : 0n);
        lines.push(`${action.type} on ADA/${token(pool.config.assetB)} (pool ${pool.index}): send ${amount(pool, sold, action.amount)}, with ${ada(overhead)} for the batcher and the return`);
        lines.push(`  get about ${values(pool, expected)}, and no less than ${values(pool, minReturn)}`);
      }
      break;
    case "settle":
      lines.push(`value the vault at ${ada(step.nav)}`);
      for (const f of step.fills) lines.push(f.lovelace >= 0n ? `fill a deposit of ${ada(f.lovelace)}, for ${f.shares} shares` : `fill a withdrawal of ${-f.shares} shares, for ${ada(-f.lovelace)}`);
      if (step.fills.length === 0) lines.push("fill no user order: it only shows that the manager is there");
      for (const x of step.skipped) lines.push(`leave out ${x}`);
      break;
    case "cancel":
      lines.push(`cancel ${step.orders} order(s) on Minswap: what they hold comes back to the vault`);
  }
  return [...lines, `network fee ${ada(receipt.fee)}, from the manager's wallet`];
}

/** Ask on the terminal. Ctrl-C and the end of the input are "quit"; only a "y" is a yes. */
async function askOnTerminal(step: Step, receipt: Receipt): Promise<Answer> {
  for (const l of describe(step, receipt)) console.log(`  - ${l}`);
  for (;;) {
    const shown = Date.now();
    const answer = await new Promise<string>((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on("SIGINT", () => rl.close());
      rl.on("close", () => resolve("q"));
      rl.question("Send it? [y]es, [n]ot now, [q]uit: ", (a) => {
        resolve(a.trim().toLowerCase());
        rl.close();
      });
    });
    if (answer === "q" || answer === "quit") return "quit";
    // Typed before the question was there, so it's an answer to something else
    if (Date.now() - shown < 250) continue;
    if (answer === "y" || answer === "yes") return "yes";
    if (answer === "n" || answer === "no") return "no";
  }
}

/** Agree to everything, and say to what (`keeper --yes`). */
async function agree(step: Step, receipt: Receipt): Promise<Answer> {
  for (const l of describe(step, receipt)) console.log(`  - ${l}`);
  console.log("Sending it (--yes)");
  return "yes";
}

const PORCINI = (opts.porcini ?? (process.env.PORCINI_URL?.trim() || "http://127.0.0.1:3000")).replace(/\/+$/, "");

const START_PORCINI = `just -f porcini/Justfile ${onDevnet ? "dev" : network}`;

/** What Porcini decides now for a vault, as it came. It has to be on the same network, and about the same vault. */
async function askPorcini(id: VaultId = vaultId): Promise<unknown> {
  let r: Response;
  try {
    r = await fetch(`${PORCINI}/vaults/${id}/decision`, { signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new Error(`Porcini doesn't answer at ${PORCINI}: start it with \`${START_PORCINI}\``, { cause: e });
  }
  const body: unknown = await r.json().catch(() => undefined);
  if (r.status === 404 && (body as { error?: string } | undefined)?.error === "not found") {
    throw new Error(`the Porcini at ${PORCINI} is from before there were several vaults: stop it, and start it again with \`${START_PORCINI}\``);
  }
  if (!r.ok) throw new Error(`Porcini can't decide: ${(body as { error?: string } | undefined)?.error ?? `HTTP ${r.status}`}`);
  const its = (body as { network?: unknown } | undefined)?.network;
  if (its !== network) throw new Error(`the Porcini at ${PORCINI} is on ${typeof its === "string" ? its : "an unknown network"}, and this vault is on ${network}: start the right one with \`${START_PORCINI}\``);
  const strategy = (body as { strategy?: unknown }).strategy;
  if (strategy !== id) throw new Error(`Porcini answered for ${typeof strategy === "string" ? `the ${strategy}` : "an unknown"} vault, and not for the ${id} one`);
  return body;
}

/** Ctrl-C or SIGTERM stops, and a second one exits at once. `just` or npx may pass the first on again, so that one doesn't count. */
function onInterrupt(message: string, stop: () => void) {
  let first: number | undefined;
  const interrupted = () => {
    if (first !== undefined) {
      if (Date.now() - first > 1_000) process.exit(130);
      return;
    }
    first = Date.now();
    console.log(`\n${message}`);
    stop();
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
}

async function keeper() {
  if (dryRun) usage("the keeper has no --dry-run: it shows each transaction, and sends nothing without a yes");
  if (!opts.yes && !process.stdin.isTTY) usage("the keeper asks before each transaction, so it has to run in a terminal (or agree to all of them with --yes)");
  const ids = opts.vault !== undefined ? [vaultId] : VAULT_IDS.filter((id) => loadState(id) !== undefined);
  if (ids.length === 0) usage(`there is no vault on ${onDevnet ? "this devnet" : network} yet: run \`${just("setup")}\``);
  // Each look is a dozen requests or more, and public APIs count them: there, more vaults
  // means that each has its turn less often. On the devnet, each has one every minute, as often as Porcini polls.
  const everyMs = opts.every !== undefined ? Number(scaled(opts.every, 1_000n, "--every")) : onDevnet ? 60_000 / ids.length : 60_000;
  if (everyMs < 1_000) usage("--every takes a second or more");

  let stop = false;
  let wake = () => {};
  onInterrupt("stopping (again to not wait for the transaction that is on its way, if there is one)", () => {
    stop = true;
    wake();
  });
  console.log(`Following ${PORCINI} for the ${ids.join(", ")} vault${ids.length > 1 ? "s, in turns" : ""}, as the manager: ${opts.yes ? "everything it decides is sent, without asking" : "nothing is sent without a yes"}. Ctrl-C stops.`);
  const loop = {
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        wake = () => (clearTimeout(t), resolve());
      }),
    stopped: () => stop,
  };
  await runKeeper(
    ids.map((id) => ({
      ...loop,
      now: Date.now,
      open: (review) => open(review, id),
      decision: () => askPorcini(id),
      ask: opts.yes ? agree : askOnTerminal,
      log: (l) => {
        // Which vault it's about, after the empty lines that set it apart
        console.log(ids.length > 1 ? l.replace(/^\n*/, (gap) => `${gap}[${id}] `) : l);
        if (onDevnet && l.startsWith("wait:")) console.log(`  on the devnet, the trading simulator fills the orders, or \`${just("batch", id)}\` in another terminal`);
      },
    })),
    { ...loop, everyMs },
  );
  console.log("the keeper stopped");
  process.exit(0);
}

// ---------- scenarios ----------

const SIMULATOR_DIR = `${DEVNET_DIR}simulator/`;

/** The traders and the batcher, as another process: `minswap/simulate.ts run`. */
async function startTraders(token: string, m: Market) {
  mkdirSync(SIMULATOR_DIR, { recursive: true });
  const log = `${SIMULATOR_DIR}scenario.log`;
  const fd = openSync(log, "w");
  const args = ["run", "--forever", "--token", token, "--rate", String(m.ordersPerMinute), ...(m.trend ? ["--trend", m.trend] : [])];
  // Its own process group: Ctrl-C here must not cut its orders off
  const child = spawn(process.execPath, ["--import", "tsx", "minswap/simulate.ts", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    detached: true,
    stdio: ["ignore", fd, fd],
  });
  closeSync(fd);
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  // If this has to exit first, they still finish their orders by themselves
  const kill = () => child.kill("SIGTERM");
  process.once("exit", kill);
  console.log(`traders: ${args.slice(2).join(" ")}; their log is ${log}`);
  return {
    problem: () => (child.exitCode === null && child.signalCode === null ? undefined : readFileSync(log, "utf8").trim().split("\n").slice(-3).join(" / ")),
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        console.log("stopping the traders: their last orders are filled or cancelled first");
        child.kill("SIGTERM");
        await ended;
      }
      process.off("exit", kill);
    },
  };
}

async function scenario() {
  if (dryRun) usage("scenario has no --dry-run: it waits for what happens on the chain");
  const unknown = rest.filter((x) => !(SCENES as readonly string[]).includes(x));
  if (unknown.length > 0) usage(`unknown scene ${unknown.join(", ")}: there are ${SCENES.join(", ")}`);
  const scenes = rest.length > 0 ? (rest as Scene[]) : SCENES;
  const trend = opts.trend ?? "down";
  if (trend !== "up" && trend !== "down") usage("--trend is up or down");
  const timeoutMs = Number(scaled(opts.timeout ?? "20", 60_000n, "--timeout"));

  const service = `${SIMULATOR_DIR}service.json`;
  if (existsSync(service)) {
    const { pid } = JSON.parse(readFileSync(service, "utf8")) as { pid: number };
    let runs = true;
    try {
      process.kill(pid, 0);
    } catch {
      runs = false;
    }
    if (runs) usage("the trading simulator runs, and the scenes have their own traders: run `just -f off-chain/Justfile minswap-simulate stop` first");
  }
  parseDecision(await askPorcini()); // it has to be there

  const s = await open();
  const label = opts.pool ?? plan.devnet.pools[0]!;
  const token = unitOf(tokenOf(label));
  const { params, vault } = await s.state();
  const pool = params.datum.pools.findIndex((p) => unitOf(p.assetB) === token);
  if (pool < 0) usage(`the vault has no ADA/${label} pool`);
  const wallet = await user(scenes.includes("deposit") ? depositFor(vault.datum.nav) + 100_000_000n : undefined);
  await topUp(walletFor(BATCHER_ACCOUNT), 100_000_000n);

  let stop = false;
  let wake = () => {};
  onInterrupt("stopping (again to not wait for the traders)", () => {
    stop = true;
    wake();
  });
  console.log(`Scenes: ${scenes.join(", ")}. Keep \`${just("keeper")}\` open in another terminal, and answer what it asks.`);
  const results = await runScenario(
    {
      session: s,
      user: wallet,
      fee: FEE,
      pool,
      trend,
      shares: async () => (await wallet.getWalletUtxos()).reduce((t, u) => t + Assets.getByUnit(u.assets, unitOf(s.scripts.shares)), 0n),
      trade: (m) => startTraders(label, m),
      decision: () => askPorcini(),
      log: console.log,
      sleep: (ms) =>
        new Promise((resolve) => {
          const t = setTimeout(resolve, ms);
          wake = () => (clearTimeout(t), resolve());
        }),
      now: Date.now,
      stopped: () => stop,
      everyMs: 5_000,
      timeoutMs,
    },
    scenes,
  );
  console.log(`\n${printResults(results, scenes).join("\n")}`);
  process.exit(results.length === scenes.length && results.every((r) => r.ok) ? 0 : 1);
}

/** Only Minswap's batchers can fill orders on a public network. Preprod's took 26 s at the median, and 151 s at most. */
async function waitForBatchers() {
  const s = await open();
  const until = Date.now() + 600_000;
  for (let left = -1; ; await sleep(10_000)) {
    const now = (await s.dexOrders()).length;
    if (now === 0) return console.log("the vault has no order waiting on Minswap: take in the results with `" + just("collect") + "`");
    if (now !== left) console.log(`${now} order(s) waiting for Minswap's batchers`);
    left = now;
    if (Date.now() > until) usage("not filled after 10 minutes: the pool may not be able to meet their minimum. `" + just("cancel") + "` takes them back");
  }
}

const run: Record<(typeof COMMANDS)[number], () => Promise<void>> = {
  keeper,
  scenario,
  setup,
  status,
  send,
  async flow() {
    const s = await open();
    const label = opts.pool ?? plan.devnet.pools[0]!;
    const token = unitOf(tokenOf(label));
    const pool = (await s.state()).params.datum.pools.findIndex((p) => unitOf(p.assetB) === token);
    if (pool < 0) usage(`the vault has no ADA/${label} pool`);
    if (dryRun) usage("flow has no --dry-run: each step needs the one before");
    const deposit = adaArg(opts.deposit ?? "500", "--deposit");
    const wallet = await user(deposit + 50_000_000n);
    const batcher = walletFor(BATCHER_ACCOUNT);
    await topUp(batcher, 100_000_000n);
    await runFlow(s, { user: wallet, batcher, pool, deposit, amount: adaArg(opts.ada ?? "200", "--ada"), log: console.log });
    console.log("\nevery step passed.");
    await status();
  },
  async prices() {
    await (await open()).publishPrices(decimal(opts.times ?? "1", "--times"));
  },
  async collect() {
    const { plan, collected, feeLeft } = await (await open()).rebalance([], { as: asAnyone(), donations: opts.donations });
    console.log(`collected ${collected} output(s); performance fee ${ada(plan.fee)}`);
    if (feeLeft) console.log(`the fee couldn't be worked out, so if there is one it's left for a later sale: ${feeLeft}`);
  },
  async cancel() {
    const { orders } = await (await open()).cancelDex(asAnyone());
    console.log(`cancelled ${orders.length} order(s): take in the refunds with \`${just("collect")}\``);
  },
  async settle() {
    const { nav, fills, skipped } = await (await open()).settle();
    console.log(`NAV ${ada(nav)}; ${fills.length} order(s) filled`);
    for (const x of skipped) console.log(`left out: ${x.why}`);
  },
  async params() {
    const change: Partial<ParamsDatum> = {};
    if (opts.paused !== undefined) {
      if (!["true", "false"].includes(opts.paused)) usage("--paused takes true or false");
      change.paused = opts.paused === "true";
    }
    if (opts.escape !== undefined) change.escapeTimeout = scaled(opts.escape, 60_000n, "--escape-minutes");
    if (Object.keys(change).length === 0) usage("params needs something to change: --paused, --escape-minutes");
    await (await open()).updateParams(change);
  },
  async "add-pools"() {
    const labels = [...rest, ...stakeLabels];
    if (labels.length === 0) usage(`add-pools takes the token of each pool: ${onDevnet ? "TKN2 TKN3" : "<policyId>.<nameHex> …"}`);
    const s = await open();
    const tokens = labels.map(tokenOf);
    const { pools } = (await s.state()).params.datum;
    const first = pools.length;
    const stakes = new Set(tokens.slice(rest.length).map(unitOf));
    if (plan.stakes && stakes.size > 0) {
      const { maxWeight, atMost } = plan.stakes;
      const has = pools.filter((p) => p.maxWeight.num * 100n <= BigInt(maxWeight) * p.maxWeight.den).length;
      if (has + stakes.size > atMost) usage(`the vault has ${has} small stake(s), and can have ${atMost}: together they'd be too much of it`);
      remindOfChecks(stakeLabels);
    }
    const weightOf = (a: Asset) => percent(stakes.has(unitOf(a)) ? plan.stakes!.maxWeight : plan.maxWeight);
    for (const [i, { assetB, view }] of (await s.newPools(tokens)).entries()) {
      const { reserveA, reserveB, baseFeeANumerator, baseFeeBNumerator } = view.datum;
      const fees = baseFeeANumerator === baseFeeBNumerator ? `${Number(baseFeeANumerator) / 100}%` : `${Number(baseFeeANumerator) / 100}% for ADA, ${Number(baseFeeBNumerator) / 100}% for the token`;
      line(`pool ${first + i}`, `ADA/${labelOf(assetB)}: ${ada(reserveA)} and ${reserveB} of the token, fee ${fees}; at most ${percentOf(weightOf(assetB))} of the NAV`);
    }
    await s.addPools(tokens, weightOf);
    const state = loadState()!;
    saveState({ ...state, pools: [...state.pools, ...labels] });
    await status();
  },
  async batch() {
    if (!onDevnet) return waitForBatchers();
    const batcher = walletFor(BATCHER_ACCOUNT);
    await topUp(batcher, 100_000_000n);
    const done = await (await open()).batch(batcher);
    console.log(done.length === 0 ? "the vault has no order on Minswap" : `${done.length} batch(es): take in the results with \`${just("collect")}\``);
  },
  async deposit() {
    const lovelace = adaArg(rest[0], "amount");
    await (await open()).placeOrder(await user(lovelace + 20_000_000n), { action: { type: "Deposit", lovelace }, fee: FEE, minOut: 1n });
    console.log(`the manager fills it with \`${just("settle")}\``);
  },
  async withdraw() {
    const s = await open();
    const wallet = await user();
    const shares = await sharesOf(wallet, unitOf(s.scripts.shares), rest[0]);
    await s.placeOrder(wallet, { action: { type: "Withdraw", shares }, fee: FEE, minOut: 1n });
    console.log(`the manager fills it with \`${just("settle")}\``);
  },
  async "cancel-order"() {
    await (await open()).cancelOrders(await user());
  },
  async exit() {
    const s = await open();
    const wallet = await user(20_000_000n);
    await s.exit(wallet, await sharesOf(wallet, unitOf(s.scripts.shares), rest[0]));
  },
};

try {
  await run[command as (typeof COMMANDS)[number]]();
} catch (e) {
  console.error(`\n${reasonsOf(e).join("\n  because: ")}`);
  process.exit(1);
}
