// Swap / deposit / withdraw arithmetic for Minswap DEX V2, ported from the
// on-chain code so off-chain values are exactly the ones the validators recompute.
//
//   vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak              calculate_amount_out,
//                                                             calculate_earned_fee_in,
//                                                             calculate_deposit_swap_amount,
//                                                             calculate_deposit_amount,
//                                                             calculate_withdraw,
//                                                             calculate_zap_out,
//                                                             calculate_earned_fee_in_fraction
//   vendor/minswap-dex-v2/lib/amm_dex_v2/order_validation.ak  validate_swap_exact_in,
//                                                             validate_deposit, validate_withdraw,
//                                                             validate_zap_out, apply_orders
//                                                             (expiry), get_returnable_value
//   vendor/minswap-dex-v2/lib/amm_dex_v2/pool_validation.ak   get_batching_pool (pool value)
//
// Two users of this module:
//   - the wallet placing an order: what the order holds and the slippage floor
//     (minimum_receive, minimum_lp, minimum_asset_a/b) it writes into the datum;
//   - the batcher applying orders: each order's exact output value and the
//     pool's next state.
// Pure: no wallet, no network. Values are Records keyed by unit ("lovelace" or
// policyId + tokenName hex), which Assets.fromRecord turns into Assets.
import type { Asset, OrderDatum, PoolDatum } from "./data.js";
import {
  calculateSqrt,
  FEE_DENOMINATOR,
  isAda,
  MAX_TRADING_FEE_NUMERATOR,
  MAX_VOL_FEE_NUMERATOR,
  MIN_POOL_ADA,
  MIN_TRADING_FEE_NUMERATOR,
  MIN_VOL_FEE_NUMERATOR,
  unitOf,
} from "./pool.js";

export type Value = Record<string, bigint>;

/** Aiken's `/` is floor division; BigInt `/` truncates toward zero. */
export const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return (a % b !== 0n) && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
};

const get = (v: Value, unit: string) => v[unit] ?? 0n;
export const addTo = (v: Value, unit: string, q: bigint): Value => {
  const out = { ...v, [unit]: get(v, unit) + q };
  if (out[unit] === 0n) delete out[unit];
  return out;
};
export const quantity = (v: Value, a: Asset) => get(v, unitOf(a));
/** Equal as multisets of (unit, quantity), ignoring zero entries. */
export const sameValue = (x: Value, y: Value) => {
  const units = new Set([...Object.keys(x), ...Object.keys(y)]);
  for (const u of units) if (get(x, u) !== get(y, u)) return false;
  return true;
};

// ---------------------------------------------------------------------------
// math.ak
// ---------------------------------------------------------------------------

/** calculate_amount_out: what a swap of `amountIn` pays out, after the trading fee. */
export function amountOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, tradingFeeNumerator: bigint): bigint {
  const inWithFee = (FEE_DENOMINATOR - tradingFeeNumerator) * amountIn;
  return floorDiv(inWithFee * reserveOut, FEE_DENOMINATOR * reserveIn + inWithFee);
}

/**
 * pool_validation.get_trading_fee_numerator: the fee a batch charges on one
 * side. The batcher's vol fee counts only when the pool allows a dynamic fee;
 * otherwise it is ignored unchecked. The result must stay in [5, 2000]: the
 * validator fails the batch rather than capping it.
 */
export function effectiveTradingFee(baseFee: bigint, volFee: bigint | undefined, allowDynamicFee: boolean): bigint {
  let fee = baseFee;
  if (allowDynamicFee && volFee !== undefined) {
    if (volFee < MIN_VOL_FEE_NUMERATOR || volFee > MAX_VOL_FEE_NUMERATOR) {
      throw new Error(`vol fee ${volFee} must be in ${MIN_VOL_FEE_NUMERATOR}..${MAX_VOL_FEE_NUMERATOR}`);
    }
    fee += volFee;
  }
  if (fee < MIN_TRADING_FEE_NUMERATOR || fee > MAX_TRADING_FEE_NUMERATOR) {
    throw new Error(`trading fee ${fee} must be in ${MIN_TRADING_FEE_NUMERATOR}..${MAX_TRADING_FEE_NUMERATOR}`);
  }
  return fee;
}

