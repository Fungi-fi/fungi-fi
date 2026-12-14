// The three strategies against each other, on the same pools and vaults.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { fallsUpTo } from "./advisor.js";
import { Store } from "./db.js";
import { decide, DEFAULT_DECISION_SETTINGS, settingsFor, type DecisionInput } from "./decide.js";
import type { PoolState } from "./pools.js";
import type { Pool } from "./quote.js";
import { STRATEGIES, STRATEGY_IDS, type StrategyId } from "./strategies.js";
import { rankPools, rebalance, roundTrip } from "./strategy.js";
import { bigPool, NORMAL, NOW, row, vaultOf } from "./test-fixtures.js";
import { loadVaultRecord, vaultRecordPath } from "./vault-state.js";
import { fallFrom, type Fall, type YieldResult } from "./yield.js";

const ADA = 1_000_000n;
const DAY = 86_400_000;
const [P0, P1] = [bigPool("01"), bigPool("02")];
const of = (id: StrategyId) => settingsFor(NORMAL[id], id);
const pct = (n: bigint) => ({ num: n, den: 100n });

const yieldOf = (latest: Pool, fees: number, il = 0, elapsedMs = 14 * DAY): YieldResult => ({
  ok: true,
  yield: {
    poolId: latest.poolId, from: "", to: "", elapsedMs, growth: 0, feeApy: fees, priceChange: 0, impermanentLoss: 0, ilApy: il, netApy: fees + il,
    tvlA: 2n * latest.reserveA, latest,
  },
});
const depth = (ada: bigint): Pool => {
  const p = bigPool("03");
  const part = (x: bigint) => (x * ada * ADA) / p.reserveA;
  return { ...p, reserveA: ada * ADA, reserveB: part(p.reserveB), totalLiquidity: part(p.totalLiquidity) };
};
const eligible = (id: StrategyId, y: YieldResult, falls?: Map<string, Fall>) => rankPools([y], of(id), falls)[0]!.eligible;
const which = (f: (id: StrategyId) => boolean) => STRATEGY_IDS.filter(f);

it("keeps the Balanced strategy as it was before there were others", () => {
  expect(of("balanced")).toEqual(DEFAULT_DECISION_SETTINGS);
  expect(DEFAULT_DECISION_SETTINGS).toMatchObject({
    minTvlLovelace: 20_000n * ADA, minHistoryMs: 3_600_000, maxPoolShareBps: 100n, maxVaultShareBps: 3_000n, cashReserveBps: 500n,
    horizonDays: 30, safetyFactor: 2, ilWeight: 1, maxFall: null, maxEntriesPerYear: null, exitWindowMs: 7 * DAY,
  });
});

describe("the same pool, judged by each", () => {
  it("has to be deep enough", () => {
    expect(which((id) => eligible(id, yieldOf(depth(20_000n), 0.5)))).toEqual(["balanced"]);
    expect(which((id) => eligible(id, yieldOf(depth(50_000n), 0.5)))).toEqual(["balanced", "aggressive"]);
    expect(which((id) => eligible(id, yieldOf(depth(250_000n), 0.5)))).toEqual([...STRATEGY_IDS]);
  });
  it("has to make up for impermanent loss, counted more or less than once", () => {
    const net = (id: StrategyId) => rankPools([yieldOf(P0, 0.3, -0.25)], of(id))[0]!.netApy!;
    expect(STRATEGY_IDS.map(net).map((x) => x.toFixed(3))).toEqual(["-0.075", "0.050", "0.175"]);
    expect(which((id) => eligible(id, yieldOf(P0, 0.3, -0.25)))).toEqual(["balanced", "aggressive"]);
    expect(which((id) => eligible(id, yieldOf(P0, 0.3, -0.4)))).toEqual(["aggressive"]);
  });
  it("has to be known for long enough", () => {
    expect(which((id) => eligible(id, yieldOf(P0, 0.5, 0, DAY)))).toEqual(["balanced", "aggressive"]);
  });
});

