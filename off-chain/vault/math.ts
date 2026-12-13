// The vault's maths, as its scripts compute or check it: on-chain/lib/bonsai/v1/nav.ak
// and v2/fees.ak. The scripts only check roots and divisions; here they are found.
import { floorDiv } from "../minswap/liquidity.js";
import type { Rational } from "./data.js";

/** What the vault reads of a pool: its datum's reserves and total liquidity. */
export type Reserves = { reserveA: bigint; reserveB: bigint; totalLiquidity: bigint };

/** floor(sqrt(n)) */
export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("square root of a negative number");
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1); // at least the root
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** The smallest x >= 0 with x² · unit >= square. */
function rootAbove(square: bigint, unit: bigint): bigint {
  const x = isqrt(square / unit);
  return x * x * unit >= square ? x : x + 1n;
}

const ceilDiv = (a: bigint, b: bigint) => -floorDiv(-a, b);

/** Fair value of `lp` LP tokens at the oracle's price, rounded down: 2·sqrt(ra·rb·p)·lp/L. */
export const fairValue = (lp: bigint, pool: Reserves, price: Rational) =>
  isqrt(
    (4n * pool.reserveA * pool.reserveB * price.num * lp * lp) / (price.den * pool.totalLiquidity * pool.totalLiquidity),
  );

/** The least `min_lp` that `rebalance` accepts for a deposit of `lovelace` (nav.is_min_lp). */
export const minLpFloor = (lovelace: bigint, pool: Reserves, price: Rational, slippage: Rational) => {
  const kept = lovelace * pool.totalLiquidity * (slippage.den - slippage.num);
  return rootAbove(
    kept * kept * price.den,
    slippage.den * slippage.den * 4n * pool.reserveA * pool.reserveB * price.num,
  );
};

/** The least `minimum_receive` that `rebalance` accepts to zap `lp` out (nav.is_min_zapped_out). */
export const minZapOutFloor = (lp: bigint, pool: Reserves, price: Rational, slippage: Rational) => {
  const kept = lp * (slippage.den - slippage.num);
  const unit = slippage.den * pool.totalLiquidity;
  return rootAbove(4n * pool.reserveA * pool.reserveB * price.num * kept * kept, unit * unit * price.den);
};

/** The least minimum of one reserve when removing `lp` (nav.is_min_removed). */
export const minRemovedFloor = (lp: bigint, reserve: bigint, totalLiquidity: bigint, slippage: Rational) =>
  ceilDiv(lp * reserve * (slippage.den - slippage.num), totalLiquidity * slippage.den);

/** The least minimum for swapping `amount` of the token to Ada (nav.is_min_swapped). */
export const minSwappedFloor = (amount: bigint, price: Rational, slippage: Rational) =>
  ceilDiv(amount * price.num * (slippage.den - slippage.num), price.den * slippage.den);

/** Whether the pool's spot price is close enough to the oracle's (nav.is_near_oracle). */
export function isNearOracle(pool: Reserves, price: Rational, maxDeviation: Rational): boolean {
  const spot = pool.reserveA * price.den;
  const oracle = pool.reserveB * price.num;
  const deviation = spot > oracle ? spot - oracle : oracle - spot;
  return deviation * maxDeviation.den <= maxDeviation.num * oracle;
}

/** part <= fraction · total */
export const isWithin = (part: bigint, fraction: Rational, total: bigint) => part * fraction.den <= fraction.num * total;

/** The fee on earnings that weren't realised yet, rounded up (fees.unrealised). */
export const unrealisedFee = (invested: bigint, cost: bigint, perfFee: Rational) =>
  invested > cost ? ceilDiv((invested - cost) * perfFee.num, perfFee.den) : 0n;

/**
 * What trading does to the fee, the value invested and its cost (fees.realise).
 * `received` is the Ada that came back minus what had been sent.
 */
export function realise(invested: bigint, cost: bigint, received: bigint, perfFee: Rational) {
  if (received <= 0n) return { fee: 0n, invested: invested - received, cost: cost - received };
  const sold = received < invested ? received : invested;
  const earnings = invested > cost && invested > 0n ? floorDiv(sold * (invested - cost), invested) : 0n;
  return {
    fee: floorDiv(earnings * perfFee.num, perfFee.den),
    invested: invested - sold,
    cost: cost - received + earnings,
  };
}

/** Shares for a deposit, and lovelace for a withdrawal, both rounded down. */
export const toShares = (lovelace: bigint, nav: bigint, totalShares: bigint) => floorDiv(lovelace * totalShares, nav);
export const toLovelace = (shares: bigint, nav: bigint, totalShares: bigint) => floorDiv(shares * nav, totalShares);

/** What is left of `amount` once `shares` of `totalShares` have taken their part (exit.remaining). */
export const remaining = (amount: bigint, shares: bigint, totalShares: bigint) =>
  amount - floorDiv(amount * shares, totalShares);