/** calculate_earned_fee_in: the fee-sharing cut of a swap input, which stays in the pool's value but leaves its datum reserve. */
export function earnedFeeIn(amountIn: bigint, tradingFeeNumerator: bigint, feeSharingNumerator: bigint | undefined): bigint {
  if (feeSharingNumerator === undefined) return 0n;
  return floorDiv(amountIn * tradingFeeNumerator * feeSharingNumerator, FEE_DENOMINATOR * FEE_DENOMINATOR);
}

/** calculate_earned_fee_in_fraction: the fee-sharing cut of a fractional swap input. */
export function earnedFeeInFraction(
  amountInNumerator: bigint,
  amountInDenominator: bigint,
  tradingFeeNumerator: bigint,
  feeSharingNumerator: bigint | undefined,
): bigint {
  if (feeSharingNumerator === undefined) return 0n;
  return floorDiv(
    amountInNumerator * tradingFeeNumerator * feeSharingNumerator,
    amountInDenominator * FEE_DENOMINATOR * FEE_DENOMINATOR,
  );
}

/**
 * calculate_deposit_swap_amount: how much of the over-supplied side a deposit
 * swaps so the remainder matches the pool ratio, as (numerator, denominator).
 */
export function depositSwapAmount(
  amountIn: bigint,
  amountOut: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  tradingFeeNumerator: bigint,
): [bigint, bigint] {
  const D = FEE_DENOMINATOR;
  const x = (amountOut + reserveOut) * reserveIn;
  const y = 4n * (amountOut + reserveOut) * (amountOut * reserveIn * reserveIn - amountIn * reserveIn * reserveOut);
  const z = 2n * (amountOut + reserveOut);
  const b = (2n * D - tradingFeeNumerator) * x;
  const a = b * b - y * D * (D - tradingFeeNumerator);
  return [calculateSqrt(a) - b, z * (D - tradingFeeNumerator)];
}

/** calculate_deposit_amount: (earned_fee_a, earned_fee_b, lp_amount). */
export function depositAmount(p: {
  amountA: bigint;
  amountB: bigint;
  reserveA: bigint;
  reserveB: bigint;
  totalLiquidity: bigint;
  tradingFeeANumerator: bigint;
  tradingFeeBNumerator: bigint;
  feeSharingNumerator: bigint | undefined;
}): [bigint, bigint, bigint] {
  const ratioA = floorDiv(p.amountA * p.totalLiquidity, p.reserveA);
  const ratioB = floorDiv(p.amountB * p.totalLiquidity, p.reserveB);
  if (ratioA > ratioB) {
    const [n, d] = depositSwapAmount(p.amountA, p.amountB, p.reserveA, p.reserveB, p.tradingFeeANumerator);
    const fee = earnedFeeInFraction(n, d, p.tradingFeeANumerator, p.feeSharingNumerator);
    const lp = floorDiv((p.amountA * d - n) * p.totalLiquidity, p.reserveA * d + n);
    return [fee, 0n, lp];
  }
  if (ratioA < ratioB) {
    const [n, d] = depositSwapAmount(p.amountB, p.amountA, p.reserveB, p.reserveA, p.tradingFeeBNumerator);
    const fee = earnedFeeInFraction(n, d, p.tradingFeeBNumerator, p.feeSharingNumerator);
    const lp = floorDiv((p.amountB * d - n) * p.totalLiquidity, p.reserveB * d + n);
    return [0n, fee, lp];
  }
  return [0n, 0n, ratioA];
}

/** calculate_withdraw: (amount_a, amount_b) for `lp` LP tokens. */
export const withdrawAmount = (reserveA: bigint, reserveB: bigint, lp: bigint, totalLiquidity: bigint): [bigint, bigint] => [
  floorDiv(lp * reserveA, totalLiquidity),
  floorDiv(lp * reserveB, totalLiquidity),
];

/**
 * calculate_zap_out: withdraw `lp`, then swap the share of the asset not
 * wanted into the other one against the reserves left after the withdrawal.
 * aToB: receive only B. Returns (earned_fee_a, earned_fee_b, amount_out).
 */
