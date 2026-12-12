// How a Minswap DEX V2 liquidity provider earns, and the pool's fee-admin
// actions, ported from the on-chain code (spec/minswap-lp-fees.md):
//
//   vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak             calculate_withdraw,
//                                                            calculate_earned_fee_in
//   vendor/minswap-dex-v2/lib/amm_dex_v2/pool_validation.ak  get_batching_pool,
//                                                            validate_update_pool_parameters,
//                                                            validate_withdraw_fee_sharing
//
// LPs are never paid fees. A swap adds its whole input, less the protocol's
// cut, to the datum reserve while pricing only (10000 − fee)/10000 of it, and
// total_liquidity stays the same, so every LP token owns a little more. An LP
// collects by withdrawing or zapping out. The protocol's cut stays in the pool
// UTxO's value but not in its datum reserves, until the fee-sharing taker
// withdraws it. LP-owned assets are the datum reserves, never the UTxO value.
//
// Pure: no wallet, no network. Every function reads only datum fields, so it
// works the same on devnet, preprod and mainnet.
import type { PoolDatum } from "./data.js";
import { addTo, earnedFeeIn, floorDiv, type PoolView, withdrawAmount, type Value } from "./liquidity.js";
import {
  calculateSqrt,
  DEFAULT_BURN_LIQUIDITY,
  FEE_DENOMINATOR,
  MAX_BASE_FEE_NUMERATOR,
  MAX_FEE_SHARING_NUMERATOR,
  MIN_BASE_FEE_NUMERATOR,
  MIN_FEE_SHARING_NUMERATOR,
  unitOf,
} from "./pool.js";

// ---------------------------------------------------------------------------
// What an LP owns
// ---------------------------------------------------------------------------

export type LpPosition = {
  lp: bigint;
  /** lp / total_liquidity, as a float for display (the amounts below are exact). */
  share: number;
  /** What a Withdraw of `lp` pays out now, before the batcher fee (calculate_withdraw). */
  amountA: bigint;
  amountB: bigint;
};

export function lpPosition(datum: PoolDatum, lp: bigint): LpPosition {
  if (lp < 0n || lp > datum.totalLiquidity) throw new Error(`LP amount ${lp} must be in 0..${datum.totalLiquidity}`);
  const [amountA, amountB] = withdrawAmount(datum.reserveA, datum.reserveB, lp, datum.totalLiquidity);
  return { lp, share: ratio(lp, datum.totalLiquidity), amountA, amountB };
}

/**
 * LP tokens nobody holds: default_burn_liquidity (10) stays in the pool from
 * creation on. They count in total_liquidity, so they earn a share of fees
 * that no one can withdraw.
 */
export const circulatingLp = (datum: PoolDatum) => datum.totalLiquidity - DEFAULT_BURN_LIQUIDITY;

// ---------------------------------------------------------------------------
// Yield: the growth index
// ---------------------------------------------------------------------------

/** Fixed-point scale of the growth index. */
export const GROWTH_SCALE = 10n ** 18n;

/**
 * sqrt(reserve_a · reserve_b) / total_liquidity, scaled by GROWTH_SCALE.
 *
 * It is the geometric value of one LP token, so a price move alone doesn't
 * change it: a swap without a fee keeps reserve_a · reserve_b, and the fee is
 * what makes it grow. Deposits and withdrawals scale both sides with
 * total_liquidity and leave it level (rounding, always in the pool's favour,
 * moves it up a hair). Its growth between two readings is therefore the LP fee
 * yield over that time, net of the protocol's cut and before impermanent loss.
 * A Donation also raises it.
 */
export function growthIndex(datum: PoolDatum): bigint {
  if (datum.totalLiquidity <= 0n) throw new Error("pool has no liquidity");
  return calculateSqrt(datum.reserveA * datum.reserveB * GROWTH_SCALE * GROWTH_SCALE) / datum.totalLiquidity;
}

export type FeeGrowth = {
  before: bigint;
  after: bigint;
  /** after / before − 1 */
  growth: number;
};

/** Fee yield between two readings of the same pool. */
export function feeGrowth(before: PoolDatum, after: PoolDatum): FeeGrowth {
  if (unitOf(before.assetA) !== unitOf(after.assetA) || unitOf(before.assetB) !== unitOf(after.assetB)) {
    throw new Error("the two readings are of different pools");
  }
  const b = growthIndex(before);
  const a = growthIndex(after);
  return { before: b, after: a, growth: ratio(a - b, b) };
}

const YEAR_MS = 365n * 24n * 3600n * 1000n;

/** Compound `growth` over `elapsedMs` to a yearly rate. A projection, not a promise. */
export function annualise(growth: number, elapsedMs: bigint): number {
  if (elapsedMs <= 0n) throw new Error("the readings must be at different times");
  return Math.pow(1 + growth, ratio(YEAR_MS, elapsedMs)) - 1;
}

