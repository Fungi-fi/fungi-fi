// The decision routes over a store holding two snapshots of one mainnet-sized pool.
import { afterAll, describe, expect, test } from "vitest";

import { Store } from "./db.js";
import type { PoolState } from "./pools.js";
import { Poller } from "./poller.js";
import { dispatch, makeRoutes, toJson } from "./server.js";

const HOUR = 3_600_000;
const ADA = 1_000_000n;

const pool = (grow: bigint): PoolState => ({
  poolBatchingStakeCredential: { type: "Script", hash: "bb".repeat(28) },
  assetA: { policyId: "", assetName: "" },
  assetB: { policyId: "cc".repeat(28), assetName: "4d494e" },
  totalLiquidity: 9_488_662_118_000n,
  // fees grow both reserves by `grow` parts per million
  reserveA: (5_280_610_841_393n * (1_000_000n + grow)) / 1_000_000n,
  reserveB: (17_049_933_855_230n * (1_000_000n + grow)) / 1_000_000n,
  baseFeeANumerator: 30n,
  baseFeeBNumerator: 30n,
  feeSharingNumerator: 1666n,
  allowDynamicFee: false,
  poolId: "dd".repeat(32),
  lpUnit: "aa".repeat(28) + "dd".repeat(32),
  outRef: `${"ee".repeat(32)}#${grow}`,
  address: "addr_test1x",
  lovelace: 5_280_615_341_393n,
  datumCbor: "d87980",
});

const store = new Store(":memory:");
const t0 = Date.UTC(2026, 11, 12);
store.recordSnapshot({ takenAt: new Date(t0), status: "ok", pools: [pool(0n)], durationMs: 1 });
store.recordSnapshot({ takenAt: new Date(t0 + 2 * HOUR), status: "ok", pools: [pool(40n)], durationMs: 1 });
const poller = new Poller(async () => store.latestSnapshot()!, 60_000);
const routes = makeRoutes({ config: { projectDir: "/nowhere", explicit: {}, pollIntervalMs: 60_000, port: 0, dbPath: ":memory:" }, store, poller });
const get = async (url: string) => {
  const r = await dispatch(routes, "GET", url);
  return { status: r.status, body: JSON.parse(toJson(r.body)) };
};
const ID = "dd".repeat(32);

afterAll(() => store.close());

describe("quote routes", () => {
  test("deposit, withdraw, zap-out and swap quote the latest pool state", async () => {
    const dep = await get(`/pools/${ID}/quote/deposit?amountA=${1_000n * ADA}`);
    expect(dep.status).toBe(200);
    expect(BigInt(dep.body.expectedLp)).toBeGreaterThan(0n);
    expect(BigInt(dep.body.minimumLp)).toBeLessThan(BigInt(dep.body.expectedLp));
    expect(dep.body.orderValue.lovelace).toBe(String(1_004n * ADA));

    const lp = dep.body.expectedLp;
    expect((await get(`/pools/${ID}/quote/withdraw?lp=${lp}`)).status).toBe(200);
    const zap = await get(`/pools/${ID}/quote/zap-out?lp=${lp}&want=a&slippageBps=50`);
    expect(BigInt(zap.body.expectedOut)).toBeLessThan(1_000n * ADA);
    expect((await get(`/pools/${ID}/quote/swap?direction=b-to-a&amountIn=1000000000`)).status).toBe(200);
  });

  test("bad input is a 400, an unknown pool a 404", async () => {
    expect((await get(`/pools/${ID}/quote/deposit`)).status).toBe(400); // nothing to deposit
    expect((await get(`/pools/${ID}/quote/withdraw?lp=abc`)).status).toBe(400);
    expect((await get(`/pools/${ID}/quote/zap-out?lp=5&want=c`)).status).toBe(400);
    expect((await get(`/pools/${"ab".repeat(32)}/quote/withdraw?lp=5`)).status).toBe(404);
  });
});

describe("yield and strategy routes", () => {
  test("yield over the window", async () => {
    const y = await get(`/pools/${ID}/yield?window=24h`);
    expect(y.status).toBe(200);
    expect(y.body.growth).toBeCloseTo(40e-6, 8);
    expect(y.body.elapsedMs).toBe(2 * HOUR);
    expect((await get(`/pools/${ID}/yield?window=forever`)).status).toBe(400);
  });

  test("rank and allocate", async () => {
    const rank = await get(`/strategies/rank`);
    expect(rank.body).toHaveLength(1);
    expect(rank.body[0].eligible).toBe(true);
    const a = await get(`/strategies/allocate?ada=100000`);
    expect(a.status).toBe(200);
    expect(a.body.actions[0].kind).toBe("deposit");
    expect(a.body.actions[0].quote.amountA).toBe(String(30_000n * ADA));
  });

  test("position report and backtest", async () => {
    const lp = 1_000_000_000n; // ≈ 1 113 ADA of value in this pool
    const r = await get(`/positions/report?poolId=${ID}&lp=${lp}&deposited=${1_000n * ADA}&since=${new Date(t0).toISOString()}`);
    expect(r.status).toBe(200);
    expect(r.body.entryAt).toBe(new Date(t0).toISOString());
    expect(BigInt(r.body.feesEarned)).toBeGreaterThan(0n);
    const parts = -BigInt(r.body.entryCost) + BigInt(r.body.feesEarned) + BigInt(r.body.priceEffect) - BigInt(r.body.exitCost);
    expect(parts).toBe(BigInt(r.body.profit));
    expect(r.body.summary.verdict).toBeTypeOf("string");

    expect((await get(`/positions/report?poolId=${ID}&lp=5&deposited=5`)).status).toBe(400); // no since
    expect((await get(`/positions/report?lp=5&deposited=5&since=1h`)).status).toBe(400); // no pool

    const b = await get(`/backtest?ada=10000&since=${new Date(t0 + 2 * HOUR).toISOString()}&window=3h`);
    expect(b.status).toBe(200);
    expect(b.body.summary.verdict).toBeTypeOf("string");
    expect((await get(`/backtest?ada=10000&since=never`)).status).toBe(400);
  });

  test("vault deposit preview", async () => {
    const v = await get(`/vault/preview/deposit?amount=${100n * ADA}`);
    expect(v.body.shares).toBe(String(100n * ADA));
    expect((await get(`/vault/preview/deposit?amount=5`)).status).toBe(400); // under the first-deposit minimum
  });
});