export function zapOutAmount(p: {
  lp: bigint;
  reserveA: bigint;
  reserveB: bigint;
  totalLiquidity: bigint;
  aToB: boolean;
  tradingFeeANumerator: bigint;
  tradingFeeBNumerator: bigint;
  feeSharingNumerator: bigint | undefined;
}): [bigint, bigint, bigint] {
  const [wA, wB] = withdrawAmount(p.reserveA, p.reserveB, p.lp, p.totalLiquidity);
  const [rA, rB] = [p.reserveA - wA, p.reserveB - wB];
  if (p.aToB) {
    const extra = amountOut(rA, rB, wA, p.tradingFeeANumerator);
    return [earnedFeeIn(wA, p.tradingFeeANumerator, p.feeSharingNumerator), 0n, wB + extra];
  }
  const extra = amountOut(rB, rA, wB, p.tradingFeeBNumerator);
  return [0n, earnedFeeIn(wB, p.tradingFeeBNumerator, p.feeSharingNumerator), wA + extra];
}

// ---------------------------------------------------------------------------
// The pool as the batching validator sees it (pool_validation.get_batching_pool)
// ---------------------------------------------------------------------------

/** (datum_reserve_a, datum_reserve_b, value_reserve_a, value_reserve_b, total_liquidity) */
export type PoolState = {
  datumReserveA: bigint;
  datumReserveB: bigint;
  valueReserveA: bigint;
  valueReserveB: bigint;
  totalLiquidity: bigint;
};

export type PoolView = {
  datum: PoolDatum;
  lpAsset: Asset;
  poolNft: Asset;
  /** LP tokens still held by the pool output (MAX_INT64 minus circulating). */
  lpInPool: bigint;
  state: PoolState;
};

/** The exact value a pool output must hold (get_batching_pool's estimate_pool_*_value). */
export function poolValue(v: { lpAsset: Asset; poolNft: Asset; assetA: Asset; assetB: Asset }, s: PoolState, lpInPool: bigint): Value {
  let out: Value = {};
  out = addTo(out, unitOf(v.poolNft), 1n);
  out = addTo(out, unitOf(v.assetA), s.valueReserveA);
  out = addTo(out, unitOf(v.assetB), s.valueReserveB);
  out = addTo(out, unitOf(v.lpAsset), lpInPool);
  out = addTo(out, "lovelace", MIN_POOL_ADA);
  return out;
}

/**
 * Read a pool UTxO the way the batching validator does, and check its value
 * is exactly what the validator expects (so a batch against it can succeed).
 */
export function viewPool(datum: PoolDatum, value: Value, lpAsset: Asset, poolNft: Asset): PoolView {
  const a = datum.assetA;
  const valueReserveA = quantity(value, a) - (isAda(a) ? MIN_POOL_ADA : 0n);
  const state: PoolState = {
    datumReserveA: datum.reserveA,
    datumReserveB: datum.reserveB,
    valueReserveA,
    valueReserveB: quantity(value, datum.assetB),
    totalLiquidity: datum.totalLiquidity,
  };
  const lpInPool = quantity(value, lpAsset);
  const v = { lpAsset, poolNft, assetA: a, assetB: datum.assetB };
  if (!sameValue(poolValue(v, state, lpInPool), value)) {
    throw new Error("pool UTxO value is not of the form the pool validator accepts");
  }
  return { datum, lpAsset, poolNft, lpInPool, state };
}

// ---------------------------------------------------------------------------
// Placing an order (the wallet)
// ---------------------------------------------------------------------------

/** What Minswap's own sample batcher uses: 2 ADA max batcher fee, 2 ADA for the output. */
export const DEFAULT_MAX_BATCHER_FEE = 2_000_000n;
export const DEFAULT_OUTPUT_ADA = 2_000_000n;

/** Lower `x` by `slippageBps` basis points, never below 1 (the validator wants > 0). */
export const withSlippage = (x: bigint, slippageBps: bigint) => {
  const v = floorDiv(x * (10_000n - slippageBps), 10_000n);
  return v > 0n ? v : 1n;
};

export type SwapPlan = {
  /** true: the order pays asset A and receives asset B. */
  aToB: boolean;
  amountIn: bigint;
  expectedOut: bigint;
  minimumReceive: bigint;
  /** The trading fee the estimate used, out of 10_000 (the pool's base fee). */
  tradingFeeNumerator: bigint;
  /** How far the expected rate is below the pool's spot rate, in basis points (fee included). */
  priceImpactBps: bigint;
  orderValue: Value;
};