// ---------------------------------------------------------------------------
// Where a swap's fee goes
// ---------------------------------------------------------------------------

export type SwapFeeSplit = {
  /** amount_in · fee / 10000: the part of the input the curve doesn't price. */
  tradingFee: bigint;
  /** calculate_earned_fee_in: stays in the pool's value, leaves its datum reserve. */
  protocol: bigint;
  /** tradingFee − protocol: what the swap adds to the LPs' reserve above the priced part. */
  lp: bigint;
};

/**
 * For reporting only. On chain the LP part is never computed: it is simply
 * the part of the input left in the datum reserve without being priced (plus
 * rounding, which also stays with the LPs).
 */
export function swapFeeSplit(amountIn: bigint, tradingFee: bigint, feeSharing: bigint | undefined): SwapFeeSplit {
  const trading = floorDiv(amountIn * tradingFee, FEE_DENOMINATOR);
  const protocol = earnedFeeIn(amountIn, tradingFee, feeSharing);
  return { tradingFee: trading, protocol, lp: trading - protocol };
}

/**
 * The protocol's cut not yet withdrawn: value reserve − datum reserve on each
 * side. This is exactly what WithdrawFeeSharing takes.
 */
export function protocolFeeBalance(view: PoolView): { a: bigint; b: bigint } {
  const s = view.state;
  return { a: s.valueReserveA - s.datumReserveA, b: s.valueReserveB - s.datumReserveB };
}

// ---------------------------------------------------------------------------
// Fee admin (pool_validation.validate_update_pool_parameters,
// validate_withdraw_fee_sharing). On mainnet and preprod only Minswap's
// GlobalSetting roles can sign these.
// ---------------------------------------------------------------------------

const inRange = (what: string, x: bigint, min: bigint, max: bigint) => {
  if (x < min || x > max) throw new Error(`${what} ${x} must be in ${min}..${max}`);
};

export type PoolFeeSettings = { feeA: bigint; feeB: bigint; feeSharing: bigint | undefined };

/**
 * UpdatePoolFee (signed by pool_fee_updater): new base fees, each in [5, 2000]
 * (A and B may differ after creation), and fee sharing None or in
 * [1666, 5000]. Every other datum field and the pool value stay the same.
 */
export function planUpdatePoolFee(datum: PoolDatum, s: PoolFeeSettings): PoolDatum {
  inRange("base fee A", s.feeA, MIN_BASE_FEE_NUMERATOR, MAX_BASE_FEE_NUMERATOR);
  inRange("base fee B", s.feeB, MIN_BASE_FEE_NUMERATOR, MAX_BASE_FEE_NUMERATOR);
  if (s.feeSharing !== undefined) {
    inRange("fee sharing", s.feeSharing, MIN_FEE_SHARING_NUMERATOR, MAX_FEE_SHARING_NUMERATOR);
  }
  if (
    s.feeA === datum.baseFeeANumerator &&
    s.feeB === datum.baseFeeBNumerator &&
    s.feeSharing === datum.feeSharingNumerator
  ) {
    throw new Error("the pool already has these fee settings");
  }
  return { ...datum, baseFeeANumerator: s.feeA, baseFeeBNumerator: s.feeB, feeSharingNumerator: s.feeSharing };
}

/**
 * UpdateDynamicFee (signed by pool_dynamic_fee_updater): only
 * allow_dynamic_fee changes. Every other datum field and the pool value stay
 * the same.
 */
export function planUpdateDynamicFee(datum: PoolDatum, allow: boolean): PoolDatum {
  if (datum.allowDynamicFee === allow) throw new Error(`the pool's dynamic fee is already ${allow ? "on" : "off"}`);
  return { ...datum, allowDynamicFee: allow };
}

export type WithdrawFeeSharingPlan = {
  /** What the transaction takes from the pool, to the fee-sharing taker. */
  taken: { a: bigint; b: bigint };
  /** The pool output's exact value; its datum is unchanged. */
  poolOutValue: Value;
};

/**
 * WithdrawFeeSharing (signed by fee_sharing_taker): the pool output keeps its
 * datum and loses exactly the protocol's balance on each side, all of it.
 * After it, the value reserves equal the datum reserves.
 */
export function planWithdrawFeeSharing(view: PoolView, value: Value): WithdrawFeeSharingPlan {
  const taken = protocolFeeBalance(view);
  if (taken.a < 0n || taken.b < 0n) throw new Error("pool value is below its datum reserves");
  if (taken.a === 0n && taken.b === 0n) throw new Error("the pool has no protocol fee to withdraw");
  let out = addTo(value, unitOf(view.datum.assetA), -taken.a);
  out = addTo(out, unitOf(view.datum.assetB), -taken.b);
  return { taken, poolOutValue: out };
}

const ratio = (n: bigint, d: bigint) => {
  if (d === 0n) throw new Error("division by zero");
  // Enough precision for display: scale to 1e12 before converting.
  return Number((n * 10n ** 12n) / d) / 1e12;
};
