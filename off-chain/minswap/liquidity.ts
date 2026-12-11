// Swap / deposit / withdraw arithmetic for Minswap DEX V2, ported from the
// on-chain code so off-chain values are exactly the ones the validators recompute.
//
//   vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak              calculate_amount_out,
//                                                             calculate_earned_fee_in,
//                                                             calculate_deposit_swap_amount,
//                                                             calculate_deposit_amount,
//                                                             calculate_withdraw,
//                                                             calculate_earned_fee_in_fraction
//   vendor/minswap-dex-v2/lib/amm_dex_v2/order_validation.ak  validate_swap_exact_in,
//                                                             validate_deposit, validate_withdraw,
//                                                             get_returnable_value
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
import { calculateSqrt, FEE_DENOMINATOR, isAda, MIN_POOL_ADA, unitOf } from "./pool.js";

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
 * redeemer carries no volatility fee (vol_fees = [None], as fungi-fi's batcher
 * sends). A pool with allow_dynamic_fee lets the batcher add up to
 * max_vol_fee_numerator (2%), so slippage should cover that on such pools.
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

// ---------------------------------------------------------------------------
// Applying an order (the batcher): order_validation.validate_swap_exact_in /
// validate_deposit / validate_withdraw
// ---------------------------------------------------------------------------

export type AppliedOrder =
  | { outcome: "filled"; receiver: "success"; outputValue: Value; state: PoolState }
  | { outcome: "killed"; receiver: "refund"; outputValue: Value; state: PoolState };

/**
 * Apply one swap, deposit or withdraw order to the pool state, returning the exact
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

  throw new Error(`order step ${step.index} (not a swap-exact-in, deposit or withdraw) is not handled by this batcher`);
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
 * Apply orders in processing order, each taking its full max batcher fee.
 * Returns each order's output and the pool output's exact value and datum.
 * The validator requires the pool's LP balance to move opposite to
 * total_liquidity, and every other datum field to stay the same.
 */
export function applyOrders(view: PoolView, orders: readonly { datum: OrderDatum; value: Value }[]) {
  if (orders.length === 0) throw new Error("no orders to batch");
  const params = {
    assetA: view.datum.assetA,
    assetB: view.datum.assetB,
    lpAsset: view.lpAsset,
    feeA: view.datum.baseFeeANumerator,
    feeB: view.datum.baseFeeBNumerator,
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