/**
 * A SwapExactIn order paying `amountIn` of one pool asset for the other. The
 * order holds the input, the max batcher fee and `outputAda` to carry the
 * output back.
 *
 * The estimate uses the pool's base fee, which is what a batch charges when its
 * redeemer carries no volatility fee (vol_fees = [None]: what Minswap's mainnet
 * and preprod batchers send, and fungi-fi's batcher by default). A pool with
 * allow_dynamic_fee lets the batcher add up to max_vol_fee_numerator (2%), so
 * slippage should cover that on such pools; no mainnet pool allows it today
 * (spec/minswap-lp-fees.md, calibration).
 */
export function planSwap(
  pool: PoolView,
  aToB: boolean,
  amountIn: bigint,
  opts: { slippageBps: bigint; maxBatcherFee: bigint; outputAda: bigint },
): SwapPlan {
  if (amountIn <= 0n) throw new Error("the swap amount must be positive");
  const d = pool.datum;
  const [assetIn, reserveIn, reserveOut, fee] = aToB
    ? [d.assetA, d.reserveA, d.reserveB, d.baseFeeANumerator]
    : [d.assetB, d.reserveB, d.reserveA, d.baseFeeBNumerator];
  const expectedOut = amountOut(reserveIn, reserveOut, amountIn, fee);
  if (expectedOut <= 0n) throw new Error(`swapping ${amountIn} returns nothing: the amount is too small for this pool`);
  // spot output for amountIn is amountIn * reserveOut / reserveIn
  const priceImpactBps = 10_000n - floorDiv(expectedOut * reserveIn * 10_000n, amountIn * reserveOut);
  const orderValue = addTo({ lovelace: opts.maxBatcherFee + opts.outputAda }, unitOf(assetIn), amountIn);
  return {
    aToB,
    amountIn,
    expectedOut,
    minimumReceive: withSlippage(expectedOut, opts.slippageBps),
    tradingFeeNumerator: fee,
    priceImpactBps,
    orderValue,
  };
}

export type DepositPlan = {
  amountA: bigint;
  amountB: bigint;
  expectedLp: bigint;
  minimumLp: bigint;
  orderValue: Value;
};

/**
 * A deposit order for `amountA` of the pool's asset A and `amountB` of asset B
 * (either may be 0 for a one-sided deposit). The order holds the deposit, the
 * max batcher fee and `outputAda` to carry the LP back.
 */
export function planDeposit(
  pool: PoolView,
  amountA: bigint,
  amountB: bigint,
  opts: { slippageBps: bigint; maxBatcherFee: bigint; outputAda: bigint },
): DepositPlan {
  if (amountA < 0n || amountB < 0n || amountA + amountB <= 0n) {
    throw new Error("deposit amounts must be non-negative and not both zero");
  }
  const d = pool.datum;
  const [, , expectedLp] = depositAmount({
    amountA,
    amountB,
    reserveA: d.reserveA,
    reserveB: d.reserveB,
    totalLiquidity: d.totalLiquidity,
    tradingFeeANumerator: d.baseFeeANumerator,
    tradingFeeBNumerator: d.baseFeeBNumerator,
    feeSharingNumerator: d.feeSharingNumerator,
  });
  if (expectedLp <= 0n) throw new Error(`a deposit of ${amountA} A and ${amountB} B is too small: it would earn no LP`);
  let orderValue: Value = { lovelace: opts.maxBatcherFee + opts.outputAda };
  orderValue = addTo(orderValue, unitOf(d.assetA), amountA);
  orderValue = addTo(orderValue, unitOf(d.assetB), amountB);
  return { amountA, amountB, expectedLp, minimumLp: withSlippage(expectedLp, opts.slippageBps), orderValue };
}

export type WithdrawPlan = {
  lp: bigint;
  expectedA: bigint;
  expectedB: bigint;
  minimumA: bigint;
  minimumB: bigint;
  orderValue: Value;
};

