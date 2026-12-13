// Read what Minswap's operators do on mainnet or preprod, from public chain
// data, and optionally save it as the snapshot the devnet copies
// (spec/minswap-lp-fees.md, "Calibration").
//
//   calibrate <mainnet|preprod> [<lpName>…] [--top N] [--top-pairs N] [--batches N] [--save]
//
// Read-only: it queries Koios's public API (no key, nothing about this project
// or its wallets is sent) and submits nothing. It needs no .env and no devnet.
//   --top N      keep the N largest ADA pools in the snapshot (default 10)
//   --top-pairs N  keep the N largest pools without ADA, by ADA value, and the
//                ADA pool of each of their tokens (default 5; spec/devnet-pools.md)
//   <lpName>…    also keep these pools (LP token names, hex)
//   --batches N  read the N most recent pool transactions (default 50)
//   --save       write off-chain/minswap/calibration/<network>.json
import { mkdirSync, writeFileSync } from "node:fs";

import {
  CALIBRATION_DIR,
  samplePairs,
  calibrationPath,
  KOIOS_BASE,
  type KoiosNetwork,
  type KoiosTx,
  type KoiosUtxo,
  parseKoiosJson,
  readBatches,
  readGlobalSetting,
  readPools,
  samplePools,
  summarisePools,
  type Calibration,
} from "./calibration.js";
import { argParser } from "./cli-common.js";
import { loadNetwork } from "./network.js";
import { loadMinswapBlueprint } from "./scripts.js";

const argv = process.argv.slice(2);
const { flag, has } = argParser(argv);
const top = Number(flag("top") ?? "10");
const topPairs = Number(flag("top-pairs") ?? "5");
const batchCount = Number(flag("batches") ?? "50");
const save = has("save");
const [networkArg, ...lpNames] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error("usage: npx tsx minswap/calibrate.ts <mainnet|preprod> [<lpName>...] [--top N] [--top-pairs N] [--batches N] [--save]");
  process.exit(1);
}
if (networkArg !== "mainnet" && networkArg !== "preprod") usage();
for (const [name, n] of [["--top", top], ["--top-pairs", topPairs], ["--batches", batchCount]] as const) {
  if (!Number.isInteger(n) || n < 0) usage(`bad ${name}`);
}
const network: KoiosNetwork = networkArg;

const bp = loadMinswapBlueprint();
if (!bp) usage("Minswap's plutus.json is missing: expected vendor/minswap-dex-v2/plutus.json");
const loaded = loadNetwork(bp, network);
if (!loaded.ok) usage(loaded.reason);
const d = loaded.value.deployment;
const base = KOIOS_BASE[network];

async function koios<T>(path: string, body: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 4) {
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`Koios ${path}: HTTP ${res.status} ${await res.text()}`);
    return parseKoiosJson(await res.text()) as T;
  }
}

/** Every UTxO holding `unit`, a page of 1000 at a time. */
async function assetUtxos(policyId: string, tokenName: string): Promise<KoiosUtxo[]> {
  const all: KoiosUtxo[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await koios<KoiosUtxo[]>(`/asset_utxos?offset=${offset}&limit=1000`, {
      _asset_list: [[policyId, tokenName]],
      _extended: true,
    });
    all.push(...page);
    if (page.length < 1000) return all;
  }
}

async function txInfo(hashes: string[]): Promise<KoiosTx[]> {
  const out: KoiosTx[] = [];
  for (let i = 0; i < hashes.length; i += 20) {
    out.push(
      ...(await koios<KoiosTx[]>("/tx_info", {
        _tx_hashes: hashes.slice(i, i + 20),
        _inputs: true,
        _scripts: true,
      })),
    );
  }
  return out;
}

const gs = d.assets.globalSetting;
const [gsUtxo] = await assetUtxos(gs.policyId, gs.tokenName);
if (!gsUtxo) usage(`no GlobalSetting UTxO found on ${network}`);
const globalSetting = readGlobalSetting(gsUtxo);

const msp = d.assets.poolAuthen;
const poolUtxos = await assetUtxos(msp.policyId, msp.tokenName);
const { pools, unreadable } = readPools(d, poolUtxos);
const pairSample = samplePairs(pools, topPairs);
// The top ADA pools first, so their order (and the devnet tokens copying them)
// does not change when pairs are added; then each pair token's ADA pool.
const sampled = samplePools(pools, top, [...lpNames, ...pairSample.adaLegs.map((p) => p.lpName)]);

