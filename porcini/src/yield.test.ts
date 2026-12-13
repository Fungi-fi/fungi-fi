import { describe, expect, it } from "vitest";

import { impermanentLoss, parseWindow, poolYield } from "./yield.js";
import { bigPool, row } from "./test-fixtures.js";

const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.UTC(2026, 11, 12) + h * HOUR).toISOString();
const scale = (x: bigint, f: number) => (x * BigInt(Math.round(f * 1e9))) / 1_000_000_000n;

describe("poolYield", () => {
  it("reserves growing with no LP change (fees) give a positive growth and APY, no IL", () => {
    const p = bigPool("01");
    const later = { ...p, reserveA: scale(p.reserveA, 1.00001), reserveB: scale(p.reserveB, 1.00001) };
    const r = poolYield([row(later, at(1), 2), row(p, at(0), 1)]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.yield.growth).toBeCloseTo(1e-5, 8);
    expect(r.yield.feeApy).toBeCloseTo(Math.pow(1.00001, 8760) - 1, 4);
    expect(r.yield.priceChange).toBeCloseTo(0, 9);
    expect(r.yield.impermanentLoss).toBeCloseTo(0, 9);
    expect(r.yield.netApy).toBeCloseTo(1e-5 * 8760, 4); // not compounded
    expect(r.yield.tvlA).toBe(2n * later.reserveA);
    expect(r.yield.elapsedMs).toBe(HOUR);
  });

  it("a pure price move (k kept) earns nothing and shows impermanent loss", () => {
    const p = bigPool("01");
    const later = { ...p, reserveA: scale(p.reserveA, 1.1), reserveB: scale(p.reserveB, 1 / 1.1) };
    const r = poolYield([row(p, at(0), 1), row(later, at(24), 2)]);
    if (!r.ok) throw new Error(r.reason);
    expect(Math.abs(r.yield.growth)).toBeLessThan(1e-8);
    expect(r.yield.priceChange).toBeCloseTo(0.21, 6);
    expect(r.yield.impermanentLoss).toBeCloseTo(impermanentLoss(1.21), 9);
    expect(r.yield.netApy).toBeLessThan(0);
  });

  it("is above 0 exactly when LPs did better than holding, however busy the pool was", () => {
    const p = bigPool("01");
    /** Fees of `growth`, and the price times 1 + `move`, after `h` hours. */
    const net = (h: number, growth: number, move: number) => {
      const later = { ...p, reserveA: scale(p.reserveA, (1 + growth) * Math.sqrt(1 + move)), reserveB: scale(p.reserveB, (1 + growth) / Math.sqrt(1 + move)) };
      const r = poolYield([row(p, at(0), 1), row(later, at(h), 2)]);
      if (!r.ok) throw new Error(r.reason);
      return r.yield;
    };
    // A crash with a lot of trading: 0.3% of fees, 1.6% of loss. The fees compound to 198% a year
    expect(net(24, 0.003, -0.3).feeApy).toBeGreaterThan(1.9);
    expect(net(24, 0.003, -0.3).netApy).toBeCloseTo(-4.63, 1);
    expect(net(1 / 6, 0.00006, -0.03).netApy).toBeLessThan(0);
    expect(net(1 / 6, 0.00013, -0.03).netApy).toBeGreaterThan(0);
  });

  it("uses only rows inside the window", () => {
    const p = bigPool("01");
    const old = { ...p, reserveA: scale(p.reserveA, 0.5) }; // would be a huge change if used
    const mid = p;
    const now = { ...p, reserveA: scale(p.reserveA, 1.00002), reserveB: scale(p.reserveB, 1.00002) };
    const r = poolYield([row(old, at(-48), 1), row(mid, at(-12), 2), row(now, at(0), 3)], 24 * HOUR);
    if (!r.ok) throw new Error(r.reason);
    expect(r.yield.from).toBe(at(-12));
    expect(r.yield.growth).toBeCloseTo(2e-5, 8);
  });

  it("needs two snapshots", () => {
    const r = poolYield([row(bigPool("01"), at(0))]);
    expect(r.ok).toBe(false);
    expect(poolYield([]).ok).toBe(false);
  });
});

describe("impermanentLoss and parseWindow", () => {
  it("IL: none at r = 1, ≈ −5.7% at 2×", () => {
    expect(impermanentLoss(1)).toBe(0);
    expect(impermanentLoss(2)).toBeCloseTo(-0.0572, 4);
  });

  it("parses windows", () => {
    expect(parseWindow("24h")).toBe(24 * HOUR);
    expect(parseWindow("7d")).toBe(7 * 24 * HOUR);
    expect(parseWindow(null)).toBe(24 * HOUR);
    expect(() => parseWindow("soon")).toThrow();
  });
});