/** A withdraw order: it hands `lp` LP back to the pool for its share of A and B. */
export function planWithdraw(
  pool: PoolView,
  lp: bigint,
  opts: { slippageBps: bigint; maxBatcherFee: bigint; outputAda: bigint },
): WithdrawPlan {
  if (lp <= 0n) throw new Error("the LP amount to withdraw must be positive");
  const d = pool.datum;
  const [expectedA, expectedB] = withdrawAmount(d.reserveA, d.reserveB, lp, d.totalLiquidity);
  if (expectedA <= 0n || expectedB <= 0n) {
    throw new Error(`withdrawing ${lp} LP returns ${expectedA} A and ${expectedB} B: both must be positive`);
  }
  const orderValue = addTo({ lovelace: opts.maxBatcherFee + opts.outputAda }, unitOf(pool.lpAsset), lp);
  return {
    lp,
    expectedA,
    expectedB,
    minimumA: withSlippage(expectedA, opts.slippageBps),
    minimumB: withSlippage(expectedB, opts.slippageBps),
    orderValue,
  };
}

export type ZapOutPlan = {
  /** true: the order receives only asset B. */
  aToB: boolean;
  lp: bigint;
  /** The plain withdrawal the zap starts from: the share of each asset. */
  withdrawnA: bigint;
  withdrawnB: bigint;
  expectedOut: bigint;
  minimumReceive: bigint;
  /** The trading fee on the internal swap, out of 10_000 (the base fee of the side swapped in). */
  tradingFeeNumerator: bigint;
  orderValue: Value;
};

/**
 * A ZapOut order: hand `lp` LP back and receive only one asset. The batch
 * withdraws the LP's share of A and B and swaps the unwanted share into the
 * wanted asset in the same step, paying the trading fee on that swap. Same
 * fee caveat as planSwap on pools with allow_dynamic_fee.
 */
export function planZapOut(
  pool: PoolView,
  aToB: boolean,
  lp: bigint,
  opts: { slippageBps: bigint; maxBatcherFee: bigint; outputAda: bigint },
): ZapOutPlan {
  if (lp <= 0n) throw new Error("the LP amount to zap out must be positive");
  const d = pool.datum;
  if (lp >= d.totalLiquidity) throw new Error(`${lp} LP is the whole pool (${d.totalLiquidity}): nothing would be left to swap against`);
  const [withdrawnA, withdrawnB] = withdrawAmount(d.reserveA, d.reserveB, lp, d.totalLiquidity);
  const [, , expectedOut] = zapOutAmount({
    lp,
    reserveA: d.reserveA,
    reserveB: d.reserveB,
    totalLiquidity: d.totalLiquidity,
    aToB,
    tradingFeeANumerator: d.baseFeeANumerator,
    tradingFeeBNumerator: d.baseFeeBNumerator,
    feeSharingNumerator: d.feeSharingNumerator,
  });
  if (expectedOut <= 0n) throw new Error(`zapping out ${lp} LP returns nothing: the amount is too small for this pool`);
  const orderValue = addTo({ lovelace: opts.maxBatcherFee + opts.outputAda }, unitOf(pool.lpAsset), lp);
  return {
    aToB,
    lp,
    withdrawnA,
    withdrawnB,
    expectedOut,
    minimumReceive: withSlippage(expectedOut, opts.slippageBps),
    tradingFeeNumerator: aToB ? d.baseFeeANumerator : d.baseFeeBNumerator,
    orderValue,
  };
}

// ---------------------------------------------------------------------------
// Applying an order (the batcher): order_validation.validate_swap_exact_in /
// validate_deposit / validate_withdraw / validate_zap_out
// ---------------------------------------------------------------------------

export type AppliedOrder =
  | { outcome: "filled"; receiver: "success"; outputValue: Value; state: PoolState }
  | { outcome: "killed"; receiver: "refund"; outputValue: Value; state: PoolState };

/**
 * Apply one swap, deposit, withdraw or zap-out order to the pool state, returning the exact
 * value its output must carry and the pool's next state. Throws if the order
 * can't be included in a batch (wrong pool, bad amounts, or slippage not met
 * on a non-killable order, which stays pending until cancelled).
 */
