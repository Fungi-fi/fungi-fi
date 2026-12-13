import { describe, expect, it } from "vitest";

import { balancedAmountB, positionValue, quoteDeposit, quoteSwap, quoteWithdraw, quoteZapOut, type Pool } from "./quote.js";
import { FRESH, TOKEN } from "./test-fixtures.js";

const LP = FRESH.lpUnit;

describe("quoteSwap", () => {
  it("10 ADA into the fresh pool: amount out, slippage floor, price impact, order value", () => {
    const q = quoteSwap(FRESH, true, 10_000_000n);
    expect(q.expectedOut).toBe(49_357n);
    expect(q.minimumReceive).toBe(48_863n); // 1%, floored
    expect(q.priceImpactBps).toBe(129n); // 49 357 vs 50 000 at spot: 0.3% fee + 1% impact
    expect(q.orderValue).toEqual({ lovelace: 14_000_000n });
  });

  it("refuses zero and dust", () => {
    expect(() => quoteSwap(FRESH, true, 0n)).toThrow(/positive/);
    expect(() => quoteSwap(FRESH, true, 100n)).toThrow(/too small/);
  });
});

describe("quoteDeposit", () => {
  it("balanced at the pool ratio: LP pro rata, no implicit swap", () => {
    const q = quoteDeposit(FRESH, 100_000_000n, 500_000n);
    expect(q.expectedLp).toBe(7_071_067n);
    expect([q.swapFeeA, q.swapFeeB]).toEqual([0n, 0n]);
    expect(q.shareBps).toBe(909n); // 1/11 of the pool after
    expect(q.orderValue).toEqual({ lovelace: 104_000_000n, [TOKEN]: 500_000n });
    expect(q.minimumLp).toBeLessThan(q.expectedLp);
  });

  it("balancedAmountB gives the ratio's B", () => {
    expect(balancedAmountB(FRESH, 100_000_000n)).toBe(500_000n);
    const q = quoteDeposit(FRESH, 123_456_789n, balancedAmountB(FRESH, 123_456_789n));
    expect(q.swapFeeA + q.swapFeeB).toBeLessThanOrEqual(1n);
  });

  it("one-sided: fewer LP than balanced, and the implicit swap pays a fee", () => {
    const one = quoteDeposit(FRESH, 50_000_000n, 0n);
    expect(one.expectedLp).toBeGreaterThan(0n);
    expect(one.expectedLp).toBeLessThan(FRESH.totalLiquidity / 20n);
    expect(one.swapFeeA).toBeGreaterThan(70_000n); // ≈ 0.3% of the ≈ 24.7 ADA swapped
    expect(one.swapFeeA).toBeLessThan(80_000n);
    expect(one.swapFeeB).toBe(0n);
    // At the pre-deposit price (where arbitrage takes the pool back), the LP is
    // worth less than what went in, by about the implicit swap's fee and impact.
    const v = positionValue(FRESH, one.expectedLp);
    // 50 ADA is 5% of this small pool, so it loses ≈ 1.4% (49.32 ADA): this is why
    // the strategy caps a position at 1% of a pool and counts this as entry cost.
    expect(v.valueA).toBeLessThan(50_000_000n);
    expect(v.valueA).toBeGreaterThan(49_000_000n);
  });

  it("refuses nothing and negatives", () => {
    expect(() => quoteDeposit(FRESH, 0n, 0n)).toThrow();
    expect(() => quoteDeposit(FRESH, -1n, 5n)).toThrow();
  });
});

describe("quoteWithdraw and quoteZapOut", () => {
  it("withdraw is the pro-rata share", () => {
    const q = quoteWithdraw(FRESH, 1_000_000n);
    expect([q.expectedA, q.expectedB]).toEqual([14_142_135n, 70_710n]);
    expect(q.orderValue).toEqual({ lovelace: 4_000_000n, [LP]: 1_000_000n });
  });

  it("deposit then withdraw round-trips to rounding", () => {
    const d = quoteDeposit(FRESH, 100_000_000n, 500_000n);
    const after: Pool = { ...FRESH, reserveA: FRESH.reserveA + 100_000_000n, reserveB: FRESH.reserveB + 500_000n, totalLiquidity: FRESH.totalLiquidity + d.expectedLp };
    const w = quoteWithdraw(after, d.expectedLp);
    expect(100_000_000n - w.expectedA).toBeLessThan(100n);
    expect(500_000n - w.expectedB).toBeLessThan(2n);
    expect(w.expectedA).toBeLessThanOrEqual(100_000_000n);
  });

  it("zap-out matches the off-chain vectors", () => {
    const toA = quoteZapOut(FRESH, false, 1_000_000n);
    expect([toA.withdrawnA, toA.withdrawnB]).toEqual([14_142_135n, 70_710n]);
    expect(toA.expectedOut).toBe(28_042_900n);
    expect(toA.minimumReceive).toBe(27_762_471n);
    expect(quoteZapOut(FRESH, true, 1_000_000n).expectedOut).toBe(140_214n);
    expect(() => quoteZapOut(FRESH, true, FRESH.totalLiquidity)).toThrow(/whole pool/);
  });
});

describe("positionValue", () => {
  it("values both sides in A at spot", () => {
    const v = positionValue(FRESH, 1_000_000n);
    expect(v.valueA).toBe(14_142_135n + 14_142_000n);
    // a zap-out to A gets a little less than spot value: the swap's fee and impact
    expect(quoteZapOut(FRESH, false, 1_000_000n).expectedOut).toBeLessThan(v.valueA);
  });
});
