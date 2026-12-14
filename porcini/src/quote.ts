// Quotes: what a swap, deposit, withdraw or zap-out on one pool returns, exactly
// as Minswap's validators compute it (spec/porcini.md, "Quotes").
//
// Field names match the off-chain plans (SwapPlan, DepositPlan, WithdrawPlan,
// ZapOutPlan in off-chain/minswap/liquidity.ts), so the vault's transaction
// code can place a quote as an order without translating it.
import type { PoolRow } from "./db.js";
import {
  DEFAULT_MAX_BATCHER_FEE,
  DEFAULT_OUTPUT_ADA,
  FEE_DENOMINATOR,
  amountOut,
  ceilDiv,
  depositAmount,
  depositSwapQuantity,
  floorDiv,
  growthIndex,
  withdrawAmount,
  withSlippage,
  zapOutAmount,
} from "./math.js";

/** A pool state as the math needs it. Units: `lovelace` or policy id + asset name hex. */
export type Pool = {
  poolId: string;
  lpUnit: string;
  assetA: string;
  assetB: string;
  reserveA: bigint;
  reserveB: bigint;
  totalLiquidity: bigint;
  baseFeeANumerator: bigint;
  baseFeeBNumerator: bigint;
  feeSharingNumerator: bigint | null;
};

export const poolFromRow = (r: PoolRow): Pool => ({
  poolId: r.poolId,
  lpUnit: r.lpUnit,
  assetA: r.assetA,
  assetB: r.assetB,
  reserveA: BigInt(r.reserveA),
  reserveB: BigInt(r.reserveB),
  totalLiquidity: BigInt(r.totalLiquidity),
  baseFeeANumerator: BigInt(r.baseFeeANumerator),
  baseFeeBNumerator: BigInt(r.baseFeeBNumerator),
  feeSharingNumerator: r.feeSharingNumerator === null ? null : BigInt(r.feeSharingNumerator),
});

export type Value = Record<string, bigint>;

export type OrderOptions = { slippageBps: bigint; maxBatcherFee: bigint; outputAda: bigint };
export const DEFAULT_ORDER: OrderOptions = { slippageBps: 100n, maxBatcherFee: DEFAULT_MAX_BATCHER_FEE, outputAda: DEFAULT_OUTPUT_ADA };

const order = (o: Partial<OrderOptions> | undefined): OrderOptions => {
  const r = { ...DEFAULT_ORDER, ...o };
  if (r.slippageBps < 0n || r.slippageBps >= 10_000n) throw new Error(`slippage ${r.slippageBps} bps must be in 0..9999`);
  return r;
};

/** The value an order locks: the max batcher fee and output ADA, plus what it trades. */
function orderValue(o: OrderOptions, parts: [string, bigint][]): Value {
  const v: Value = { lovelace: o.maxBatcherFee + o.outputAda };
  for (const [unit, q] of parts) if (q !== 0n) v[unit] = (v[unit] ?? 0n) + q;
  return v;
}

const depositInput = (p: Pool, amountA: bigint, amountB: bigint) => ({
  amountA,
  amountB,
  reserveA: p.reserveA,
  reserveB: p.reserveB,
  totalLiquidity: p.totalLiquidity,
  tradingFeeANumerator: p.baseFeeANumerator,
  tradingFeeBNumerator: p.baseFeeBNumerator,
  feeSharingNumerator: p.feeSharingNumerator,
});

// ---------------------------------------------------------------------------

export type SwapQuote = {
  aToB: boolean;
  amountIn: bigint;
  expectedOut: bigint;
  minimumReceive: bigint;
  tradingFeeNumerator: bigint;
  /** How far the expected rate is below spot, in basis points (fee included). */
  priceImpactBps: bigint;
  orderValue: Value;
};

export function quoteSwap(pool: Pool, aToB: boolean, amountIn: bigint, opts?: Partial<OrderOptions>): SwapQuote {
  const o = order(opts);
  if (amountIn <= 0n) throw new Error("the swap amount must be positive");
  const [unitIn, rIn, rOut, fee] = aToB
    ? [pool.assetA, pool.reserveA, pool.reserveB, pool.baseFeeANumerator]
    : [pool.assetB, pool.reserveB, pool.reserveA, pool.baseFeeBNumerator];
  const expectedOut = amountOut(rIn, rOut, amountIn, fee);
  if (expectedOut <= 0n) throw new Error(`swapping ${amountIn} returns nothing: too small for this pool`);
  return {
    aToB,
    amountIn,
    expectedOut,
    minimumReceive: withSlippage(expectedOut, o.slippageBps),
    tradingFeeNumerator: fee,
    priceImpactBps: 10_000n - floorDiv(expectedOut * rIn * 10_000n, amountIn * rOut),
    orderValue: orderValue(o, [[unitIn, amountIn]]),
  };
}

export type DepositQuote = {
  amountA: bigint;
  amountB: bigint;
  expectedLp: bigint;
  minimumLp: bigint;
  orderValue: Value;
  /** The trading fee on the swap Minswap makes inside an unbalanced deposit (reporting only). */
  swapFeeA: bigint;
  swapFeeB: bigint;
  /** expectedLp's share of the pool after the deposit, in basis points (floored). */
  shareBps: bigint;
};

