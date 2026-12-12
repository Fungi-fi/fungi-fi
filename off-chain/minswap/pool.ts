// Pool-creation arithmetic for Minswap DEX V2, ported from the on-chain code so
// the off-chain values are exactly the ones the factory validator recomputes.
//
//   vendor/minswap-dex-v2/lib/amm_dex_v2/utils.ak   constants, sorted_asset,
//                                                   compute_lp_asset_name
//   vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak    calculate_sqrt,
//                                                   calculate_initial_liquidity
//   vendor/minswap-dex-v2/validators/factory_validator.ak  expected pool value
//
// Pure: no wallet, no network. The same values hold on devnet, preprod and
// mainnet because they come from the shared, unparameterised library code.
import { createHash } from "node:crypto";

import type { Asset, PoolDatum } from "./data.js";

/** ADA as an Asset: empty policy id and empty token name. */
export const ADA: Asset = { policyId: "", tokenName: "" };

// utils.ak
export const MIN_POOL_ADA = 4_500_000n; // min_pool_ada: lovelace the pool output keeps on top of reserves
export const DEFAULT_BURN_LIQUIDITY = 10n; // default_burn_liquidity: LP locked in the pool forever
export const MIN_BASE_FEE_NUMERATOR = 5n; // 0.05%
export const MAX_BASE_FEE_NUMERATOR = 2000n; // 20%
export const FEE_DENOMINATOR = 10_000n;
export const MIN_VOL_FEE_NUMERATOR = 0n; // the dynamic (volatility) fee a batcher may add
export const MAX_VOL_FEE_NUMERATOR = 200n; // 2%
export const MIN_TRADING_FEE_NUMERATOR = 5n; // base + vol
export const MAX_TRADING_FEE_NUMERATOR = 2000n;
export const MIN_FEE_SHARING_NUMERATOR = 1666n; // the protocol's cut, as a fraction of the trading fee: 16.66%
export const MAX_FEE_SHARING_NUMERATOR = 5000n; // 50%
export const MAX_INT64 = 9_223_372_036_854_775_807n; // LP minted on creation (pool_validation.ak)

export const isAda = (a: Asset) => a.policyId === "" && a.tokenName === "";
export const unitOf = (a: Asset) => (isAda(a) ? "lovelace" : a.policyId + a.tokenName);

// Plutus less_than_bytearray is lexicographic over bytes with a proper prefix
// sorting first. For lowercase, even-length hex, JS string order is the same.
const lt = (x: string, y: string) => x.toLowerCase() < y.toLowerCase();

/** utils.sorted_asset: strictly ordered by policy id, then token name. */
export const sortedAsset = (a: Asset, b: Asset) =>
  a.policyId.toLowerCase() === b.policyId.toLowerCase()
    ? lt(a.tokenName, b.tokenName)
    : lt(a.policyId, b.policyId);

/** Order a pair the way the factory requires (ADA, if present, is always A). */
export function sortPair<T extends { asset: Asset }>(x: T, y: T): [T, T] {
  if (sortedAsset(x.asset, y.asset)) return [x, y];
  if (sortedAsset(y.asset, x.asset)) return [y, x];
  throw new Error(`a pool needs two different assets, got ${unitOf(x.asset)} twice`);
}

const sha3 = (hex: string) => createHash("sha3-256").update(Buffer.from(hex, "hex")).digest("hex");

/**
 * utils.compute_lp_asset_name: sha3_256(sha3_256(policy_a ++ name_a) ++ sha3_256(policy_b ++ name_b)).
 * (amm-v2-specs.md says SHA_256; the code uses SHA3-256, and the code is what runs.)
 */
export const lpAssetName = (a: Asset, b: Asset) =>
  sha3(sha3(a.policyId + a.tokenName) + sha3(b.policyId + b.tokenName));

/** math.calculate_sqrt, line for line (Newton's method, floor). */
export function calculateSqrt(x: bigint): bigint {
  if (x < 0n) throw new Error("calculate_sqrt: negative input");
  if (x === 0n) return 0n;
  if (x === 1n || x === 2n) return 1n;
  let i1 = x;
  let i2 = x / 2n + 1n;
  while (i2 < i1) {
    i1 = i2;
    i2 = (x / i2 + i2) / 2n;
  }
  return i1;
}

/** math.calculate_initial_liquidity: ceil(sqrt(a * b)). */
export function initialLiquidity(amountA: bigint, amountB: bigint): bigint {
  const p = amountA * amountB;
  const s = calculateSqrt(p);
  return s * s < p ? s + 1n : s;
}

export type CreatePoolRequest = {
  assetA: Asset;
  amountA: bigint;
  assetB: Asset;
  amountB: bigint;
  /** Trading fee in basis points of 10 000, same on both sides: 5 (0.05%) to 2000 (20%). */
  baseFeeNumerator: bigint;
};

/**
 * Everything the create-pool transaction must contain, computed the way
 * factory_validator.ak checks it. The request's pair may come in either order.
 */
export function planPool(req: CreatePoolRequest, poolBatchingHash: string) {
  const [a, b] = sortPair(
    { asset: req.assetA, amount: req.amountA },
    { asset: req.assetB, amount: req.amountB },
  );
  if (a.amount <= 0n || b.amount <= 0n) throw new Error("both initial reserves must be positive");
  const fee = req.baseFeeNumerator;
  if (fee < MIN_BASE_FEE_NUMERATOR || fee > MAX_BASE_FEE_NUMERATOR) {
    throw new Error(
      `base fee numerator must be ${MIN_BASE_FEE_NUMERATOR}..${MAX_BASE_FEE_NUMERATOR} (of ${FEE_DENOMINATOR}), got ${fee}`,
    );
  }

  const totalLiquidity = initialLiquidity(a.amount, b.amount);
  if (totalLiquidity <= DEFAULT_BURN_LIQUIDITY) {
    throw new Error(
      `initial liquidity sqrt(${a.amount} * ${b.amount}) = ${totalLiquidity} must exceed ${DEFAULT_BURN_LIQUIDITY}`,
    );
  }
  const lpName = lpAssetName(a.asset, b.asset);

  const datum: PoolDatum = {
    poolBatchingStakeCredential: poolBatchingHash,
    assetA: a.asset,
    assetB: b.asset,
    totalLiquidity,
    reserveA: a.amount,
    reserveB: b.amount,
    baseFeeANumerator: fee,
    baseFeeBNumerator: fee,
    feeSharingNumerator: undefined, // must be None at creation
    allowDynamicFee: false, // must be False at creation
  };

  return {
    assetA: a.asset,
    assetB: b.asset,
    amountA: a.amount,
    amountB: b.amount,
    lpName,
    totalLiquidity,
    /** LP left in the pool output: MAX_INT64 - (total_liquidity - 10). */
    poolLp: MAX_INT64 - (totalLiquidity - DEFAULT_BURN_LIQUIDITY),
    /** LP the creator walks away with. */
    creatorLp: totalLiquidity - DEFAULT_BURN_LIQUIDITY,
    /** Lovelace in the pool output: 4.5 ADA, plus reserve A when A is ADA. */
    poolLovelace: MIN_POOL_ADA + (isAda(a.asset) ? a.amount : 0n),
    datum,
  };
}

export type PoolPlan = ReturnType<typeof planPool>;

/** Is `lpName` strictly inside this factory element, i.e. can this UTxO mint the pool? */
export const factoryCovers = (f: { head: string; tail: string }, lpName: string) =>
  lt(f.head, lpName) && lt(lpName, f.tail);
