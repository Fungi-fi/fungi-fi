// The devnet's starting pools (spec/devnet-pools.md): Minswap pools of the
// test tokens that copy the largest mainnet pools, so the devnet opens with
// mainnet's prices, depths and fee settings.
//
// Two files, like the test tokens:
//   devnet-pools.json             committed: which test token copies which mainnet
//                                 token, and every pool's reserves and fees. Made
//                                 once from the mainnet calibration snapshot by
//                                 `pools-config.ts generate`, so taking a new
//                                 snapshot does not change the devnet by itself
//   deployed/devnet/pools.json    this chain's record: each pool's LP name and the
//                                 transactions that created and set it up; deleted
//                                 with the rest of deployed/devnet/ when the chain is wiped
//
// Each pool is set up the way a mainnet pool is: the liquidity provider creates
// it (the factory requires equal base fees, no fee sharing and the dynamic fee
// off), then the GlobalSetting's pool_fee_updater sets the fees it has on mainnet.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { CalibratedPool, Calibration } from "./calibration.js";
import type { Asset, PoolDatum } from "./data.js";
import {
  ADA,
  isAda,
  MAX_BASE_FEE_NUMERATOR,
  MAX_FEE_SHARING_NUMERATOR,
  MIN_BASE_FEE_NUMERATOR,
  MIN_FEE_SHARING_NUMERATOR,
  planPool,
  type PoolPlan,
} from "./pool.js";
import type { DevnetToken, TokenConfig, TokenSpec } from "./test-tokens.js";

/** The committed pool list. */
export const POOL_CONFIG = fileURLToPath(new URL("./devnet-pools.json", import.meta.url));
/** This chain's record of the pools it has created and set up. */
export const POOL_RECORD = fileURLToPath(new URL("./deployed/devnet/pools.json", import.meta.url));

const INT64_MAX = 2n ** 63n - 1n;
/** The supply a test token added for a pool is given at least (as TKN0–TKN9 were). */
export const DEFAULT_SUPPLY = 10n ** 15n;
export const DEFAULT_DECIMALS = 6;

/** A pool side's asset: ADA, or a test token by index. */
export type PoolAssetRef = "ada" | number;
export type PoolSide = { asset: PoolAssetRef; amount: bigint; fee: bigint };
export type MainnetAsset = { label: string; policyId: string; tokenName: string };
export type PoolSpec = {
  name: string; // e.g. ADA/TKN1, TKN0/TKN4
  /** In mainnet's order; the factory sorts them on the devnet, and each side keeps its fee. */
  sides: [PoolSide, PoolSide];
  /** The base fee on both sides at creation. */
  createFee: bigint;
  feeSharing: bigint | undefined;
  allowDynamicFee: boolean;
  mirrors: { label: string; utxo: string; lpName: string; reserves: [string, string]; note?: string };
};
export type PoolConfig = {
  source: { network: string; fetchedAt: string; snapshot: string };
  tokens: { index: number; mirrors: MainnetAsset }[];
  pools: PoolSpec[];
};

// ---------------------------------------------------------------------------
// The committed list
// ---------------------------------------------------------------------------

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const wholeString = (x: unknown) => typeof x === "string" && /^\d+$/.test(x);

function feeIn(what: string, x: unknown, min: bigint, max: bigint): bigint {
  if (!Number.isInteger(x) || BigInt(x as number) < min || BigInt(x as number) > max) {
    throw new Error(`${what} must be a whole number in ${min}..${max}, got ${JSON.stringify(x)}`);
  }
  return BigInt(x as number);
}