export function quoteDeposit(pool: Pool, amountA: bigint, amountB: bigint, opts?: Partial<OrderOptions>): DepositQuote {
  const o = order(opts);
  if (amountA < 0n || amountB < 0n || amountA + amountB <= 0n) throw new Error("deposit amounts must be non-negative and not both zero");
  const input = depositInput(pool, amountA, amountB);
  const [, , expectedLp] = depositAmount(input);
  if (expectedLp <= 0n) throw new Error(`a deposit of ${amountA} A and ${amountB} B is too small: it would earn no LP`);
  const swap = depositSwapQuantity(input);
  const fee = (q: bigint, f: bigint) => floorDiv(q * f, FEE_DENOMINATOR);
  return {
    amountA,
    amountB,
    expectedLp,
    minimumLp: withSlippage(expectedLp, o.slippageBps),
    orderValue: orderValue(o, [
      [pool.assetA, amountA],
      [pool.assetB, amountB],
    ]),
    swapFeeA: swap.side === "a" ? fee(swap.amount, pool.baseFeeANumerator) : 0n,
    swapFeeB: swap.side === "b" ? fee(swap.amount, pool.baseFeeBNumerator) : 0n,
    shareBps: floorDiv(expectedLp * 10_000n, pool.totalLiquidity + expectedLp),
  };
}

/**
 * The smallest amount of B whose LP ratio is at least amountA's: deposited
 * with amountA it swaps nothing, or only a rounding remainder.
 */
export function balancedAmountB(pool: Pool, amountA: bigint): bigint {
  const ratioA = floorDiv(amountA * pool.totalLiquidity, pool.reserveA);
  return ceilDiv(ratioA * pool.reserveB, pool.totalLiquidity);
}

export type WithdrawQuote = {
  lp: bigint;
  expectedA: bigint;
  expectedB: bigint;
  minimumA: bigint;
  minimumB: bigint;
  orderValue: Value;
};

export function quoteWithdraw(pool: Pool, lp: bigint, opts?: Partial<OrderOptions>): WithdrawQuote {
  const o = order(opts);
  if (lp <= 0n) throw new Error("the LP amount to withdraw must be positive");
  const [expectedA, expectedB] = withdrawAmount(pool.reserveA, pool.reserveB, lp, pool.totalLiquidity);
  if (expectedA <= 0n || expectedB <= 0n) throw new Error(`withdrawing ${lp} LP returns ${expectedA} A and ${expectedB} B: both must be positive`);
  return {
    lp,
    expectedA,
    expectedB,
    minimumA: withSlippage(expectedA, o.slippageBps),
    minimumB: withSlippage(expectedB, o.slippageBps),
    orderValue: orderValue(o, [[pool.lpUnit, lp]]),
  };
}

export type ZapOutQuote = {
  /** true: receive only B. */
  aToB: boolean;
  lp: bigint;
  withdrawnA: bigint;
  withdrawnB: bigint;
  expectedOut: bigint;
  minimumReceive: bigint;
  tradingFeeNumerator: bigint;
  orderValue: Value;
};

export function quoteZapOut(pool: Pool, aToB: boolean, lp: bigint, opts?: Partial<OrderOptions>): ZapOutQuote {
  const o = order(opts);
  if (lp <= 0n) throw new Error("the LP amount to zap out must be positive");
  if (lp >= pool.totalLiquidity) throw new Error(`${lp} LP is the whole pool: nothing would be left to swap against`);
  const [withdrawnA, withdrawnB] = withdrawAmount(pool.reserveA, pool.reserveB, lp, pool.totalLiquidity);
  const [, , expectedOut] = zapOutAmount({
    lp,
    reserveA: pool.reserveA,
    reserveB: pool.reserveB,
    totalLiquidity: pool.totalLiquidity,
    aToB,
    tradingFeeANumerator: pool.baseFeeANumerator,
    tradingFeeBNumerator: pool.baseFeeBNumerator,
    feeSharingNumerator: pool.feeSharingNumerator,
  });
  if (expectedOut <= 0n) throw new Error(`zapping out ${lp} LP returns nothing: too small for this pool`);
  return {
    aToB,
    lp,
    withdrawnA,
    withdrawnB,
    expectedOut,
    minimumReceive: withSlippage(expectedOut, o.slippageBps),
    tradingFeeNumerator: aToB ? pool.baseFeeANumerator : pool.baseFeeBNumerator,
    orderValue: orderValue(o, [[pool.lpUnit, lp]]),
  };
}

export type PositionValue = {
  lp: bigint;
  amountA: bigint;
  amountB: bigint;
  /** amountA + amountB at the spot price, in A (lovelace for an ADA pool). */
  valueA: bigint;
  /** lp / totalLiquidity, for display. */
  share: number;
};

export function positionValue(pool: Pool, lp: bigint): PositionValue {
  if (lp < 0n || lp > pool.totalLiquidity) throw new Error(`LP amount ${lp} must be in 0..${pool.totalLiquidity}`);
  const [amountA, amountB] = withdrawAmount(pool.reserveA, pool.reserveB, lp, pool.totalLiquidity);
  return {
    lp,
    amountA,
    amountB,
    valueA: amountA + floorDiv(amountB * pool.reserveA, pool.reserveB),
    share: Number(lp) / Number(pool.totalLiquidity),
  };
}

/** The part of `lp`'s value now that fees added since the growth index was `since` (`growthIndex`). Never negative. */
export function feesSince(pool: Pool, lp: bigint, since: bigint): bigint {
  const value = positionValue(pool, lp).valueA;
  const earned = value - floorDiv(value * since, growthIndex(pool));
  return earned > 0n ? earned : 0n;
}
