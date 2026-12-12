// Calibration: what Minswap's operators actually do on mainnet and preprod,
// read from public chain data, so the devnet can do the same
// (spec/minswap-lp-fees.md, "Calibration").
//
// The validators fix the rules; these are the choices made inside them:
// who holds each GlobalSetting role, each pool's fee settings, the vol fee and
// batcher fee Minswap's batchers take, and the validity range they use.
//
// Pure: parses responses from Koios (https://api.koios.rest), the public
// Cardano API, into a snapshot. calibrate.ts does the fetching. Every datum and
// redeemer goes through the same decoders the batcher uses, so a shape we
// don't understand throws instead of being guessed at.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Data } from "@evolution-sdk/evolution";

import {
  decodeGlobalSetting,
  decodeOrderDatum,
  decodePoolBatchingRedeemer,
  decodePoolDatum,
  decodePoolRedeemer,
  type Asset,
  type GlobalSetting,
  type PoolDatum,
} from "./data.js";
import { protocolFeeBalance } from "./fees.js";
import { viewPool, type Value } from "./liquidity.js";
import { isAda, lpAssetName } from "./pool.js";
import type { MinswapDeployment } from "./scripts.js";

export type KoiosNetwork = "mainnet" | "preprod";
export const KOIOS_BASE: Record<KoiosNetwork, string> = {
  mainnet: "https://api.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
};

// ---------------------------------------------------------------------------
// Koios JSON
// ---------------------------------------------------------------------------

/**
 * JSON.parse, but every integer that Koios writes as `"int": 123` (in Plutus
 * data) is kept exact: numbers past 2^53 would otherwise lose digits.
 */
export const parseKoiosJson = (text: string): unknown => JSON.parse(text.replace(/"int":\s*(-?\d+)/g, '"int":"$1"'));

type KoiosData =
  | { int: string | number }
  | { bytes: string }
  | { list: KoiosData[] }
  | { map: { k: KoiosData; v: KoiosData }[] }
  | { constructor: number; fields: KoiosData[] };

/** Koios's detailed-schema Plutus data (cardano-cli's JSON form) to Data. */
export function koiosToData(j: KoiosData): Data.Data {
  if ("int" in j) return Data.int(BigInt(j.int));
  if ("bytes" in j) return Data.bytearray(j.bytes);
  if ("list" in j) return Data.list(j.list.map(koiosToData));
  if ("map" in j) return Data.map(j.map.map((e) => [koiosToData(e.k), koiosToData(e.v)] as [Data.Data, Data.Data]));
  if ("constructor" in j) return Data.constr(BigInt(j.constructor), j.fields.map(koiosToData));
  throw new Error(`not Plutus data: ${JSON.stringify(j).slice(0, 80)}`);
}

/** One row of Koios /asset_utxos with _extended. */
export type KoiosUtxo = {
  tx_hash: string;
  tx_index: number;
  value: string;
  block_time: number;
  inline_datum: { bytes: string } | null;
  asset_list: { policy_id: string; asset_name: string; quantity: string }[];
};

export const utxoValue = (u: KoiosUtxo): Value => {
  const v: Value = { lovelace: BigInt(u.value) };
  for (const a of u.asset_list) v[a.policy_id + a.asset_name] = (v[a.policy_id + a.asset_name] ?? 0n) + BigInt(a.quantity);
  return v;
};

/** One row of Koios /tx_info with _inputs and _scripts. */
export type KoiosTx = {
  tx_hash: string;
  tx_timestamp: number;
  absolute_slot: number | string;
  invalid_before: number | string | null;
  invalid_after: number | string | null;
  plutus_contracts:
    | {
        script_hash: string;
        spends_input?: { tx_hash: string; tx_index: number } | null;
        input: {
          redeemer: { purpose: string; datum: { value: KoiosData } };
          datum?: { value: KoiosData } | Record<string, never>;
        };
      }[]
    | null;
};

// ---------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------

const s = (x: bigint) => x.toString();

export type CalibratedPool = {
  label: string; // e.g. ADA/MIN, from the token names
  lpName: string;
  utxo: string;
  assetA: Asset;
  assetB: Asset;
  feeA: string;
  feeB: string;
  feeSharing: string | null;
  allowDynamicFee: boolean;
  reserveA: string;
  reserveB: string;
  totalLiquidity: string;
  protocolBalanceA: string;
  protocolBalanceB: string;
};

type Tally<K> = { value: K; count: number }[];