/** Read and check the committed pool list. */
export function parsePoolConfig(raw: unknown): PoolConfig {
  const where = "devnet-pools.json";
  if (!isObj(raw) || !isObj(raw.source) || !Array.isArray(raw.tokens) || !Array.isArray(raw.pools)) {
    throw new Error(`${where}: expected { source, tokens, pools }`);
  }
  const src = raw.source;
  for (const k of ["network", "fetchedAt", "snapshot"]) {
    if (typeof src[k] !== "string") throw new Error(`${where}: source.${k} must be a string`);
  }

  const indexes = new Set<number>();
  const tokens = raw.tokens.map((t: unknown) => {
    if (!isObj(t) || !Number.isInteger(t.index) || (t.index as number) < 0 || !isObj(t.mirrors)) {
      throw new Error(`${where}: bad token entry ${JSON.stringify(t)}`);
    }
    const m = t.mirrors;
    if (typeof m.label !== "string" || typeof m.policyId !== "string" || typeof m.tokenName !== "string") {
      throw new Error(`${where}: token ${t.index}: mirrors needs label, policyId and tokenName`);
    }
    if (indexes.has(t.index as number)) throw new Error(`${where}: token ${t.index} is listed twice`);
    indexes.add(t.index as number);
    return { index: t.index as number, mirrors: { label: m.label, policyId: m.policyId, tokenName: m.tokenName } };
  });

  const pairs = new Set<string>();
  const pools = raw.pools.map((p: unknown, i: number): PoolSpec => {
    if (!isObj(p) || typeof p.name !== "string" || !Array.isArray(p.sides) || p.sides.length !== 2 || !isObj(p.mirrors)) {
      throw new Error(`${where}: pool ${i}: expected { name, sides: [two sides], createFee, feeSharing, allowDynamicFee, mirrors }`);
    }
    const name = p.name;
    const sides = p.sides.map((s: unknown, k: number): PoolSide => {
      if (!isObj(s)) throw new Error(`${where}: ${name}: side ${k} is not an object`);
      const asset = s.asset;
      if (asset !== "ada" && !(Number.isInteger(asset) && indexes.has(asset as number))) {
        throw new Error(`${where}: ${name}: side ${k}'s asset must be "ada" or a token index listed under tokens`);
      }
      if (!wholeString(s.amount) || BigInt(s.amount as string) <= 0n || BigInt(s.amount as string) > INT64_MAX) {
        throw new Error(`${where}: ${name}: side ${k}'s amount must be a positive whole number written as a string`);
      }
      return {
        asset: asset as PoolAssetRef,
        amount: BigInt(s.amount as string),
        fee: feeIn(`${name}: side ${k}'s fee`, s.fee, MIN_BASE_FEE_NUMERATOR, MAX_BASE_FEE_NUMERATOR),
      };
    }) as [PoolSide, PoolSide];
    if (sides[0].asset === sides[1].asset) throw new Error(`${where}: ${name}: both sides are the same asset`);
    const key = [String(sides[0].asset), String(sides[1].asset)].sort().join("/");
    if (pairs.has(key)) throw new Error(`${where}: ${name}: the pair is listed twice`);
    pairs.add(key);
    if (typeof p.allowDynamicFee !== "boolean") throw new Error(`${where}: ${name}: allowDynamicFee must be true or false`);
    const m = p.mirrors;
    if (typeof m.label !== "string" || typeof m.utxo !== "string" || typeof m.lpName !== "string" || !Array.isArray(m.reserves)) {
      throw new Error(`${where}: ${name}: mirrors needs label, utxo, lpName and reserves`);
    }
    return {
      name,
      sides,
      createFee: feeIn(`${name}: createFee`, p.createFee, MIN_BASE_FEE_NUMERATOR, MAX_BASE_FEE_NUMERATOR),
      feeSharing:
        p.feeSharing === null
          ? undefined
          : feeIn(`${name}: feeSharing`, p.feeSharing, MIN_FEE_SHARING_NUMERATOR, MAX_FEE_SHARING_NUMERATOR),
      allowDynamicFee: p.allowDynamicFee,
      mirrors: {
        label: m.label,
        utxo: m.utxo,
        lpName: m.lpName,
        reserves: [String(m.reserves[0]), String(m.reserves[1])],
        ...(typeof m.note === "string" ? { note: m.note } : {}),
      },
    };
  });
  return {
    source: { network: src.network as string, fetchedAt: src.fetchedAt as string, snapshot: src.snapshot as string },
    tokens,
    pools,
  };
}

/** The committed pool list, or undefined if it has not been generated. */
export const loadPoolConfig = (path = POOL_CONFIG): PoolConfig | undefined =>
  existsSync(path) ? parsePoolConfig(JSON.parse(readFileSync(path, "utf-8"))) : undefined;

