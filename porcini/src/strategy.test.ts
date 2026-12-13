import { describe, expect, it } from "vitest";

import type { Pool } from "./quote.js";
import { allocate, DEFAULT_SETTINGS, rankPools, rebalance, roundTrip, type Ranked } from "./strategy.js";
import { bigPool, FRESH, row } from "./test-fixtures.js";
import { poolYield, type YieldResult } from "./yield.js";

const HOUR = 3_600_000;
const ADA = 1_000_000n;
const at = (h: number) => new Date(Date.UTC(2026, 11, 12) + h * HOUR).toISOString();
const scale = (x: bigint, f: number) => (x * BigInt(Math.round(f * 1e12))) / 1_000_000_000_000n;

/** A pool's yield after `hours` in which fees grew both reserves by `growthPerHour` and the price moved by `priceMove`. */
function yieldOf(p: Pool, growthPerHour: number, hours = 24, priceMove = 1): YieldResult {
  const g = Math.pow(1 + growthPerHour, hours);
  const later = { ...p, reserveA: scale(p.reserveA, g * Math.sqrt(priceMove)), reserveB: scale(p.reserveB, g / Math.sqrt(priceMove)) };
  return poolYield([row(p, at(0), 1), row(later, at(hours), 2)]);
}

const rankedIds = (r: Ranked[]) => r.filter((x) => x.eligible).map((x) => x.poolId.slice(0, 2));

describe("rankPools", () => {
  it("ranks eligible pools by net APY and says why the rest are out", () => {
    const tokenPool = { ...bigPool("05"), assetA: "dd".repeat(28) + "01" };
    const ranked = rankPools([
      yieldOf(bigPool("01"), 1e-5),
      yieldOf(bigPool("02"), 3e-5),
      yieldOf(FRESH, 1e-4), // 1000 ADA a side: too shallow
      yieldOf(bigPool("03"), 1e-5, 0.5), // 30 minutes of history
      yieldOf(bigPool("04"), 1e-6, 24, 1.3), // price swung 30%: IL beats fees
      yieldOf(tokenPool, 1e-5),
    ]);
    expect(rankedIds(ranked)).toEqual(["02", "01"]);
    const why = (id: string) => ranked.find((r) => r.poolId.startsWith(id))!;
    expect(why(FRESH.poolId.slice(0, 2)).reasons.join()).toMatch(/too shallow/);
    expect(why(FRESH.poolId.slice(0, 2)).structural).toBe(true);
    expect(why("03").reasons.join()).toMatch(/history too short/);
    expect(why("03").structural).toBe(false);
    expect(why("04").reasons.join()).toMatch(/impermanent loss outweighs fees/);
    expect(why("05").reasons.join()).toMatch(/not an ADA pool/);
  });
});

describe("roundTrip", () => {
  it("costs two orders plus the fee and price impact on the half swapped in and out", () => {
    const t = roundTrip(bigPool("01"), 30_000n * ADA);
    const orders = 2n * (DEFAULT_SETTINGS.maxBatcherFee + DEFAULT_SETTINGS.txFeeLovelace);
    // Each way ≈ 15 000 ADA is swapped: 0.3% fee ≈ 45 ADA, plus ≈ 0.28% price
    // impact in a 5.28M-ADA pool ≈ 40 ADA. ≈ 170 ADA, 0.58% of the position.
    const swaps = t.entryCost + t.exitCost - orders;
    expect(swaps).toBeGreaterThan(150n * ADA);
    expect(swaps).toBeLessThan(190n * ADA);
  });
});

describe("allocate", () => {
  const ranked = rankPools([yieldOf(bigPool("01"), 2e-5), yieldOf(bigPool("02"), 3e-5)]);

  it("keeps a cash reserve, caps each pool at 30% of the vault, best pool first", () => {
    const a = allocate(100_000n * ADA, ranked);
    expect(a.placed.map((p) => p.poolId.slice(0, 2))).toEqual(["02", "01"]);
    for (const p of a.placed) expect(p.size).toBe(30_000n * ADA);
    expect(a.actions.every((x) => x.kind === "deposit" && x.quote.amountB === 0n)).toBe(true);
    expect(a.unallocated).toBeGreaterThanOrEqual(5_000n * ADA); // at least the 5% reserve
    expect(a.unallocated).toBe(100_000n * ADA - 60_000n * ADA - 2n * 4_400_000n);
  });

  it("caps at 1% of a pool", () => {
    const a = allocate(10_000_000n * ADA, ranked);
    for (const p of a.placed) expect(p.size).toBeLessThanOrEqual((2n * bigPool("01").reserveA) / 100n);
  });

  it("skips positions too small to pay for getting in and out", () => {
    const a = allocate(500n * ADA, ranked);
    expect(a.actions).toEqual([]);
    expect(a.skipped[0]!.reason).toMatch(/not worth it/);
    expect(a.unallocated).toBe(500n * ADA);
  });

  it("does nothing with no eligible pool", () => {
    const a = allocate(100_000n * ADA, rankPools([yieldOf(FRESH, 1e-4)]));
    expect(a.actions).toEqual([]);
  });
});