describe("the token stop", () => {
  it("measures the fall from a high that lasted, and not from an odd snapshot", () => {
    expect(fallFrom([1, 1, 0.75, 0.7], 0.7)).toEqual({ now: expect.closeTo(0.3), held: expect.closeTo(0.25) });
    expect(fallFrom([1, 5, 1, 1], 1)).toEqual({ now: 0, held: 0 });
    // Low only now, or only in the last snapshot: not held yet
    expect(fallFrom([1, 1, 1], 0.7)).toEqual({ now: expect.closeTo(0.3), held: 0 });
    expect(fallFrom([1, 1, 1, 0.7], 0.7)!.held).toBe(0);
    expect(fallFrom([1, 1], 2)).toEqual({ now: 0, held: 0 });
    expect(fallFrom([1], 1)).toBeNull();
  });

  const fall = (now: number, held = now) => new Map([[P0.poolId, { now, held }]]);
  const lp = roundTrip(P0, 20_000n * ADA).quote.expectedLp;
  const leaves = (id: StrategyId, falls: Map<string, Fall>) => {
    const s = of(id);
    const r = rebalance([{ poolId: P0.poolId, lp }], rankPools([yieldOf(P0, 5)], s, falls), s);
    return r.decisions[0]!.decision === "exit";
  };
  it("sells at 20% for Conservative, at 40% for Aggressive, and never for Balanced, whatever the pool earns", () => {
    expect(which((id) => leaves(id, fall(0.19)))).toEqual([]);
    expect(which((id) => leaves(id, fall(0.25)))).toEqual(["conservative"]);
    expect(which((id) => leaves(id, fall(0.45)))).toEqual(["conservative", "aggressive"]);
  });
  it("doesn't sell on one snapshot, and lets nothing in meanwhile", () => {
    expect(leaves("conservative", fall(0.25, 0.1))).toBe(false);
    expect(eligible("conservative", yieldOf(P0, 5), fall(0.25, 0.1))).toBe(false);
    expect(eligible("conservative", yieldOf(P0, 5), fall(0.1))).toBe(true);
  });

  it("reads the prices of the window from the snapshots", () => {
    const store = new Store(":memory:");
    const t = Date.UTC(2026, 11, 1);
    const state = (reserveA: bigint): PoolState => ({
      poolBatchingStakeCredential: { type: "Script", hash: "bb".repeat(28) },
      assetA: { policyId: "", assetName: "" }, assetB: { policyId: "cc".repeat(28), assetName: "" },
      totalLiquidity: 1_000n, reserveA, reserveB: 1_000n, baseFeeANumerator: 30n, baseFeeBNumerator: 30n, feeSharingNumerator: null, allowDynamicFee: false,
      poolId: P0.poolId, lpUnit: P0.lpUnit, outRef: `${"ee".repeat(32)}#0`, address: "a", lovelace: 1n, datumCbor: "",
    });
    for (const [h, a] of [[0, 9_000n], [1, 9_000n], [30, 1_000n], [31, 1_000n], [32, 700n], [33, 700n]] as const) {
      store.recordSnapshot({ takenAt: new Date(t + h * 3_600_000), status: "ok", pools: [state(a)], durationMs: 1 });
    }
    const live = row({ ...P0, reserveA: 700n, reserveB: 1_000n }, new Date(t + 34 * 3_600_000).toISOString());
    expect(fallsUpTo(store, [live], DAY).get(P0.poolId)).toEqual({ now: expect.closeTo(0.3), held: expect.closeTo(0.3) });
    expect(fallsUpTo(store, [live], 2 * DAY).get(P0.poolId)!.now).toBeCloseTo(1 - 0.7 / 9);
    store.close();
  });
});