export function applyOrder(
  pool: { assetA: Asset; assetB: Asset; lpAsset: Asset; feeA: bigint; feeB: bigint; feeSharing: bigint | undefined },
  state: PoolState,
  order: { datum: OrderDatum; value: Value },
  usedBatcherFee: bigint,
): AppliedOrder {
  const { datum, value } = order;
  if (datum.maxBatcherFee <= 0n || usedBatcherFee <= 0n || usedBatcherFee > datum.maxBatcherFee) {
    throw new Error(`batcher fee ${usedBatcherFee} must be in 1..${datum.maxBatcherFee}`);
  }
  if (unitOf(datum.lpAsset) !== unitOf(pool.lpAsset)) throw new Error("order is for a different pool");
  const afterFee = addTo(value, "lovelace", -usedBatcherFee);
  const killed = (killable: boolean, why: string): AppliedOrder => {
    if (!killable) throw new Error(`${why}; the order is not killable, so it stays pending`);
    return { outcome: "killed", receiver: "refund", outputValue: afterFee, state };
  };

  const step = datum.step;
  if (step.type === "SwapExactIn") {
    if (step.minimumReceive <= 0n) throw new Error("minimum_receive must be positive");
    const [assetIn, assetOut, reserveIn, reserveOut, fee] = step.aToB
      ? [pool.assetA, pool.assetB, state.datumReserveA, state.datumReserveB, pool.feeA]
      : [pool.assetB, pool.assetA, state.datumReserveB, state.datumReserveA, pool.feeB];
    let amountIn: bigint;
    if (step.amount.type === "Specific") amountIn = step.amount.amountIn;
    else {
      if (step.amount.deducted < 0n) throw new Error("negative deducted amount");
      amountIn = quantity(value, assetIn) - step.amount.deducted;
    }
    if (amountIn <= 0n) throw new Error("swap amount must be positive");
    const out = amountOut(reserveIn, reserveOut, amountIn, fee);
    const earned = earnedFeeIn(amountIn, fee, pool.feeSharing);
    if (out < step.minimumReceive) return killed(step.killable, `swap would pay ${out}, below minimum ${step.minimumReceive}`);
    let outputValue = addTo(afterFee, unitOf(assetIn), -amountIn);
    outputValue = addTo(outputValue, unitOf(assetOut), out);
    if (Object.values(outputValue).some((q) => q < 0n)) {
      throw new Error(`the order holds less than the ${amountIn} it swaps plus the batcher fee`);
    }
    return {
      outcome: "filled",
      receiver: "success",
      outputValue,
      state: step.aToB
        ? {
            ...state,
            datumReserveA: state.datumReserveA + amountIn - earned,
            datumReserveB: state.datumReserveB - out,
            valueReserveA: state.valueReserveA + amountIn,
            valueReserveB: state.valueReserveB - out,
          }
        : {
            ...state,
            datumReserveA: state.datumReserveA - out,
            datumReserveB: state.datumReserveB + amountIn - earned,
            valueReserveA: state.valueReserveA - out,
            valueReserveB: state.valueReserveB + amountIn,
          },
    };
  }

  if (step.type === "Deposit") {
    if (step.minimumLp <= 0n) throw new Error("minimum_lp must be positive");
    let a: bigint, b: bigint;
    if (step.amount.type === "Specific") {
      [a, b] = [step.amount.amountA, step.amount.amountB];
    } else {
      if (step.amount.deductedA < 0n || step.amount.deductedB < 0n) throw new Error("negative deducted amount");
      a = quantity(value, pool.assetA) - step.amount.deductedA;
      b = quantity(value, pool.assetB) - step.amount.deductedB;
    }
    if (a < 0n || b < 0n || a + b <= 0n) throw new Error("deposit amounts must be non-negative and not both zero");
    const [feeA, feeB, lp] = depositAmount({
      amountA: a,
      amountB: b,
      reserveA: state.datumReserveA,
      reserveB: state.datumReserveB,
      totalLiquidity: state.totalLiquidity,
      tradingFeeANumerator: pool.feeA,
      tradingFeeBNumerator: pool.feeB,
      feeSharingNumerator: pool.feeSharing,
    });
    if (lp < step.minimumLp) return killed(step.killable, `deposit would mint ${lp} LP, below minimum ${step.minimumLp}`);
    let out = addTo(afterFee, unitOf(pool.assetA), -a);
    out = addTo(out, unitOf(pool.assetB), -b);
    out = addTo(out, unitOf(pool.lpAsset), lp);
    return {
      outcome: "filled",
      receiver: "success",
      outputValue: out,
      state: {
        datumReserveA: state.datumReserveA + a - feeA,
        datumReserveB: state.datumReserveB + b - feeB,
        valueReserveA: state.valueReserveA + a,
        valueReserveB: state.valueReserveB + b,
        totalLiquidity: state.totalLiquidity + lp,
      },
    };
  }

  if (step.type === "Withdraw") {
    if (step.minimumA <= 0n || step.minimumB <= 0n) throw new Error("minimum_asset_a and minimum_asset_b must be positive");
    let lp: bigint;
    if (step.amount.type === "Specific") lp = step.amount.lp;
    else {
      if (step.amount.deductedLp < 0n) throw new Error("negative deducted amount");
      lp = quantity(value, pool.lpAsset) - step.amount.deductedLp;
    }
    if (lp <= 0n) throw new Error("withdrawal LP amount must be positive");
    const [outA, outB] = withdrawAmount(state.datumReserveA, state.datumReserveB, lp, state.totalLiquidity);
    if (outA < step.minimumA || outB < step.minimumB) {
      return killed(step.killable, `withdraw would return ${outA} A / ${outB} B, below minimum ${step.minimumA} / ${step.minimumB}`);
    }
    let out = addTo(afterFee, unitOf(pool.lpAsset), -lp);
    out = addTo(out, unitOf(pool.assetA), outA);
    out = addTo(out, unitOf(pool.assetB), outB);
    return {
      outcome: "filled",
      receiver: "success",
      outputValue: out,
      state: {
        datumReserveA: state.datumReserveA - outA,
        datumReserveB: state.datumReserveB - outB,
        valueReserveA: state.valueReserveA - outA,
        valueReserveB: state.valueReserveB - outB,
        totalLiquidity: state.totalLiquidity - lp,
      },
    };
  }

  if (step.type === "ZapOut") {
    if (step.minimumReceive <= 0n) throw new Error("minimum_receive must be positive");
    let lp: bigint;
    if (step.amount.type === "Specific") lp = step.amount.lp;
    else {
      if (step.amount.deductedLp < 0n) throw new Error("negative deducted amount");
      lp = quantity(value, pool.lpAsset) - step.amount.deductedLp;
    }
    if (lp <= 0n) throw new Error("withdrawal LP amount must be positive");
    const [earnedA, earnedB, received] = zapOutAmount({
      lp,
      reserveA: state.datumReserveA,
      reserveB: state.datumReserveB,
      totalLiquidity: state.totalLiquidity,
      aToB: step.aToB,
      tradingFeeANumerator: pool.feeA,
      tradingFeeBNumerator: pool.feeB,
      feeSharingNumerator: pool.feeSharing,
    });
    if (received < step.minimumReceive) {
      return killed(step.killable, `zap-out would pay ${received}, below minimum ${step.minimumReceive}`);
    }
    const assetOut = step.aToB ? pool.assetB : pool.assetA;
    let out = addTo(afterFee, unitOf(pool.lpAsset), -lp);
    out = addTo(out, unitOf(assetOut), received);
    if (Object.values(out).some((q) => q < 0n)) throw new Error(`the order holds less than the ${lp} LP it zaps out plus the batcher fee`);
    // The unwanted share never leaves the pool's value: only the received asset does.
    return {
      outcome: "filled",
      receiver: "success",
      outputValue: out,
      state: step.aToB
        ? {
            datumReserveA: state.datumReserveA - earnedA,
            datumReserveB: state.datumReserveB - earnedB - received,
            valueReserveA: state.valueReserveA,
            valueReserveB: state.valueReserveB - received,
            totalLiquidity: state.totalLiquidity - lp,
          }
        : {
            datumReserveA: state.datumReserveA - received - earnedA,
            datumReserveB: state.datumReserveB - earnedB,
            valueReserveA: state.valueReserveA - received,
            valueReserveB: state.valueReserveB,
            totalLiquidity: state.totalLiquidity - lp,
          },
    };
  }

  throw new Error(`order step ${step.index} (not a swap-exact-in, deposit, withdraw or zap-out) is not handled by this batcher`);
}