/** The JSON form of a pool list (amounts as strings, fees as numbers). */
export function formatPoolConfig(c: PoolConfig): string {
  const json = {
    source: c.source,
    tokens: c.tokens,
    pools: c.pools.map((p) => ({
      name: p.name,
      sides: p.sides.map((s) => ({ asset: s.asset, amount: s.amount.toString(), fee: Number(s.fee) })),
      createFee: Number(p.createFee),
      feeSharing: p.feeSharing === undefined ? null : Number(p.feeSharing),
      allowDynamicFee: p.allowDynamicFee,
      mirrors: p.mirrors,
    })),
  };
  return JSON.stringify(json, null, 2) + "\n";
}

// ---------------------------------------------------------------------------
// Generating the list from a calibration snapshot
// ---------------------------------------------------------------------------

const unitOfAsset = (a: Asset) => a.policyId + a.tokenName;

/** Smallest power of ten of at least DEFAULT_SUPPLY that is ten times `need`. */
export function supplyFor(need: bigint): bigint {
  let s = DEFAULT_SUPPLY;
  while (s < need * 10n) s *= 10n;
  if (s > INT64_MAX) throw new Error(`a pool needs ${need} of one token: more than a token's supply can be`);
  return s;
}

/**
 * The amount of `y` that prices `amountX` of `x` the way their ADA pools do:
 * amountX · (ADA per x) / (ADA per y), floored.
 */
export function impliedAmount(amountX: bigint, adaX: CalibratedPool, adaY: CalibratedPool): bigint {
  return (amountX * BigInt(adaX.reserveA) * BigInt(adaY.reserveB)) / (BigInt(adaX.reserveB) * BigInt(adaY.reserveA));
}

/** How far mainnet's own reserve is from the implied one, in percent (2 decimals). */
const gapPct = (mainnet: bigint, implied: bigint) => (Number(((mainnet - implied) * 10_000n) / implied) / 100).toFixed(2);

export type Generated = {
  config: PoolConfig;
  /** The token list with any tokens the pools need added. */
  tokenConfig: TokenConfig;
  added: TokenSpec[];
  /** Each token's total across all pools, by index. */
  need: Map<number, bigint>;
};

/**
 * The devnet pool list from a snapshot: an ADA pool for every sampled mainnet
 * ADA pool, in the snapshot's order (the largest first, so TKN0–TKN9 copy the
 * ten largest), then a pool for every sampled pool without ADA.
 *
 * Token n copies the token of the n-th sampled ADA pool; tokens past the end of
 * the token list are added to it. ADA pools copy mainnet's reserves exactly. A
 * pool without ADA keeps mainnet's reserve on its first side, and its second
 * side is set at the price its two ADA pools give, so the devnet opens with no
 * arbitrage between them.
 */