describe("what a vault does with 100,000 ADA", () => {
  /** A vault with a strategy's params (off-chain/vault/config.ts), and these pool limits. */
  const run = (id: StrategyId, weights: bigint[], minBuffer: bigint, over: Partial<DecisionInput> = {}, vault: Parameters<typeof vaultOf>[0] = {}) => {
    const { params } = vaultOf();
    const v = vaultOf({
      value: { lovelace: 100_000n * ADA },
      ...vault,
      params: { minBuffer: pct(minBuffer), maxSlippage: pct(id === "aggressive" ? 2n : 1n), pools: params.pools.map((p, i) => ({ ...p, maxWeight: pct(weights[i]!) })) },
    });
    const yields = [yieldOf(P0, 0.9), yieldOf(P1, 0.8)];
    return decide({ vault: v, pools: new Map([P0, P1].map((p) => [p.poolId, p])), yields, exitYields: yields, now: NOW, ...over }, of(id));
  };
  const amounts = (d: ReturnType<typeof run>) => d.trades.map((t) => Number(t.amount / ADA));

  it("spreads it within its own limits", () => {
    expect(amounts(run("conservative", [40n, 40n], 25n))).toEqual([35_000, 35_000]);
    expect(amounts(run("balanced", [50n, 50n], 10n))).toEqual([30_000, 30_000]);
    expect(amounts(run("aggressive", [30n, 30n], 10n))).toEqual([25_000, 25_000]);
  });
  it("keeps a small stake at 8%, also when it's the best pool by far", () => {
    expect(amounts(run("aggressive", [8n, 30n], 10n))).toEqual([8_000, 25_000]);
  });
  it("only moves as much into a small stake as fits there", () => {
    const lp = (20_000n * ADA * P1.totalLiquidity) / (2n * P1.reserveA);
    const yields = [yieldOf(P0, 5), yieldOf(P1, 0.01)];
    const d = run("aggressive", [8n, 30n], 10n, { yields, exitYields: yields }, { value: { lovelace: 80_000n * ADA, [P1.lpUnit]: lp }, datum: { nav: 100_000n * ADA, totalShares: 100_000n * ADA, cost: 20_000n * ADA } });
    expect(d).toMatchObject({ action: "send", trades: [{ type: "zap-out", pool: 1 }] });
    expect(Number(d.trades[0]!.amount) / Number(lp)).toBeCloseTo(0.4, 2);
  });

  it("enters a pool 6 times a year at most, which only holds new positions back", () => {
    const entries = new Map([[P0.poolId, 6], [P1.poolId, 5]]);
    const d = run("aggressive", [30n, 30n], 10n, { entries });
    expect(d.trades.map((t) => t.pool)).toEqual([1]);
    expect(d.notes.join()).toMatch(/pool 0: no deposit, the vault entered it 6 times/);
    expect(run("balanced", [50n, 50n], 10n, { entries }).trades).toHaveLength(2);
    // Into a position that's there, and out of it
    const held = { value: { lovelace: 90_000n * ADA, [P0.lpUnit]: (10_000n * ADA * P0.totalLiquidity) / (2n * P0.reserveA) }, datum: { nav: 100_000n * ADA, totalShares: 100_000n * ADA, cost: 10_000n * ADA } };
    expect(run("aggressive", [30n, 30n], 10n, { entries }, held).trades.map((t) => [t.type, t.pool])).toEqual([["zap-in", 0], ["zap-in", 1]]);
    const falls = new Map([[P0.poolId, { now: 0.5, held: 0.5 }]]);
    expect(run("aggressive", [30n, 30n], 10n, { entries, falls }, held).trades).toMatchObject([{ type: "zap-out", pool: 0 }]);
  });
});

it("counts how often a vault entered a pool", () => {
  const store = new Store(":memory:");
  const year = (at: number) => new Date(at - 365 * DAY);
  const see = (day: number, pools: string[], vault = "v") => store.recordStays(vault, new Map(pools.map((p) => [p, { lp: 1n, pool: P0 }])), new Date(day * DAY), year(day * DAY)).entries;
  expect(see(1, ["a"]).get("a")).toBe(1);
  expect(see(2, ["a", "b"]).get("a")).toBe(1); // still there
  expect(see(3, ["b"])).toEqual(new Map([["a", 1], ["b", 1]]));
  expect(see(4, ["a", "b"]).get("a")).toBe(2);
  expect(see(4, ["a"], "another vault").get("a")).toBe(1);
  expect(see(368, ["a", "b"])).toEqual(new Map([["a", 1]])); // a year later
  store.close();
});