// ---------------------------------------------------------------------------
// Input ordering (pool_validator.validate_pool_batching)
// ---------------------------------------------------------------------------

export type OutRefKey = { txHash: string; outputIndex: number };

const compareOutRef = (x: OutRefKey, y: OutRefKey) =>
  x.txHash !== y.txHash ? (x.txHash < y.txHash ? -1 : 1) : x.outputIndex - y.outputIndex;

/**
 * input_indexes for the PoolBatchingRedeemer. The ledger sorts inputs by
 * (tx hash, index); the validator rebuilds the processing order as
 * `order_inputs[input_indexes[k]]`. So entry k is the ledger position of the
 * k-th order to process. Same as Minswap's calculateOrderIndexes.
 */
export function orderInputIndexes(processingOrder: readonly OutRefKey[]): number[] {
  const sorted = [...processingOrder].sort(compareOutRef);
  if (sorted.length > 64) throw new Error("at most 64 orders fit the validator's uniqueness check");
  return processingOrder.map((r) => sorted.findIndex((s) => compareOutRef(s, r) === 0));
}

// ---------------------------------------------------------------------------
// A whole batch against one pool (what pool_validator.validate_pool_batching checks)
// ---------------------------------------------------------------------------

/**
 * Whether a batch whose time approximation is `currentTime` may still apply
 * the order (apply_orders: current_time_approximation <= expired_time).
 */
