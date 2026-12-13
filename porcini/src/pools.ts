// Reading Minswap V2 pools: find the pool UTxOs and decode their datums.
//
// The datum layout and the LP asset name derivation come from Minswap's
// contracts, vendor/minswap-dex-v2 (commit c3293ad):
//   lib/amm_dex_v2/types.ak   PoolDatum, Asset
//   lib/amm_dex_v2/utils.ak   compute_lp_asset_name
//   src/types/pool.ts         their own PoolDatum encoder
import { createHash } from "node:crypto";

import { Address, Assets, Bytes, Data, InlineDatum, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import type { ProviderClient } from "./chain.js";
import type { Deployment } from "./deployment.js";

/** Trading fee numerators are over this denominator (0.3% = 30). */
export const FEE_DENOMINATOR = 10_000n;

/** A Minswap asset; ADA is the empty policy id and name. */
export type MinswapAsset = { policyId: string; assetName: string };

export type PoolDatum = {
  /** `Constr 0 [Credential]` (StakeCredential::Inline); kept as type + hash. */
  poolBatchingStakeCredential: { type: "Key" | "Script"; hash: string };
  assetA: MinswapAsset;
  assetB: MinswapAsset;
  totalLiquidity: bigint;
  reserveA: bigint;
  reserveB: bigint;
  baseFeeANumerator: bigint;
  baseFeeBNumerator: bigint;
  feeSharingNumerator: bigint | null;
  allowDynamicFee: boolean;
};

export type PoolState = PoolDatum & {
  /** The pool's LP token asset name: the pool's identity across UTxOs. */
  poolId: string;
  /** LP token unit, lpPolicyId + poolId. */
  lpUnit: string;
  outRef: string;
  address: string;
  /** All lovelace in the UTxO (the ADA reserve, if any, plus the min-ADA deposit). */
  lovelace: bigint;
  datumCbor: string;
};

export type FetchResult = {
  pools: PoolState[];
  /** Pool-NFT UTxOs that could not be decoded, and why. Never silently dropped. */
  skipped: { outRef: string; reason: string }[];
};

// ---------- Plutus data helpers ----------

class DatumError extends Error {}

function constr(d: Data.Data, what: string, fieldCount?: number): Data.Constr {
  if (!Data.isConstr(d)) throw new DatumError(`${what}: expected a constructor`);
  if (fieldCount !== undefined && d.fields.length !== fieldCount) {
    throw new DatumError(`${what}: expected ${fieldCount} fields, got ${d.fields.length}`);
  }
  return d;
}

function int(d: Data.Data | undefined, what: string): bigint {
  if (typeof d !== "bigint") throw new DatumError(`${what}: expected an integer`);
  return d;
}

function bytes(d: Data.Data | undefined, what: string): string {
  if (!(d instanceof Uint8Array)) throw new DatumError(`${what}: expected bytes`);
  return Bytes.toHex(d);
}

function asset(d: Data.Data | undefined, what: string): MinswapAsset {
  const c = constr(d!, what, 2);
  if (c.index !== 0n) throw new DatumError(`${what}: expected Asset (constructor 0)`);
  return { policyId: bytes(c.fields[0], `${what}.policy_id`), assetName: bytes(c.fields[1], `${what}.asset_name`) };
}

/** Decode a Minswap V2 `PoolDatum`. Throws if the data doesn't have its shape. */
export function decodePoolDatum(d: Data.Data): PoolDatum {
  const c = constr(d, "PoolDatum", 10);
  if (c.index !== 0n) throw new DatumError("PoolDatum: expected constructor 0");
  const f = c.fields;

  // StakeCredential::Inline(Credential) = Constr 0 [Constr 0|1 [hash]]
  const stake = constr(f[0]!, "pool_batching_stake_credential", 1);
  if (stake.index !== 0n) throw new DatumError("pool_batching_stake_credential: expected an inline credential");
  const cred = constr(stake.fields[0]!, "pool_batching_stake_credential.credential", 1);
  if (cred.index > 1n) throw new DatumError("pool_batching_stake_credential: unknown credential type");

  // Option<Int>: Some = Constr 0 [n], None = Constr 1 []
  const feeOpt = constr(f[8]!, "fee_sharing_numerator_opt");
  let feeSharingNumerator: bigint | null;
  if (feeOpt.index === 0n && feeOpt.fields.length === 1) feeSharingNumerator = int(feeOpt.fields[0], "fee_sharing_numerator");
  else if (feeOpt.index === 1n && feeOpt.fields.length === 0) feeSharingNumerator = null;
  else throw new DatumError("fee_sharing_numerator_opt: expected Some(n) or None");

  // Bool: False = Constr 0 [], True = Constr 1 []
  const dyn = constr(f[9]!, "allow_dynamic_fee", 0);
  if (dyn.index > 1n) throw new DatumError("allow_dynamic_fee: expected a Bool");

  return {
    poolBatchingStakeCredential: {
      type: cred.index === 0n ? "Key" : "Script",
      hash: bytes(cred.fields[0], "pool_batching_stake_credential.hash"),
    },
    assetA: asset(f[1], "asset_a"),
    assetB: asset(f[2], "asset_b"),
    totalLiquidity: int(f[3], "total_liquidity"),
    reserveA: int(f[4], "reserve_a"),
    reserveB: int(f[5], "reserve_b"),
    baseFeeANumerator: int(f[6], "base_fee_a_numerator"),
    baseFeeBNumerator: int(f[7], "base_fee_b_numerator"),
    feeSharingNumerator,
    allowDynamicFee: dyn.index === 1n,
  };
}

// ---------- derived values ----------

const sha3 = (data: Uint8Array) => new Uint8Array(createHash("sha3-256").update(data).digest());

/** Minswap's compute_lp_asset_name: sha3(sha3(policyA ‖ nameA) ‖ sha3(policyB ‖ nameB)), as hex. */
export function lpAssetName(a: MinswapAsset, b: MinswapAsset): string {
  const ident = (x: MinswapAsset) => sha3(Bytes.fromHex(x.policyId + x.assetName));
  const pair = new Uint8Array(64);
  pair.set(ident(a), 0);
  pair.set(ident(b), 32);
  return Bytes.toHex(sha3(pair));
}

/** `lovelace` for ADA, otherwise policy id + asset name hex (the SDK's unit format). */
export const assetUnit = (a: MinswapAsset) => (a.policyId === "" && a.assetName === "" ? "lovelace" : a.policyId + a.assetName);

/**
 * num / den as a decimal string with up to `decimals` fractional digits
 * (truncated, trailing zeros removed). Null when den is 0.
 */
export function ratio(num: bigint, den: bigint, decimals = 18): string | null {
  if (den === 0n) return null;
  const neg = num < 0n !== den < 0n && num !== 0n;
  const n = num < 0n ? -num : num;
  const d = den < 0n ? -den : den;
  const whole = n / d;
  const scale = 10n ** BigInt(decimals);
  const frac = (((n % d) * scale) / d).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Prices in raw units (no token decimals applied): how much of one side one unit of the other buys. */
export const prices = (p: Pick<PoolDatum, "reserveA" | "reserveB">) => ({
  priceAInB: ratio(p.reserveB, p.reserveA),
  priceBInA: ratio(p.reserveA, p.reserveB),
});

// ---------- fetching ----------

const outRefOf = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${Number(u.index)}`;

/** Turn one UTxO into a pool, or throw with the reason it isn't a valid one. */
export function poolFromUtxo(u: UTxO.UTxO, deployment: Deployment): PoolState {
  if (Assets.getByUnit(u.assets, deployment.poolNftUnit) !== 1n) throw new DatumError("does not hold exactly one pool NFT");
  if (!(u.datumOption instanceof InlineDatum.InlineDatum)) throw new DatumError("pool datum is not inline");
  const datum = decodePoolDatum(u.datumOption.data);
  const poolId = lpAssetName(datum.assetA, datum.assetB);
  return {
    ...datum,
    poolId,
    lpUnit: deployment.lpPolicyId + poolId,
    outRef: outRefOf(u),
    address: Address.toBech32(u.address),
    lovelace: Assets.lovelaceOf(u.assets),
    datumCbor: Data.toCBORHex(u.datumOption.data),
  };
}

/**
 * Every Minswap V2 pool of the deployment: the UTxOs at its pool addresses that
 * hold the pool NFT. Uses `getUtxos` and filters locally rather than
 * `getUtxosWithUnit`, because the Blockfrost provider maps a 404 to "no UTxOs"
 * and so would hide an indexer that doesn't serve `/utxos/{unit}`.
 */
export async function fetchPools(client: Pick<ProviderClient, "getUtxos">, deployment: Deployment): Promise<FetchResult> {
  const utxos: UTxO.UTxO[] = [];
  for (const addr of deployment.poolAddresses) utxos.push(...(await client.getUtxos(Address.fromBech32(addr))));
  return decodePools(utxos, deployment);
}

/**
 * Only the pools of these LP tokens: a pool holds all of its LP tokens that nobody has.
 * For public networks, where reading every pool takes seconds and a request per hundred.
 * Their indexers do serve `/utxos/{unit}` (see fetchPools).
 */
export async function fetchPoolsOf(client: Pick<ProviderClient, "getUtxosWithUnit">, deployment: Deployment, lpUnits: readonly string[]): Promise<FetchResult> {
  const reads = lpUnits.flatMap((unit) => deployment.poolAddresses.map((addr) => client.getUtxosWithUnit(Address.fromBech32(addr), unit)));
  const { pools, skipped } = decodePools((await Promise.all(reads)).flat(), deployment);
  return { pools: pools.filter((p) => lpUnits.includes(p.lpUnit)), skipped };
}

function decodePools(utxos: readonly UTxO.UTxO[], deployment: Deployment): FetchResult {
  const seen = new Set<string>();
  const result: FetchResult = { pools: [], skipped: [] };
  for (const u of utxos) {
    if (Assets.getByUnit(u.assets, deployment.poolNftUnit) === 0n) continue; // not a pool
    const ref = outRefOf(u);
    if (seen.has(ref)) continue;
    seen.add(ref);
    try {
      result.pools.push(poolFromUtxo(u, deployment));
    } catch (e) {
      if (!(e instanceof DatumError)) throw e;
      result.skipped.push({ outRef: ref, reason: e.message });
    }
  }
  return result;
}
