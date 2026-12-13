import { describe, expect, it } from "vitest";

import type { PoolRow } from "./db.js";
import type { Pool } from "./quote.js";
import { backtest, fmtAda, parseSince, positionReport, type PositionReport } from "./scorecard.js";
import { roundTrip } from "./strategy.js";
import { bigPool, row } from "./test-fixtures.js";

const HOUR = 3_600_000;
const ADA = 1_000_000n;
const T0 = Date.UTC(2026, 11, 12);
const at = (h: number) => new Date(T0 + h * HOUR).toISOString();
const scale = (x: bigint, f: number) => (x * BigInt(Math.round(f * 1e12))) / 1_000_000_000_000n;
/** Fees grew both reserves by factor g; the price of B moved by factor m. */
const evolve = (p: Pool, g: number, m = 1): Pool => ({ ...p, reserveA: scale(p.reserveA, g * Math.sqrt(m)), reserveB: scale(p.reserveB, g / Math.sqrt(m)) });

const partsSum = (r: PositionReport) => -r.entryCost + r.feesEarned + r.priceEffect - r.exitCost;

describe("positionReport", () => {
  const p = bigPool("01");
  const size = 30_000n * ADA;
  const lp = roundTrip(p, size).quote.expectedLp;

  it("fees only: positive fees, no price effect, parts sum exactly to the profit", () => {
    const r = positionReport({ pool: p, at: at(0) }, { pool: evolve(p, 1.01), at: at(24) }, lp, size);
    expect(partsSum(r)).toBe(r.profit);
    expect(r.feesEarned).toBeGreaterThan(290n * ADA); // ≈ 1% of ≈ 29 900 ADA
    expect(r.feesEarned).toBeLessThan(300n * ADA);
    expect(r.priceEffect >= -1n && r.priceEffect <= 1n).toBe(true);
    expect(r.profit).toBeGreaterThan(0n); // 1% in fees beats ≈ 0.6% of costs
    expect(r.verdict).toMatch(/^making money/);
    expect(r.feesPerDay).toBe(r.feesEarned); // exactly one day
  });

  it("price only, token up: no fees; in profit, and the verdict says it's the price, not fees", () => {
    const r = positionReport({ pool: p, at: at(0) }, { pool: evolve(p, 1, 1.5), at: at(24) }, lp, size);
    expect(partsSum(r)).toBe(r.profit);
    expect(r.feesEarned >= -1n && r.feesEarned <= 1n).toBe(true);
    expect(r.priceEffect).toBeGreaterThan(0n); // half the position is the token, which rose
    expect(r.verdict).toMatch(/only because the token's price moved/);
  });

  it("price only, token down: a loss from the price effect", () => {
    const r = positionReport({ pool: p, at: at(0) }, { pool: evolve(p, 1, 0.5), at: at(24) }, lp, size);
    expect(partsSum(r)).toBe(r.profit);
    expect(r.priceEffect).toBeLessThan(-8_000n * ADA); // ≈ −29% of the position
    expect(r.profit).toBeLessThan(0n);
    expect(r.verdict).toMatch(/no fees/);
  });

  it("a short time with small fees: not yet, with a finite break-even", () => {
    const r = positionReport({ pool: p, at: at(0) }, { pool: evolve(p, 1.00001), at: at(0.05) }, lp, size);
    expect(partsSum(r)).toBe(r.profit);
    expect(r.profit).toBeLessThan(0n);
    expect(r.breakEvenDays).toBeGreaterThan(0);
    expect(Number.isFinite(r.breakEvenDays)).toBe(true);
    expect(r.verdict).toMatch(/^not yet: fees so far .* more days/);
  });

  it("costs: getting in and out costs ≈ 0.6% of a 30k position", () => {
    const r = positionReport({ pool: p, at: at(0) }, { pool: p, at: at(0) }, lp, size);
    expect(r.feesEarned).toBe(0n);
    expect(r.profit).toBe(-(r.entryCost + r.exitCost));
    expect(r.entryCost + r.exitCost).toBeGreaterThan(160n * ADA);
    expect(r.entryCost + r.exitCost).toBeLessThan(190n * ADA);
    expect(r.summary["put in"]).toBe("30,000.00");
  });
});

describe("backtest", () => {
  it("decides with what was known at `since` and scores against now", () => {
    const good = bigPool("01");
    const late = bigPool("02");
    const rows = new Map<string, PoolRow[]>([
      // steady fees all along
      [good.poolId, [row(good, at(-2), 1), row(evolve(good, 1.0001), at(-1), 2), row(evolve(good, 1.0001 * 1.01), at(0), 3)]],
      // swung in price before `since` (ineligible then); big fees only after
      [late.poolId, [row(late, at(-2), 1), row(evolve(late, 1, 1.5), at(-1), 2), row(evolve(late, 1.05, 1.5), at(0), 3)]],
    ]);
    const b = backtest(rows, 100_000n * ADA, T0 - HOUR, 2 * HOUR);
    expect(b.positions.map((p) => p.poolId)).toEqual([good.poolId]);
    expect(b.positions[0]!.entryAt).toBe(at(-1));
    expect(b.positions[0]!.nowAt).toBe(at(0));
    expect(b.totals.profit).toBe(b.positions[0]!.profit);
    expect(b.totals.profit).toBeGreaterThan(0n);
    expect(b.verdict).toMatch(/^following Porcini made money/);
    expect(b.unallocated).toBe(100_000n * ADA - b.totals.deposited - 4_400_000n);
  });

  it("keeps everything as ADA when nothing was worth it", () => {
    const p = bigPool("01");
    const b = backtest(new Map([[p.poolId, [row(p, at(-1), 1), row(p, at(0), 2)]]]), 10_000n * ADA, T0, HOUR);
    expect(b.positions).toEqual([]);
    expect(b.verdict).toMatch(/kept everything as ADA/);
  });
});

describe("helpers", () => {
  it("fmtAda", () => {
    expect(fmtAda(1_234_560_000n)).toBe("1,234.56");
    expect(fmtAda(240_123n)).toBe("0.240123");
    expect(fmtAda(-5_000_000n)).toBe("-5.00");
  });

  it("parseSince: ISO or a duration ago", () => {
    expect(parseSince("2026-12-12T00:00:00Z")).toBe(T0);
    expect(parseSince("30m", T0)).toBe(T0 - 30 * 60_000);
    expect(() => parseSince("yesterday")).toThrow();
  });
});