describe("rebalance", () => {
  const lpFor = (p: Pool, ada: bigint) => roundTrip(p, ada * ADA).quote.expectedLp;

  it("holds when nothing is clearly better", () => {
    const p1 = bigPool("01");
    const ranked = rankPools([yieldOf(p1, 2.0e-5), yieldOf(bigPool("02"), 2.1e-5)]);
    const r = rebalance([{ poolId: p1.poolId, lp: lpFor(p1, 20_000n) }], ranked);
    expect(r.actions).toEqual([]);
    expect(r.decisions[0]!.decision).toBe("hold");
  });

  it("moves when the better pool pays for the move twice over: zap-out, then deposit after it", () => {
    const p1 = bigPool("01");
    const ranked = rankPools([yieldOf(p1, 1e-6), yieldOf(bigPool("02"), 4e-5)]);
    const r = rebalance([{ poolId: p1.poolId, lp: lpFor(p1, 20_000n) }], ranked, DEFAULT_SETTINGS, 80_000n * ADA);
    expect(r.decisions[0]!.decision).toBe("move");
    expect(r.actions.map((a) => a.kind)).toEqual(["zap-out", "deposit"]);
    expect(r.actions[1]!.after).toBe(0);
    const zap = r.actions[0]!;
    const dep = r.actions[1]!;
    if (zap.kind !== "zap-out" || dep.kind !== "deposit") throw new Error("kinds");
    expect(dep.quote.amountA).toBeLessThan(zap.quote.minimumReceive); // affordable on the worst fill
  });

  it("only moves the part that fits in the better pool", () => {
    const p1 = bigPool("01");
    const ranked = rankPools([yieldOf(p1, 1e-6), yieldOf(bigPool("02"), 4e-5)]);
    const lp = lpFor(p1, 60_000n);
    const r = rebalance([{ poolId: p1.poolId, lp }], ranked, DEFAULT_SETTINGS, 40_000n * ADA);
    const zap = r.actions[0]!;
    if (zap.kind !== "zap-out") throw new Error("kind");
    // 30% of a vault of ≈ 100,000 ADA, half of the position
    expect(Number(zap.quote.lp) / Number(lp)).toBeCloseTo(0.5, 1);
  });

  it("leaves a pool that earns nothing for one that does, though not for ADA", () => {
    const p1 = bigPool("01");
    const at = [{ poolId: p1.poolId, lp: lpFor(p1, 20_000n) }];
    const quiet = yieldOf(p1, 0);
    expect(rebalance(at, rankPools([quiet]), DEFAULT_SETTINGS, 80_000n * ADA).decisions).toMatchObject([{ decision: "hold", reason: expect.stringMatching(/costs more than staying/) }]);
    const r = rebalance(at, rankPools([quiet, yieldOf(bigPool("02"), 4e-5)]), DEFAULT_SETTINGS, 80_000n * ADA);
    expect(r.decisions).toMatchObject([{ decision: "move", target: bigPool("02").poolId }]);
  });

  it("stays where it is if the better pool can't be entered", () => {
    const p1 = bigPool("01");
    const ranked = rankPools([yieldOf(p1, 1e-6), yieldOf(bigPool("02"), 4e-5)]);
    const r = rebalance([{ poolId: p1.poolId, lp: lpFor(p1, 20_000n) }], ranked, DEFAULT_SETTINGS, 80_000n * ADA, { refuse: () => "it's closed" });
    expect(r.actions).toEqual([]);
    expect(r.decisions[0]).toMatchObject({ decision: "hold", reason: expect.stringMatching(/it's closed/) });
  });

  it("exits a pool that became too shallow", () => {
    const shallow = { ...FRESH };
    const ranked = rankPools([yieldOf(shallow, 1e-4)]);
    const r = rebalance([{ poolId: shallow.poolId, lp: 1_000_000n }], ranked);
    expect(r.decisions[0]!.decision).toBe("exit");
    expect(r.actions[0]!.kind).toBe("zap-out");
  });

  it("holds a pool whose yield isn't known yet", () => {
    const p1 = bigPool("01");
    const ranked = rankPools([yieldOf(p1, 1e-5, 0.25), yieldOf(bigPool("02"), 4e-5)]);
    const r = rebalance([{ poolId: p1.poolId, lp: lpFor(p1, 20_000n) }], ranked);
    expect(r.decisions[0]!.decision).toBe("hold");
  });
});