export type Calibration = {
  network: KoiosNetwork;
  fetchedAt: string;
  source: string;
  globalSetting: {
    utxo: string;
    batchers: GlobalSetting["batchers"];
    poolFeeUpdater: GlobalSetting["poolFeeUpdater"];
    feeSharingTaker: GlobalSetting["feeSharingTaker"];
    poolStakeKeyUpdater: GlobalSetting["poolStakeKeyUpdater"];
    poolDynamicFeeUpdater: GlobalSetting["poolDynamicFeeUpdater"];
    admin: GlobalSetting["admin"];
  };
  pools: {
    count: number;
    feeTiers: Tally<string>; // "feeA/feeB"
    feeSharing: Tally<string | null>;
    dynamicFeeAllowed: number;
    unreadable: string[]; // pool UTxOs not of the form the validator accepts
    sampled: CalibratedPool[];
    /**
     * The largest pools without ADA, by ADA value (samplePairs). Each side's
     * ADA pool is in `sampled`. Absent from snapshots taken before pairs were read.
     */
    sampledPairs?: CalibratedPool[];
  };
  batches: {
    txs: string[];
    poolsPerBatch: Tally<number>;
    volFees: Tally<string | null>;
    /** used orders_fee against the order's max_batcher_fee */
    ordersFee: Tally<string>; // "used/max"
    batcherIndexes: Tally<string>;
    poolRedeemers: Tally<string>;
    validity: { widthSlots: Tally<number>; startBeforeBlockSlots: { min: number; median: number; max: number } };
  };
};