// A pool UTxO is made by the pool's last transaction, usually a batch: the most
// recent ones are a sample of what the batchers do now.
const recent = [...poolUtxos].sort((x, y) => y.block_time - x.block_time);
const hashes = [...new Set(recent.slice(0, batchCount).map((u) => u.tx_hash))];
const batches = readBatches(d, await txInfo(hashes));

const calibration: Calibration = {
  network,
  fetchedAt: new Date().toISOString(),
  source: base,
  globalSetting,
  pools: summarisePools(pools, unreadable, sampled, pairSample.pairs),
  batches,
};

// ---------- report ----------

const role = (r: { type: string; hash: string }) => `${r.type} ${r.hash}`;
console.log(`Minswap ${network}, from ${base} at ${calibration.fetchedAt}`);
console.log(`\nGlobalSetting ${globalSetting.utxo}`);
console.log(`  batchers                 ${globalSetting.batchers.map(role).join(", ")}`);
console.log(`  pool fee updater         ${role(globalSetting.poolFeeUpdater)}`);
console.log(`  fee sharing taker        ${role(globalSetting.feeSharingTaker)}`);
console.log(`  pool stake key updater   ${role(globalSetting.poolStakeKeyUpdater)}`);
console.log(`  dynamic fee updater      ${role(globalSetting.poolDynamicFeeUpdater)}`);
console.log(`  admin                    ${role(globalSetting.admin)}`);

const p = calibration.pools;
const tallyLine = <K>(t: { value: K; count: number }[], n = 8) =>
  t
    .slice(0, n)
    .map((e) => `${e.value === null ? "None" : String(e.value)} ×${e.count}`)
    .join(", ");
console.log(`\n${p.count} pools (${unreadable.length} unreadable)`);
console.log(`  base fee A/B (/10000)    ${tallyLine(p.feeTiers)}`);
console.log(`  fee sharing (/10000)     ${tallyLine(p.feeSharing)}`);
console.log(`  dynamic fee allowed      ${p.dynamicFeeAllowed}`);
console.log(`\nSampled pools`);
for (const x of sampled) {
  console.log(
    `  ${x.label.padEnd(20)} fee ${x.feeA}/${x.feeB}  sharing ${x.feeSharing ?? "None"}  dynamic ${x.allowDynamicFee}` +
      `  ADA ${BigInt(x.reserveA) / 1_000_000n}  protocol balance ${x.protocolBalanceA}/${x.protocolBalanceB}  ${x.lpName}`,
  );
}
console.log(`\nSampled pools without ADA (by ADA value: twice the smaller side, at each token's ADA price)`);
for (const x of pairSample.pairs) {
  console.log(
    `  ${x.label.padEnd(20)} fee ${x.feeA}/${x.feeB}  sharing ${x.feeSharing ?? "None"}  dynamic ${x.allowDynamicFee}` +
      `  ≈ADA ${pairSample.values.get(x.lpName)! / 1_000_000n}  ${x.lpName}`,
  );
}
const b = calibration.batches;
console.log(`\n${b.txs.length} batches among the ${hashes.length} most recent pool transactions`);
console.log(`  pools per batch          ${tallyLine(b.poolsPerBatch)}`);
console.log(`  vol fee                  ${tallyLine(b.volFees)}`);
console.log(`  orders_fee used/max      ${tallyLine(b.ordersFee)}`);
console.log(`  batcher index            ${tallyLine(b.batcherIndexes)}`);
console.log(`  pool redeemers           ${tallyLine(b.poolRedeemers)}`);
console.log(
  `  validity width (slots)   ${tallyLine(b.validity.widthSlots)}; start before block: ` +
    `min ${b.validity.startBeforeBlockSlots.min}, median ${b.validity.startBeforeBlockSlots.median}, max ${b.validity.startBeforeBlockSlots.max}`,
);

if (save) {
  mkdirSync(CALIBRATION_DIR, { recursive: true });
  writeFileSync(calibrationPath(network), JSON.stringify(calibration, null, 2) + "\n");
  console.log(`\nsaved ${calibrationPath(network)}`);
}