export function generatePoolConfig(c: Calibration, tokenConfig: TokenConfig, snapshot: string): Generated {
  const adaPools = c.pools.sampled.filter((p) => isAda(p.assetA));
  const pairs = c.pools.sampledPairs ?? [];
  const known = new Map(tokenConfig.tokens.map((t) => [t.index, t]));

  const indexOf = new Map<string, number>();
  const adaPoolOf = new Map<string, CalibratedPool>();
  const tokens: PoolConfig["tokens"] = [];
  adaPools.forEach((p, i) => {
    const u = unitOfAsset(p.assetB);
    if (indexOf.has(u)) throw new Error(`the snapshot lists two ADA pools for ${p.label}`);
    indexOf.set(u, i);
    adaPoolOf.set(u, p);
    tokens.push({ index: i, mirrors: { label: p.label.slice("ADA/".length), ...p.assetB } });
  });
  const labelOf = (i: number) => known.get(i)?.label ?? `TKN${i}`;

  const pools: PoolSpec[] = adaPools.map((p, i) => ({
    name: `ADA/${labelOf(i)}`,
    sides: [
      { asset: "ada", amount: BigInt(p.reserveA), fee: BigInt(p.feeA) },
      { asset: i, amount: BigInt(p.reserveB), fee: BigInt(p.feeB) },
    ],
    createFee: BigInt(p.feeA),
    feeSharing: p.feeSharing === null ? undefined : BigInt(p.feeSharing),
    allowDynamicFee: p.allowDynamicFee,
    mirrors: { label: p.label, utxo: p.utxo, lpName: p.lpName, reserves: [p.reserveA, p.reserveB] },
  }));

  for (const p of pairs) {
    const [ux, uy] = [unitOfAsset(p.assetA), unitOfAsset(p.assetB)];
    const [ix, iy] = [indexOf.get(ux), indexOf.get(uy)];
    if (ix === undefined || iy === undefined) {
      throw new Error(`${p.label}: the snapshot has no ADA pool for one of its tokens; re-run calibrate.ts --save`);
    }
    const amountX = BigInt(p.reserveA);
    const amountY = impliedAmount(amountX, adaPoolOf.get(ux)!, adaPoolOf.get(uy)!);
    if (amountY <= 0n) throw new Error(`${p.label}: the implied reserve rounds to zero`);
    pools.push({
      name: `${labelOf(ix)}/${labelOf(iy)}`,
      sides: [
        { asset: ix, amount: amountX, fee: BigInt(p.feeA) },
        { asset: iy, amount: amountY, fee: BigInt(p.feeB) },
      ],
      createFee: BigInt(p.feeA),
      feeSharing: p.feeSharing === null ? undefined : BigInt(p.feeSharing),
      allowDynamicFee: p.allowDynamicFee,
      mirrors: {
        label: p.label,
        utxo: p.utxo,
        lpName: p.lpName,
        reserves: [p.reserveA, p.reserveB],
        note:
          `second side set from the two ADA pools' prices: ${amountY}; mainnet's own reserve is ` +
          `${gapPct(BigInt(p.reserveB), amountY)}% off that`,
      },
    });
  }

  const need = new Map<number, bigint>();
  for (const p of pools) {
    for (const s of p.sides) if (s.asset !== "ada") need.set(s.asset, (need.get(s.asset) ?? 0n) + s.amount);
  }
  const added: TokenSpec[] = [];
  for (const t of tokens) {
    const n = need.get(t.index) ?? 0n;
    const have = known.get(t.index);
    if (have) {
      if (n > have.initialSupply) {
        throw new Error(
          `${labelOf(t.index)} (copying ${t.mirrors.label}): the pools need ${n}, more than its supply ${have.initialSupply}`,
        );
      }
    } else {
      added.push({ index: t.index, label: labelOf(t.index), decimals: DEFAULT_DECIMALS, initialSupply: supplyFor(n) });
    }
  }

  return {
    config: { source: { network: c.network, fetchedAt: c.fetchedAt, snapshot }, tokens, pools },
    tokenConfig: { ...tokenConfig, tokens: [...tokenConfig.tokens, ...added] },
    added,
    need,
  };
}

/**
 * devnet-tokens.json with `added` appended, one token per line as written by
 * hand, keeping every other field (holderRole too) as it is.
 */
export function appendTokens(rawText: string, added: readonly TokenSpec[]): string {
  const obj = JSON.parse(rawText) as Record<string, unknown> & { tokens: Record<string, unknown>[] };
  const tokens = [
    ...obj.tokens,
    ...added.map((t) => ({ index: t.index, label: t.label, decimals: t.decimals, initialSupply: t.initialSupply.toString() })),
  ];
  const line = (t: Record<string, unknown>) =>
    `    { ${Object.entries(t).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(", ")} }`;
  const head = Object.entries(obj)
    .filter(([k]) => k !== "tokens")
    .map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  return `{\n${head.join("\n")}\n  "tokens": [\n${tokens.map(line).join(",\n")}\n  ]\n}\n`;
}

// ---------------------------------------------------------------------------
// Planning against the chain
// ---------------------------------------------------------------------------

export type PoolTarget = { feeA: bigint; feeB: bigint; feeSharing: bigint | undefined; allowDynamicFee: boolean };
export type PlannedPool = { spec: PoolSpec; plan: PoolPlan; target: PoolTarget };

/** A side's asset on this chain. */
export function assetOf(ref: PoolAssetRef, tokens: readonly DevnetToken[]): Asset {
  if (ref === "ada") return ADA;
  const t = tokens.find((x) => x.index === ref);
  if (!t) throw new Error(`test token ${ref} is not in devnet-tokens.json`);
  return { policyId: t.policyId, tokenName: "" };
}

/**
 * The create-pool plan (both base fees at createFee, as the factory requires)
 * and the settings the pool is then given, in the devnet's side order: the
 * factory sorts the assets by policy id, so a pool without ADA may have its
 * sides the other way round from mainnet, and each fee follows its asset.
 */
