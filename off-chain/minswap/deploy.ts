// Deploy Minswap DEX V2 onto the local devnet with Evolution SDK.
//
//   npx tsx minswap/deploy.ts <step>        (from off-chain/; or `just minswap <step>`)
//
// Steps, in order (each checks the state file and skips work already done):
//   wallets  print the admin / batcher / ref-holder wallets and fund them from the faucet
//   params   pick the seed UTxO; write deployed/devnet/params.json and script.json
//   init     DEX initialisation tx (mint MSF + MSGS, factory + global-setting UTxOs)
//   refs     publish the six reference scripts, one tx each; write references.json
//   stake    register the pool-batching and expired-order-cancel stake credentials
//   check    verify the deployment on chain
//   all      params → init → refs → stake → check
//
// Output goes to off-chain/minswap/deployed/devnet/, in the same file shapes as
// vendor/minswap-dex-v2/deployed/<network>/ (params.json, script.json,
// references.json) plus state.json for our own bookkeeping.
//
// Wallets all come from MNEMONIC (off-chain/.env.local):
//   account 0  admin       pays for the deployment; admin and fee roles in the global setting;
//                          its stake key is the pool stake credential
//   account 1  batcher     the only whitelisted batcher; must not place orders
//   account 2  ref holder  owns the reference-script UTxOs; never spend from it
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  Address,
  Assets,
  KeyHash,
  RewardAccount,
  ScriptHash,
  TransactionHash,
  TransactionInput,
  type UTxO,
} from "@evolution-sdk/evolution";

import { createProviderClient, loadEnv, topupOnDevnet } from "../src/node.js";
import { type GlobalSetting } from "./data.js";
import {
  deriveMinswap,
  loadMinswapBlueprint,
  readJson,
  toScriptJson,
  type Blueprint,
  type MinswapParams,
  type ScriptName,
} from "./scripts.js";
import {
  buildInitTx,
  buildReferenceScriptTx,
  buildStakeRegistrationTx,
  signAndSubmitTx,
  stakeScripts,
} from "./txs.js";

const DIR = fileURLToPath(new URL("./deployed/devnet/", import.meta.url));
const PARAMS = `${DIR}params.json`;
const SCRIPT = `${DIR}script.json`;
const REFERENCES = `${DIR}references.json`;
const STATE = `${DIR}state.json`;

const SCRIPT_NAMES: ScriptName[] = [
  "authen",
  "pool",
  "poolBatching",
  "expiredOrderCancel",
  "order",
  "factory",
];

type OutRef = { txHash: string; outputIndex: number };
type State = {
  initTx?: string;
  refs?: Partial<Record<ScriptName, OutRef>>;
  stakeTx?: string;
};

// ---------- setup ----------

const loaded = loadMinswapBlueprint();
if (!loaded) {
  console.error(
    "Minswap's plutus.json is missing: expected vendor/minswap-dex-v2/plutus.json at the project root.\n" +
      "Clone https://github.com/minswap/minswap-dex-v2 there at commit c3293ad.",
  );
  process.exit(1);
}
const bp: Blueprint = loaded;

const envResult = loadEnv();
if (!envResult.ok) {
  console.error(`Missing configuration: ${envResult.missing.join(", ")}`);
  process.exit(1);
}
const env = envResult.env;
if (env.provider.kind !== "yaci") {
  console.error("INDEXER_URL is not set: start the devnet first (just -f devnet/Justfile dev).");
  process.exit(1);
}

const read = await createProviderClient(env);
const admin = read.withSeed({ mnemonic: env.mnemonic, accountIndex: 0 });
const batcher = read.withSeed({ mnemonic: env.mnemonic, accountIndex: 1 });
const refHolder = read.withSeed({ mnemonic: env.mnemonic, accountIndex: 2 });
type Wallet = typeof admin;

const paymentKeyHash = async (w: Wallet) =>
  KeyHash.toHex((await w.address()).paymentCredential as KeyHash.KeyHash);
