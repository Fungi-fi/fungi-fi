// The off-chain test vectors (off-chain/minswap/liquidity.test.ts, fees.test.ts,
// zap-out.test.ts at 009c211), repeated here so the two copies of the Minswap
// math can't drift apart unnoticed. Most come from Minswap's own math.ak tests.
import { describe, expect, it } from "vitest";

import {
  amountOut,
  annualise,
  calculateSqrt,
  ceilDiv,
  depositAmount,
  depositSwapAmount,
  depositSwapQuantity,
  earnedFeeIn,
  earnedFeeInFraction,
  floorDiv,
  growthIndex,
  swapFeeSplit,
  withdrawAmount,
  withSlippage,
  zapOutAmount,
} from "./math.js";

// The off-chain tests' fresh ADA/TOKEN pool: 1000 ADA and 5 000 000 TOKEN, fee 0.3%,
// L = ceil(sqrt(1e9 · 5e6)) = 70 710 679.
const FRESH = { reserveA: 1_000_000_000n, reserveB: 5_000_000n, totalLiquidity: 70_710_679n };

describe("math.ak, ported", () => {
  it("floorDiv rounds toward negative infinity like Aiken's /; ceilDiv up", () => {
    expect(floorDiv(7n, 2n)).toBe(3n);
    expect(floorDiv(-7n, 2n)).toBe(-4n);
    expect(floorDiv(7n, -2n)).toBe(-4n);
    expect(floorDiv(-8n, 2n)).toBe(-4n);
    expect(ceilDiv(7n, 2n)).toBe(4n);
    expect(ceilDiv(8n, 2n)).toBe(4n);
  });

  it("calculate_sqrt floors", () => {
    expect(calculateSqrt(0n)).toBe(0n);
    expect(calculateSqrt(2n)).toBe(1n);
    expect(calculateSqrt(99n)).toBe(9n);
    expect(calculateSqrt(100n)).toBe(10n);
    expect(calculateSqrt(1_000_000_000n * 5_000_000n)).toBe(70_710_678n);
  });

  it("calculate_earned_fee_in(_fraction)", () => {
    expect(earnedFeeInFraction(100_000_000n, 1n, 30n, 1666n)).toBe(49_980n);
    expect(earnedFeeInFraction(100_000_000n, 1n, 30n, null)).toBe(0n);
    expect(earnedFeeIn(10_000_000n, 30n, 1666n)).toBe(4_998n);
  });

  it("calculate_deposit_swap_amount", () => {
    expect(depositSwapAmount(5000n, 2000n, 1_000_000n, 1_000_000n, 30n)).toEqual([29_932_544_594_688n, 19_979_880_000n]);
  });

  it("calculate_deposit_amount", () => {
    const base = { reserveA: 1_000_000n, reserveB: 1_000_000n, totalLiquidity: 1_000_000n, tradingFeeANumerator: 30n, tradingFeeBNumerator: 100n, feeSharingNumerator: 5000n };
    expect(depositAmount({ ...base, amountA: 5000n, amountB: 2000n })).toEqual([2n, 0n, 3496n]);
    expect(depositAmount({ ...base, amountA: 2000n, amountB: 5000n })).toEqual([0n, 7n, 3491n]);
    expect(depositAmount({ ...base, amountA: 5000n, amountB: 5000n })).toEqual([0n, 0n, 5000n]);
    // the swapped quantity behind the first vector: floor(29 932 544 594 688 / 19 979 880 000)
    expect(depositSwapQuantity({ ...base, amountA: 5000n, amountB: 2000n })).toEqual({ side: "a", amount: 1498n });
    expect(depositSwapQuantity({ ...base, amountA: 5000n, amountB: 5000n })).toEqual({ side: null, amount: 0n });
  });

  it("calculate_withdraw", () => {
    expect(withdrawAmount(1_000_000n, 213_231_211n, 123_456n, 12_345_678n)).toEqual([9999n, 2_132_298n]);
    expect(withdrawAmount(FRESH.reserveA, FRESH.reserveB, 1_000_000n, FRESH.totalLiquidity)).toEqual([14_142_135n, 70_710n]);
  });

  it("calculate_zap_out", () => {
    const p = { lp: 123_456n, reserveA: 1_000_000n, reserveB: 213_231_211n, totalLiquidity: 12_345_678n, tradingFeeANumerator: 30n, tradingFeeBNumerator: 100n, feeSharingNumerator: 5000n };
    expect(zapOutAmount({ ...p, aToB: true })).toEqual([14n, 0n, 4_236_806n]);
    expect(zapOutAmount({ ...p, aToB: false })).toEqual([0n, 10_661n, 19_800n]);
  });

  it("zap-out on the fresh pool (off-chain zap-out.test.ts)", () => {
    const p = { ...FRESH, lp: 1_000_000n, tradingFeeANumerator: 30n, tradingFeeBNumerator: 30n, feeSharingNumerator: null };
    expect(zapOutAmount({ ...p, aToB: false })[2]).toBe(28_042_900n);
    expect(zapOutAmount({ ...p, aToB: true })[2]).toBe(140_214n);
    expect(withSlippage(28_042_900n, 100n)).toBe(27_762_471n);
    expect(withSlippage(1n, 100n)).toBe(1n);
  });

  it("calculate_amount_out: 10 ADA into the fresh pool", () => {
    expect(amountOut(FRESH.reserveA, FRESH.reserveB, 10_000_000n, 30n)).toBe(49_357n);
  });
});

describe("yield (fees.ts)", () => {
  it("growth index = sqrt(reserve_a · reserve_b) / L", () => {
    expect(growthIndex(FRESH)).toBe(999_999_987_535_896_133n);
  });

  it("a swap's fee split", () => {
    expect(swapFeeSplit(10_000_000n, 30n, 1666n)).toEqual({ tradingFee: 30_000n, protocol: 4_998n, lp: 25_002n });
    expect(swapFeeSplit(10_000_000n, 30n, null)).toEqual({ tradingFee: 30_000n, protocol: 0n, lp: 30_000n });
  });

  it("annualises by compounding", () => {
    const day = 24n * 3600n * 1000n;
    expect(annualise(0.0001, day)).toBeCloseTo(Math.pow(1.0001, 365) - 1, 9);
    expect(() => annualise(0.1, 0n)).toThrow();
  });
});
