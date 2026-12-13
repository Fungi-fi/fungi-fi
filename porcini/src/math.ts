// Minswap DEX V2 arithmetic, ported (not imported: AGENTS.md rule 5) from
// off-chain/minswap/liquidity.ts, fees.ts and pool.ts at commit 009c211, which
// port vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak line for line. Keep them in
// step: math.test.ts repeats the off-chain test vectors.
//
// Pure, bigint only. feeSharingNumerator is `bigint | null` (Porcini's
// PoolDatum), where off-chain uses `undefined`.
import { FEE_DENOMINATOR } from "./pools.js";

export { FEE_DENOMINATOR };

/** utils.ak min_pool_ada: lovelace a pool output keeps on top of its reserves. */
export const MIN_POOL_ADA = 4_500_000n;
/** utils.ak default_burn_liquidity: LP locked in every pool forever. */
export const DEFAULT_BURN_LIQUIDITY = 10n;
/** Minswap's sample batcher defaults: max batcher fee and the ADA that carries an order's output. */
export const DEFAULT_MAX_BATCHER_FEE = 2_000_000n;
export const DEFAULT_OUTPUT_ADA = 2_000_000n;

/** Aiken's `/` is floor division; BigInt `/` truncates toward zero. */
export const floorDiv = (a: bigint, b: bigint) => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

export const ceilDiv = (a: bigint, b: bigint) => -floorDiv(-a, b);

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

/** calculate_amount_out: what a swap of `amountIn` pays out, after the trading fee. */
export function amountOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint, tradingFeeNumerator: bigint): bigint {
  const inWithFee = (FEE_DENOMINATOR - tradingFeeNumerator) * amountIn;
  return floorDiv(inWithFee * reserveOut, FEE_DENOMINATOR * reserveIn + inWithFee);
}

/** calculate_earned_fee_in: the protocol's cut of a swap input. */
export function earnedFeeIn(amountIn: bigint, tradingFeeNumerator: bigint, feeSharingNumerator: bigint | null): bigint {
  if (feeSharingNumerator === null) return 0n;
  return floorDiv(amountIn * tradingFeeNumerator * feeSharingNumerator, FEE_DENOMINATOR * FEE_DENOMINATOR);
}

/** calculate_earned_fee_in_fraction: the protocol's cut of a fractional swap input. */
export function earnedFeeInFraction(
  amountInNumerator: bigint,
  amountInDenominator: bigint,
  tradingFeeNumerator: bigint,
  feeSharingNumerator: bigint | null,
): bigint {
  if (feeSharingNumerator === null) return 0n;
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
  amountOutSide: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  tradingFeeNumerator: bigint,
): [bigint, bigint] {
  const D = FEE_DENOMINATOR;
  const x = (amountOutSide + reserveOut) * reserveIn;
  const y = 4n * (amountOutSide + reserveOut) * (amountOutSide * reserveIn * reserveIn - amountIn * reserveIn * reserveOut);
  const z = 2n * (amountOutSide + reserveOut);
  const b = (2n * D - tradingFeeNumerator) * x;
  const a = b * b - y * D * (D - tradingFeeNumerator);
  return [calculateSqrt(a) - b, z * (D - tradingFeeNumerator)];
}

export type DepositInput = {
  amountA: bigint;
  amountB: bigint;
  reserveA: bigint;
  reserveB: bigint;
  totalLiquidity: bigint;
  tradingFeeANumerator: bigint;
  tradingFeeBNumerator: bigint;
  feeSharingNumerator: bigint | null;
};

/** calculate_deposit_amount: (earned_fee_a, earned_fee_b, lp_amount). */
export function depositAmount(p: DepositInput): [bigint, bigint, bigint] {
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

/**
 * Not in math.ak: the amount a deposit swaps internally, floor(n / d), and on
 * which side ("a" = some A is swapped to B). For reporting the swap's fee.
 */
export function depositSwapQuantity(p: DepositInput): { side: "a" | "b" | null; amount: bigint } {
  const ratioA = floorDiv(p.amountA * p.totalLiquidity, p.reserveA);
  const ratioB = floorDiv(p.amountB * p.totalLiquidity, p.reserveB);
  if (ratioA > ratioB) {
    const [n, d] = depositSwapAmount(p.amountA, p.amountB, p.reserveA, p.reserveB, p.tradingFeeANumerator);
    return { side: "a", amount: floorDiv(n, d) };
  }
  if (ratioA < ratioB) {
    const [n, d] = depositSwapAmount(p.amountB, p.amountA, p.reserveB, p.reserveA, p.tradingFeeBNumerator);
    return { side: "b", amount: floorDiv(n, d) };
  }
  return { side: null, amount: 0n };
}

/** calculate_withdraw: (amount_a, amount_b) for `lp` LP tokens. */
export const withdrawAmount = (reserveA: bigint, reserveB: bigint, lp: bigint, totalLiquidity: bigint): [bigint, bigint] => [
  floorDiv(lp * reserveA, totalLiquidity),
  floorDiv(lp * reserveB, totalLiquidity),
];

/**
 * calculate_zap_out: withdraw `lp`, then swap the share of the unwanted asset
 * into the wanted one against the reserves left after the withdrawal.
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
  feeSharingNumerator: bigint | null;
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

/** Lower `x` by `slippageBps` basis points, never below 1 (the validator wants > 0). */
export const withSlippage = (x: bigint, slippageBps: bigint) => {
  const v = floorDiv(x * (10_000n - slippageBps), 10_000n);
  return v > 0n ? v : 1n;
};

// ---------------------------------------------------------------------------
// Yield (fees.ts)
// ---------------------------------------------------------------------------

/** Fixed-point scale of the growth index. */
export const GROWTH_SCALE = 10n ** 18n;

/**
 * sqrt(reserve_a · reserve_b) / total_liquidity, scaled by GROWTH_SCALE: the
 * geometric value of one LP token. Only fees (and donations) raise it; price
 * moves, deposits and withdrawals leave it level.
 */
export function growthIndex(p: { reserveA: bigint; reserveB: bigint; totalLiquidity: bigint }): bigint {
  if (p.totalLiquidity <= 0n) throw new Error("pool has no liquidity");
  return calculateSqrt(p.reserveA * p.reserveB * GROWTH_SCALE * GROWTH_SCALE) / p.totalLiquidity;
}

export const YEAR_MS = 365n * 24n * 3600n * 1000n;

/** num / den as a float. */
export const ratio = (num: bigint, den: bigint) => Number(num) / Number(den);

/** Compound `growth` over `elapsedMs` to a yearly rate. A projection, not a promise. */
export function annualise(growth: number, elapsedMs: bigint): number {
  if (elapsedMs <= 0n) throw new Error("the readings must be at different times");
  return Math.pow(1 + growth, ratio(YEAR_MS, elapsedMs)) - 1;
}

export type SwapFeeSplit = { tradingFee: bigint; protocol: bigint; lp: bigint };

/** Where a swap's fee goes: the whole trading fee, the protocol's cut, and the LPs' part. */
export function swapFeeSplit(amountIn: bigint, tradingFee: bigint, feeSharing: bigint | null): SwapFeeSplit {
  const trading = floorDiv(amountIn * tradingFee, FEE_DENOMINATOR);
  const protocol = earnedFeeIn(amountIn, tradingFee, feeSharing);
  return { tradingFee: trading, protocol, lp: trading - protocol };
}