export function planDevnetPool(spec: PoolSpec, tokens: readonly DevnetToken[], poolBatchingHash: string): PlannedPool {
  const [x, y] = spec.sides;
  const ax = assetOf(x.asset, tokens);
  const ay = assetOf(y.asset, tokens);
  const plan = planPool(
    { assetA: ax, amountA: x.amount, assetB: ay, amountB: y.amount, baseFeeNumerator: spec.createFee },
    poolBatchingHash,
  );
  const xFirst = unitOfAsset(plan.assetA) === unitOfAsset(ax);
  return {
    spec,
    plan,
    target: {
      feeA: xFirst ? x.fee : y.fee,
      feeB: xFirst ? y.fee : x.fee,
      feeSharing: spec.feeSharing,
      allowDynamicFee: spec.allowDynamicFee,
    },
  };
}

export type PoolActions = { create: boolean; updateFee: boolean; dynamicFee: boolean };

/**
 * What a pool still needs: creating if it is not on chain, then UpdatePoolFee
 * if its fees differ from the target, then UpdateDynamicFee if that differs.
 * The chain is the record of what is done, so a re-run does only the rest.
 */
export function poolActions(onChain: PoolDatum | undefined, p: PlannedPool): PoolActions {
  const cur = onChain ?? p.plan.datum;
  return {
    create: onChain === undefined,
    updateFee:
      cur.baseFeeANumerator !== p.target.feeA ||
      cur.baseFeeBNumerator !== p.target.feeB ||
      cur.feeSharingNumerator !== p.target.feeSharing,
    dynamicFee: cur.allowDynamicFee !== p.target.allowDynamicFee,
  };
}

/** Does a pool on chain have the target settings? */
export const settingsMatch = (d: PoolDatum, t: PoolTarget) =>
  d.baseFeeANumerator === t.feeA &&
  d.baseFeeBNumerator === t.feeB &&
  d.feeSharingNumerator === t.feeSharing &&
  d.allowDynamicFee === t.allowDynamicFee;

/** What creating `pools` takes from the liquidity provider: lovelace (with each pool's 4.5 ADA) and each token. */
export function creationNeeds(pools: readonly PlannedPool[]) {
  let lovelace = 0n;
  const units = new Map<string, bigint>();
  for (const { plan } of pools) {
    lovelace += plan.poolLovelace;
    for (const [a, q] of [
      [plan.assetA, plan.amountA],
      [plan.assetB, plan.amountB],
    ] as const) {
      if (!isAda(a)) units.set(unitOfAsset(a), (units.get(unitOfAsset(a)) ?? 0n) + q);
    }
  }
  return { lovelace, units };
}

// ---------------------------------------------------------------------------
// The chain's record
// ---------------------------------------------------------------------------

export type PoolTx = { kind: "CreatePool" | "UpdatePoolFee" | "UpdateDynamicFee"; txHash: string; at: string };
export type PoolRecordEntry = {
  lpName: string;
  assetA: string; // unit, "" for ADA
  assetB: string;
  mirrors: string;
  initial?: { reserveA: string; reserveB: string; totalLiquidity: string; creatorLp: string };
  txs: PoolTx[];
};
export type PoolRecord = { pools: Record<string, PoolRecordEntry> };

export const loadPoolRecord = (path = POOL_RECORD): PoolRecord =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as PoolRecord) : { pools: {} };

export function savePoolRecord(r: PoolRecord, path = POOL_RECORD) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(r, null, 2) + "\n");
}

/** Add a confirmed transaction to a pool's record (keyed by the pool's devnet name). */
export function recordPoolTx(r: PoolRecord, p: PlannedPool, kind: PoolTx["kind"], txHash: string, at = new Date().toISOString()) {
  const e = (r.pools[p.spec.name] ??= {
    lpName: p.plan.lpName,
    assetA: unitOfAsset(p.plan.assetA),
    assetB: unitOfAsset(p.plan.assetB),
    mirrors: `${p.spec.mirrors.label} (${p.spec.mirrors.utxo})`,
    txs: [],
  });
  if (kind === "CreatePool") {
    e.initial = {
      reserveA: p.plan.amountA.toString(),
      reserveB: p.plan.amountB.toString(),
      totalLiquidity: p.plan.totalLiquidity.toString(),
      creatorLp: p.plan.creatorLp.toString(),
    };
  }
  e.txs.push({ kind, txHash, at });
  return r;
}