const stakeKeyHash = async (w: Wallet) => {
  const a = await w.address();
  if (!a.stakingCredential) throw new Error("wallet address has no stake credential");
  return KeyHash.toHex(a.stakingCredential as KeyHash.KeyHash);
};
const bech = async (w: Wallet) => Address.toBech32(await w.address());
const outRefOf = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${Number(u.index)}`;

const loadState = (): State => (existsSync(STATE) ? readJson<State>(STATE) : {});
const saveState = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 2) + "\n");
const loadDeployment = () => {
  if (!existsSync(PARAMS)) throw new Error(`${PARAMS} missing: run the "params" step first`);
  return deriveMinswap(bp, readJson<MinswapParams>(PARAMS), env.networkId);
};

async function confirm(label: string, hash: TransactionHash.TransactionHash) {
  const hex = TransactionHash.toHex(hash);
  process.stdout.write(`${label}: submitted ${hex}, waiting… `);
  await read.awaitTx(hash, 2_000, 120_000);
  console.log("confirmed");
  return hex;
}

// ---------- steps ----------

async function wallets() {
  const all = [
    ["admin", admin, 10_000],
    ["batcher", batcher, 1_000],
    ["ref holder", refHolder, 10],
  ] as const;
  for (const [name, w, ada] of all) {
    const addr = await bech(w);
    // Two faucet UTxOs: a small one that can serve as collateral, and one for fees.
    await topupOnDevnet(env.provider, addr, 10);
    await topupOnDevnet(env.provider, addr, ada);
    console.log(`${name.padEnd(10)} ${addr}\n           payment key hash ${await paymentKeyHash(w)}`);
  }
  console.log(`\nadmin stake key hash (pool stake credential): ${await stakeKeyHash(admin)}`);
}

async function params() {
  if (existsSync(PARAMS)) {
    console.log(`${PARAMS} already exists; delete ${DIR} to start over.`);
    return;
  }
  // The seed: the admin's largest ADA-only UTxO. It fixes the LP policy id and
  // with it every other script hash.
  const adaOnly = (await admin.getWalletUtxos()).filter((u) => Assets.hasOnlyLovelace(u.assets));
  const seed = [...adaOnly].sort((a, b) =>
    Number(Assets.lovelaceOf(b.assets) - Assets.lovelaceOf(a.assets)),
  )[0];
  if (!seed) throw new Error("admin wallet has no ADA-only UTxOs: run the wallets step first");

  const p: MinswapParams = {
    seedTxIn: outRefOf(seed),
    factoryNFTName: "MSF",
    poolNFTName: "MSP",
    globalSettingNFTName: "MSGS",
    poolStakeCredential: { type: "Key", hash: await stakeKeyHash(admin) },
  };
  const d = deriveMinswap(bp, p, env.networkId);
  mkdirSync(DIR, { recursive: true });
  writeFileSync(PARAMS, JSON.stringify(p, null, 4) + "\n");
  writeFileSync(SCRIPT, JSON.stringify(toScriptJson(d), null, 2) + "\n");
  console.log(`wrote ${PARAMS} and ${SCRIPT}`);
  console.log(`  seed UTxO     ${p.seedTxIn}\n  LP policy id  ${d.hashes.authenPolicyId}`);
  console.log("Do not spend the seed UTxO before the init step.");
}

async function init() {
  const state = loadState();
  if (state.initTx) return console.log(`already initialised in ${state.initTx}`);
  const d = loadDeployment();
  const seed = (await admin.getWalletUtxos()).find((u) => outRefOf(u) === d.params.seedTxIn);
  if (!seed) throw new Error(`seed UTxO ${d.params.seedTxIn} is not in the admin wallet (spent?)`);

  const adminRole = { type: "Signature", hash: await paymentKeyHash(admin) } as const;
  const gs: GlobalSetting = {
    batchers: [{ type: "Signature", hash: await paymentKeyHash(batcher) }],
    poolFeeUpdater: adminRole,
    feeSharingTaker: adminRole,
    poolStakeKeyUpdater: adminRole,
    poolDynamicFeeUpdater: adminRole,
    admin: adminRole,
  };

  const built = await buildInitTx(admin, d, { seed, globalSetting: gs });
  state.initTx = await confirm("init", await built.signAndSubmit());
  saveState(state);
}

async function refs() {
  const state = loadState();
  if (!state.initTx) throw new Error("run the init step first (it must spend the seed UTxO)");
  const d = loadDeployment();
  const holder = await refHolder.address();
  state.refs ??= {};

  for (const name of SCRIPT_NAMES) {
    const done = state.refs[name];
    if (done) {
      console.log(`${name}: already published at ${done.txHash}#${done.outputIndex}`);
      continue;
    }
    const built = await buildReferenceScriptTx(admin, d, name, holder);
    const txHash = await confirm(
      `ref ${name} (${d.scripts[name].bytes.length} bytes)`,
      await built.signAndSubmit(),
    );
    // Look the output up on chain rather than assuming its index.
    const out = (await read.getUtxos(holder)).find(
      (u) => TransactionHash.toHex(u.transactionId) === txHash && u.scriptRef !== undefined,
    );
    if (!out) throw new Error(`ref ${name}: no script output from ${txHash} at the ref holder`);
    state.refs[name] = { txHash, outputIndex: Number(out.index) };
    saveState(state);
  }

  // Same keys as vendor/minswap-dex-v2/deployed/<network>/references.json (the
  // "<name>TxId" entries; their "<name>Ref" UTxO dumps are not reproduced).
  const r = state.refs as Record<ScriptName, OutRef>;
  const id = (o: OutRef) => `${o.txHash}#${o.outputIndex}`;
  const references = {
    orderTxId: id(r.order),
    expiredOrderCancelTxId: id(r.expiredOrderCancel),
    factoryTxId: id(r.factory),
    authenTxId: id(r.authen),
    poolTxId: id(r.pool),
    poolBatchingTxId: id(r.poolBatching),
  };
  writeFileSync(REFERENCES, JSON.stringify(references, null, 2) + "\n");
  console.log(`wrote ${REFERENCES}`);
}