describe("earning the fees for leaving first", () => {
  const order = 2_400_000n;
  const lp = roundTrip(P0, 20_000n * ADA).quote.expectedLp;
  const better = [yieldOf(P0, 0.01), yieldOf(P1, 5)];
  const choice = (earned?: bigint, yields = better, falls?: Map<string, Fall>, id: StrategyId = "balanced") => {
    const s = of(id);
    return rebalance([{ poolId: P0.poolId, lp }], rankPools(yields, s, falls), s, 80_000n * ADA, { earned: earned === undefined ? undefined : new Map([[P0.poolId, earned]]) }).decisions[0]!;
  };

  it("moves to a better pool once the fees have paid for both orders", () => {
    expect(choice().decision).toBe("move");
    expect(choice(2n * order - 1n)).toMatchObject({ decision: "hold", reason: expect.stringMatching(/would pay, but its fees so far \(4\.80 ADA\) don't pay for the 2 orders yet/) });
    expect(choice(2n * order).decision).toBe("move");
  });
  it("leaves a losing pool once they have paid for the one order", () => {
    const losing = [yieldOf(P0, 0, -5)];
    expect(choice(undefined, losing).decision).toBe("exit");
    expect(choice(order - 1n, losing).decision).toBe("hold");
    expect(choice(order, losing).decision).toBe("exit");
  });
  it("doesn't hold back the token stop, or leaving a pool that got too shallow", () => {
    expect(choice(0n, better, new Map([[P0.poolId, { now: 0.5, held: 0.5 }]]), "aggressive").decision).toBe("exit");
    const s = { ...of("balanced"), minTvlLovelace: 100_000_000n * ADA };
    expect(rebalance([{ poolId: P0.poolId, lp }], rankPools(better, s), s, 0n, { earned: new Map() }).decisions[0]!.decision).toBe("exit");
  });

  it("adds up the fees of the liquidity that was there, and lets what is sold take its part along", () => {
    const store = new Store(":memory:");
    /** The pool after its fees made every LP token worth this much more. */
    const grown = (permille: bigint): Pool => ({ ...P0, reserveA: (P0.reserveA * permille) / 1_000n, reserveB: (P0.reserveB * permille) / 1_000n });
    const look = (n: number, held: bigint, pool?: Pool) => Number(store.recordStays("v", new Map(held > 0n ? [[P0.poolId, { lp: held, pool }]] : []), new Date(n * 60_000), new Date(0)).earned.get(P0.poolId) ?? -1n) / 1e6;
    const worth = Number(roundTrip(P0, 20_000n * ADA).lpValue) / 1e6;
    expect(look(1, lp, grown(1_000n))).toBe(0);
    expect(look(2, lp, grown(1_010n))).toBeCloseTo(worth * 0.01, 1);
    expect(look(3, 3n * lp, grown(1_010n))).toBeCloseTo(worth * 0.01, 1); // twice as much was added: nothing earned by that
    expect(look(4, 3n * lp, grown(1_020n))).toBeCloseTo(worth * 0.04, 1);
    expect(look(5, lp, grown(1_020n))).toBeCloseTo((worth * 0.04) / 3, 1); // two thirds were sold
    look(6, lp); // the pool couldn't be read
    expect(look(7, lp, grown(1_020n))).toBeCloseTo((worth * 0.04) / 3, 1);
    look(8, 0n);
    expect(look(9, lp, grown(1_020n))).toBe(0); // back, and it starts again
    store.close();
  });

  it("is what decides for a vault, if it's on", () => {
    const { params } = vaultOf();
    const v = vaultOf({ value: { lovelace: 80_000n * ADA, [P0.lpUnit]: lp }, datum: { nav: 100_000n * ADA, totalShares: 100_000n * ADA, cost: 20_000n * ADA }, params });
    const losing = [yieldOf(P0, 0, -5), yieldOf(P1, 0, -5)];
    const input = { vault: v, pools: new Map([P0, P1].map((p) => [p.poolId, p])), yields: losing, exitYields: losing, now: NOW };
    const s = of("balanced");
    expect(decide(input, s).action).toBe("send");
    expect(decide(input, { ...s, earnFirst: true })).toMatchObject({ action: "hold", notes: expect.arrayContaining([expect.stringMatching(/pool 0: hold, .*fees so far \(0\.00 ADA\)/)]) });
    expect(decide({ ...input, earned: new Map([[P0.poolId, order]]) }, { ...s, earnFirst: true }).action).toBe("send");
  });
});

it("finds each vault's own record", () => {
  const dir = mkdtempSync(join(tmpdir(), "porcini-"));
  try {
    const fields = ["paramsAddress", "vaultAddress", "orderAddress", "feedsAddress", "paramsToken", "vaultToken", "shareToken"];
    mkdirSync(join(dir, "off-chain/minswap/deployed/devnet"), { recursive: true });
    for (const id of ["balanced", "aggressive"] as const) {
      writeFileSync(vaultRecordPath(dir, "devnet", id), JSON.stringify({ onChain: Object.fromEntries(fields.map((f) => [f, id])) }));
    }
    expect(vaultRecordPath(dir)).toMatch(/devnet\/vault\.json$/);
    expect(STRATEGY_IDS.map((id) => loadVaultRecord(dir, "devnet", id)?.vaultToken)).toEqual([undefined, "balanced", "aggressive"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("names them by their ids", () => {
  for (const id of STRATEGY_IDS) expect(STRATEGIES[id].id).toBe(id);
});