function tally<K>(xs: readonly K[]): Tally<K> {
  const m = new Map<string, { value: K; count: number }>();
  for (const x of xs) {
    const k = JSON.stringify(x);
    const e = m.get(k);
    if (e) e.count++;
    else m.set(k, { value: x, count: 1 });
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

const tokenLabel = (a: Asset) => {
  if (isAda(a)) return "ADA";
  const bytes = Buffer.from(a.tokenName, "hex");
  // CIP-68 names start with a 4-byte label (e.g. 0014df10): drop it for display.
  const body = bytes.length > 4 && bytes[0] === 0 && bytes[3]! % 16 === 0 ? bytes.subarray(4) : bytes;
  const text = body.toString("utf8");
  return /^[\x20-\x7e]+$/.test(text) ? text : a.tokenName.slice(0, 12) || a.policyId.slice(0, 8);
};

export const poolLabel = (d: PoolDatum) => `${tokenLabel(d.assetA)}/${tokenLabel(d.assetB)}`;

/** Read every pool UTxO; those not of the form the validator accepts are listed, not guessed at. */
export function readPools(d: MinswapDeployment, utxos: readonly KoiosUtxo[]) {
  const ok: CalibratedPool[] = [];
  const unreadable: string[] = [];
  for (const u of utxos) {
    const ref = `${u.tx_hash}#${u.tx_index}`;
    try {
      if (!u.inline_datum) throw new Error("no inline datum");
      const datum = decodePoolDatum(Data.fromCBORHex(u.inline_datum.bytes));
      const lpName = lpAssetName(datum.assetA, datum.assetB);
      const view = viewPool(datum, utxoValue(u), { policyId: d.hashes.authenPolicyId, tokenName: lpName }, d.assets.poolAuthen);
      const bal = protocolFeeBalance(view);
      ok.push({
        label: poolLabel(datum),
        lpName,
        utxo: ref,
        assetA: datum.assetA,
        assetB: datum.assetB,
        feeA: s(datum.baseFeeANumerator),
        feeB: s(datum.baseFeeBNumerator),
        feeSharing: datum.feeSharingNumerator === undefined ? null : s(datum.feeSharingNumerator),
        allowDynamicFee: datum.allowDynamicFee,
        reserveA: s(datum.reserveA),
        reserveB: s(datum.reserveB),
        totalLiquidity: s(datum.totalLiquidity),
        protocolBalanceA: s(bal.a),
        protocolBalanceB: s(bal.b),
      });
    } catch {
      unreadable.push(ref);
    }
  }
  return { pools: ok, unreadable };
}

/** What each batch shows about Minswap's batcher: its redeemer, its orders and its validity range. */
export function readBatches(d: MinswapDeployment, txs: readonly KoiosTx[]) {
  const poolsPerBatch: number[] = [];
  const volFees: (string | null)[] = [];
  const ordersFee: string[] = [];
  const batcherIndexes: string[] = [];
  const poolRedeemers: string[] = [];
  const widths: number[] = [];
  const startBefore: number[] = [];
  const batchTxs: string[] = [];
  for (const tx of txs) {
    const contracts = tx.plutus_contracts ?? [];
    const batching = contracts.find(
      (c) => c.script_hash === d.hashes.poolBatchingHash && c.input.redeemer.purpose !== "spend",
    );
    for (const c of contracts) {
      if (c.script_hash === d.hashes.poolHash && c.input.redeemer.purpose === "spend") {
        const r = decodePoolRedeemer(koiosToData(c.input.redeemer.datum.value));
        poolRedeemers.push(r.type === "UpdatePoolParameters" ? r.action : r.type);
      }
    }
    if (!batching) continue;
    batchTxs.push(tx.tx_hash);
    const r = decodePoolBatchingRedeemer(koiosToData(batching.input.redeemer.datum.value));
    poolsPerBatch.push(r.volFees.length);
    for (const v of r.volFees) volFees.push(v === undefined ? null : s(v));
    batcherIndexes.push(s(r.batcherIndex));
    // orders_fee follows the processing order; input order = sorted inputs, and
    // input_indexes maps processing position k to sorted position.
    // input_indexes index the order inputs in ledger order: sorted by (tx hash, index).
    const orders = contracts
      .filter((c) => c.script_hash === d.hashes.orderHash && c.input.redeemer.purpose === "spend")
      .map((c) => {
        const datum = c.input.datum && "value" in c.input.datum ? c.input.datum.value : undefined;
        if (!datum || !c.spends_input) throw new Error(`order input without a datum or reference in ${tx.tx_hash}`);
        return { ref: c.spends_input, datum: decodeOrderDatum(koiosToData(datum as KoiosData)) };
      })
      .sort((x, y) =>
        x.ref.tx_hash !== y.ref.tx_hash ? (x.ref.tx_hash < y.ref.tx_hash ? -1 : 1) : x.ref.tx_index - y.ref.tx_index,
      )
      .map((o) => o.datum);
    r.ordersFee.forEach((used, k) => {
      const order = orders[r.inputIndexes[k]!];
      ordersFee.push(`${s(used)}/${order ? s(order.maxBatcherFee) : "?"}`);
    });
    const slot = Number(tx.absolute_slot);
    if (tx.invalid_before != null && tx.invalid_after != null) {
      widths.push(Number(tx.invalid_after) - Number(tx.invalid_before));
      startBefore.push(slot - Number(tx.invalid_before));
    }
  }
  startBefore.sort((a, b) => a - b);
  return {
    txs: batchTxs,
    poolsPerBatch: tally(poolsPerBatch),
    volFees: tally(volFees),
    ordersFee: tally(ordersFee),
    batcherIndexes: tally(batcherIndexes),
    poolRedeemers: tally(poolRedeemers),
    validity: {
      widthSlots: tally(widths),
      startBeforeBlockSlots: {
        min: startBefore[0] ?? 0,
        median: startBefore[Math.floor(startBefore.length / 2)] ?? 0,
        max: startBefore[startBefore.length - 1] ?? 0,
      },
    },
  };
}

export function readGlobalSetting(u: KoiosUtxo): Calibration["globalSetting"] {
  if (!u.inline_datum) throw new Error("GlobalSetting UTxO has no inline datum");
  return { utxo: `${u.tx_hash}#${u.tx_index}`, ...decodeGlobalSetting(Data.fromCBORHex(u.inline_datum.bytes)) };
}

/**
 * The pools to keep in the snapshot: the `top` largest ADA pools by ADA
 * reserve, plus any named by LP name.
 */
export function samplePools(pools: readonly CalibratedPool[], top: number, lpNames: readonly string[] = []) {
  const ada = pools.filter((p) => isAda(p.assetA)).sort((x, y) => (BigInt(y.reserveA) > BigInt(x.reserveA) ? 1 : -1));
  const chosen = new Map<string, CalibratedPool>();
  for (const p of ada.slice(0, top)) chosen.set(p.lpName, p);
  for (const name of lpNames) {
    const p = pools.find((x) => x.lpName === name);
    if (!p) throw new Error(`no pool with LP name ${name} on this network`);
    chosen.set(p.lpName, p);
  }
  return [...chosen.values()];
}

export function summarisePools(
  pools: readonly CalibratedPool[],
  unreadable: string[],
  sampled: CalibratedPool[],
  sampledPairs?: CalibratedPool[],
) {
  return {
    count: pools.length,
    feeTiers: tally(pools.map((p) => `${p.feeA}/${p.feeB}`)),
    feeSharing: tally(pools.map((p) => p.feeSharing)),
    dynamicFeeAllowed: pools.filter((p) => p.allowDynamicFee).length,
    unreadable,
    sampled,
    ...(sampledPairs ? { sampledPairs } : {}),
  };
}

// ---------------------------------------------------------------------------
// Token/token pools
// ---------------------------------------------------------------------------

const assetUnit = (a: Asset) => a.policyId + a.tokenName;

/**
 * An ADA pool only prices its token if it holds at least this much ADA: a
 * thin pool's price is easy to push anywhere, and would make an obscure pair
 * look large.
 */
export const MIN_PRICING_ADA = 10_000_000_000n; // 10,000 ADA, in lovelace

/** Each token's ADA pool (one per token: the LP name is per pair), if deep enough to price it. */
export function adaPools(pools: readonly CalibratedPool[], minAda = MIN_PRICING_ADA) {
  const m = new Map<string, CalibratedPool>();
  for (const p of pools) {
    if (isAda(p.assetA) && BigInt(p.reserveA) >= minAda) m.set(assetUnit(p.assetB), p);
  }
  return m;
}

/**
 * A token/token pool's size in lovelace: twice the smaller side's value at its
 * ADA pool's price. Taking the smaller side keeps one mispriced token from
 * inflating the pair. Undefined if either side has no ADA pool to price it.
 */
export function pairAdaValue(p: CalibratedPool, prices: ReadonlyMap<string, CalibratedPool>): bigint | undefined {
  const side = (a: Asset, reserve: string) => {
    const ada = prices.get(assetUnit(a));
    return ada ? (BigInt(reserve) * BigInt(ada.reserveA)) / BigInt(ada.reserveB) : undefined;
  };
  const a = side(p.assetA, p.reserveA);
  const b = side(p.assetB, p.reserveB);
  if (a === undefined || b === undefined) return undefined;
  return 2n * (a < b ? a : b);
}

/**
 * The `top` largest pools without ADA whose two tokens both have an ADA pool
 * to price them, largest first, and those ADA pools (in pair order, each once).
 */
export function samplePairs(pools: readonly CalibratedPool[], top: number, minAda = MIN_PRICING_ADA) {
  const prices = adaPools(pools, minAda);
  const valued = pools
    .filter((p) => !isAda(p.assetA))
    .map((p) => ({ p, v: pairAdaValue(p, prices) }))
    .filter((x): x is { p: CalibratedPool; v: bigint } => x.v !== undefined)
    .sort((x, y) => (y.v > x.v ? 1 : y.v < x.v ? -1 : 0));
  const pairs = valued.slice(0, top).map((x) => x.p);
  const legs = new Map<string, CalibratedPool>();
  for (const p of pairs) {
    for (const a of [p.assetA, p.assetB]) legs.set(assetUnit(a), prices.get(assetUnit(a))!);
  }
  return { pairs, adaLegs: [...legs.values()], values: new Map(valued.map((x) => [x.p.lpName, x.v])) };
}

// ---------------------------------------------------------------------------
// Using a snapshot
// ---------------------------------------------------------------------------

/**
 * The fee settings to copy onto a devnet pool: a sampled pool picked by label
 * (e.g. "ADA/MIN") or LP name, or "typical": the most common fee tier and
 * fee-sharing setting across every pool on the network.
 */
export function feeSettingsLike(c: Calibration, which: string) {
  if (which === "typical") {
    const [feeA, feeB] = c.pools.feeTiers[0]!.value.split("/").map(BigInt) as [bigint, bigint];
    const fs = c.pools.feeSharing[0]!.value;
    return {
      from: `the most common ${c.network} settings (${c.pools.feeTiers[0]!.count} and ${c.pools.feeSharing[0]!.count} of ${c.pools.count} pools)`,
      feeA,
      feeB,
      feeSharing: fs === null ? undefined : BigInt(fs),
      allowDynamicFee: c.pools.dynamicFeeAllowed * 2 > c.pools.count,
    };
  }
  const matches = c.pools.sampled.filter((p) => p.lpName === which || p.label.toLowerCase() === which.toLowerCase());
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `no sampled ${c.network} pool "${which}"; sampled: ${c.pools.sampled.map((p) => p.label).join(", ")}`
        : `"${which}" matches ${matches.length} sampled pools: use the LP name`,
    );
  }
  const p = matches[0]!;
  return {
    from: `${c.network} pool ${p.label} (${p.utxo}, ${c.fetchedAt})`,
    feeA: BigInt(p.feeA),
    feeB: BigInt(p.feeB),
    feeSharing: p.feeSharing === null ? undefined : BigInt(p.feeSharing),
    allowDynamicFee: p.allowDynamicFee,
  };
}

/** Where `calibrate.ts --save` writes each network's snapshot. */
export const CALIBRATION_DIR = fileURLToPath(new URL("./calibration/", import.meta.url));
export const calibrationPath = (n: KoiosNetwork) => `${CALIBRATION_DIR}${n}.json`;

/** The saved snapshot, or undefined if none has been taken. */
export function loadCalibration(n: KoiosNetwork): Calibration | undefined {
  const p = calibrationPath(n);
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Calibration) : undefined;
}