async function stake() {
  const state = loadState();
  if (state.stakeTx) return console.log(`already registered in ${state.stakeTx}`);
  const d = loadDeployment();
  const tx = await buildStakeRegistrationTx(admin, stakeScripts(d));
  state.stakeTx = await confirm("stake registration", await signAndSubmitTx(admin, tx));
  saveState(state);
}

async function check() {
  const d = loadDeployment();
  const state = loadState();
  let ok = true;
  const report = (status: "OK" | "FAIL" | "SKIP", msg: string) => {
    if (status === "FAIL") ok = false;
    console.log(`${status.padEnd(4)} ${msg}`);
  };
  const unit = (a: { policyId: string; tokenName: string }) => a.policyId + a.tokenName;

  const factory = (await read.getUtxos(Address.fromBech32(d.addresses.factory))).filter(
    (u) => Assets.getByUnit(u.assets, unit(d.assets.factory)) === 1n,
  );
  report(factory.length >= 1 ? "OK" : "FAIL", `factory UTxO with MSF at ${d.addresses.factory} (${factory.length})`);

  const gs = (await read.getUtxos(Address.fromBech32(d.addresses.globalSetting))).filter(
    (u) => Assets.getByUnit(u.assets, unit(d.assets.globalSetting)) === 1n,
  );
  report(gs.length === 1 ? "OK" : "FAIL", `global setting UTxO with MSGS at ${d.addresses.globalSetting} (${gs.length})`);

  for (const name of SCRIPT_NAMES) {
    const ref = state.refs?.[name];
    if (!ref) {
      report("FAIL", `reference script ${name}: not published`);
      continue;
    }
    const [u] = await read.getUtxosByOutRef([
      new TransactionInput.TransactionInput({
        transactionId: TransactionHash.fromHex(ref.txHash),
        index: BigInt(ref.outputIndex),
      }),
    ]);
    report(u?.scriptRef ? "OK" : "FAIL", `reference script ${name} at ${ref.txHash}#${ref.outputIndex}`);
  }

  // Stake registration, through the indexer's Blockfrost-style /accounts endpoint.
  const base = env.provider.baseUrl;
  for (const [label, hash] of [
    ["pool-batching", d.hashes.poolBatchingHash],
    ["expired-order-cancel", d.hashes.expiredOrderCancelHash],
  ] as const) {
    const stakeAddr = RewardAccount.toBech32(
      new RewardAccount.RewardAccount({ networkId: env.networkId, stakeCredential: ScriptHash.fromHex(hash) }),
    );
    const res = await fetch(`${base}/accounts/${stakeAddr}`);
    if (!res.ok) {
      report("SKIP", `${label} stake credential: indexer /accounts answered HTTP ${res.status}`);
      continue;
    }
    const acct = (await res.json()) as { active?: boolean; registered?: boolean };
    const registered = acct.registered ?? acct.active;
    report(
      registered === undefined ? "SKIP" : registered ? "OK" : "FAIL",
      `${label} stake credential ${stakeAddr}${registered === undefined ? `: ${JSON.stringify(acct)}` : ""}`,
    );
  }
  if (!ok) process.exit(1);
}

// ---------- dispatch ----------

const steps: Record<string, () => Promise<unknown>> = { wallets, params, init, refs, stake, check };
const step = process.argv[2] ?? "";
if (step === "all") {
  for (const s of ["params", "init", "refs", "stake", "check"]) {
    console.log(`\n== ${s}`);
    await steps[s]!();
  }
} else if (steps[step]) {
  await steps[step]();
} else {
  console.error(`usage: npx tsx minswap/deploy.ts <${[...Object.keys(steps), "all"].join("|")}>`);
  process.exit(1);
}