export const isLive = (datum: OrderDatum, currentTime: bigint) => !datum.expiry || currentTime <= datum.expiry.time;

/**
 * The time a batch validator sees: the midpoint of the validity range, which
 * must be finite and at most 10 minutes wide (must_get_current_time_approximation).
 * The ledger rounds both bounds down to a slot start, so the on-chain midpoint
 * is never later than this one: an order live here is live on chain.
 */
export function batchTimeApproximation(from: bigint, to: bigint): bigint {
  if (to <= from || to - from > 600_000n) throw new Error("a batch's validity range must be finite and at most 10 minutes");
  return floorDiv(to - from, 2n) + from;
}

/**
 * Apply orders in processing order, each taking its full max batcher fee
 * (what Minswap's mainnet batcher does: spec/minswap-lp-fees.md, calibration).
 * Returns each order's output and the pool output's exact value and datum.
 * The validator requires the pool's LP balance to move opposite to
 * total_liquidity, and every other datum field to stay the same.
 *
 * `currentTime` is the batch's time approximation; an order whose expiry is
 * before it fails the whole batch on chain, so it is refused here. Orders
 * with an expiry need it.
 *
 * `volFee` is the batch redeemer's vol fee (None if undefined). It is added to
 * both sides' base fee only if the pool allows a dynamic fee, and the
 * protocol's cut is taken on the combined fee, as on chain.
 */
export function applyOrders(
  view: PoolView,
  orders: readonly { datum: OrderDatum; value: Value }[],
  currentTime?: bigint,
  volFee?: bigint,
) {
  if (orders.length === 0) throw new Error("no orders to batch");
  for (const o of orders) {
    if (!o.datum.expiry) continue;
    if (currentTime === undefined) throw new Error("an order with an expiry can only be batched at a known time");
    if (!isLive(o.datum, currentTime)) {
      throw new Error(
        `an order expired at ${o.datum.expiry.time}, before the batch time ${currentTime}: it can only be cancelled now`,
      );
    }
  }
  const params = {
    assetA: view.datum.assetA,
    assetB: view.datum.assetB,
    lpAsset: view.lpAsset,
    feeA: effectiveTradingFee(view.datum.baseFeeANumerator, volFee, view.datum.allowDynamicFee),
    feeB: effectiveTradingFee(view.datum.baseFeeBNumerator, volFee, view.datum.allowDynamicFee),
    feeSharing: view.datum.feeSharingNumerator,
  };
  let state = view.state;
  const results = orders.map((o) => {
    const applied = applyOrder(params, state, o, o.datum.maxBatcherFee);
    state = applied.state;
    return { applied, fee: o.datum.maxBatcherFee };
  });
  const lpInPool = view.lpInPool - (state.totalLiquidity - view.state.totalLiquidity);
  return {
    results,
    poolOut: {
      value: poolValue({ ...params, poolNft: view.poolNft }, state, lpInPool),
      datum: {
        ...view.datum,
        totalLiquidity: state.totalLiquidity,
        reserveA: state.datumReserveA,
        reserveB: state.datumReserveB,
      } satisfies PoolDatum,
    },
  };
}
