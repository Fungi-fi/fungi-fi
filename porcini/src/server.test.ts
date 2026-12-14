// The decision routes over a store holding two snapshots of one mainnet-sized pool.
import { afterAll, describe, expect, test } from "vitest";

import { Store } from "./db.js";
import type { PoolState } from "./pools.js";
import { Poller } from "./poller.js";
import { decide } from "./decide.js";
import { dispatch, makeRoutes, toJson } from "./server.js";
import { bigPool, NORMAL, NOW, vaultOf } from "./test-fixtures.js";
import { pricePools, valueVault } from "./vault.js";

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
const config = { projectDir: "/nowhere", explicit: {}, pollIntervalMs: 60_000, port: 0, host: "127.0.0.1", paces: NORMAL, dbPath: ":memory:", minPoolLovelace: 0n };
const routes = makeRoutes({ config, store, poller });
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

  test("each strategy has its own rules", async () => {
    // Two hours of history are too few for this one
    expect((await get(`/strategies/rank?strategy=conservative`)).body[0].reasons.join()).toMatch(/history too short/);
    expect((await get(`/strategies/allocate?ada=100000&strategy=aggressive`)).body.actions[0].quote.amountA).toBe(String(25_000n * ADA));
    expect((await get(`/strategies`)).body.map((s: { id: string }) => s.id)).toEqual(["conservative", "balanced", "aggressive"]);
    expect((await get(`/strategies/rank?strategy=reckless`)).status).toBe(400);
    const b = await get(`/backtest?ada=10000&strategy=aggressive&since=${new Date(t0 + 2 * HOUR).toISOString()}`);
    expect(b.status).toBe(200);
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

});

test("/health doesn't show the key of preprod's API", async () => {
  const onPreprod = { ...config, preprod: { indexerUrl: "https://api", projectId: "preprodSecret" } };
  const health = toJson((await dispatch(makeRoutes({ config: onPreprod, store, poller }), "GET", "/health")).body);
  expect(JSON.parse(health)).toMatchObject({ network: "preprod", connection: { indexerUrl: "https://api" } });
  expect(health).not.toContain("preprodSecret");
});

describe("vault routes", () => {
  const vault = vaultOf({ value: { lovelace: 100n * ADA } });
  const live = new Map([bigPool("01"), bigPool("02")].map((p) => [p.poolId, p]));
  const priced = pricePools(vault, live, NOW);
  const asked: unknown[] = [];
  const withVault = makeRoutes({
    config, store, poller,
    advise: async (o) => {
      asked.push(o);
      const decision = decide({ vault, pools: live, yields: [], exitYields: [], now: NOW });
      return { at: "now", network: "devnet", strategy: o?.strategy ?? "balanced", vault, priced, worth: valueVault(vault, priced), decision };
    },
  });
  const ask = async (url: string) => {
    const r = await dispatch(withVault, "GET", url);
    return { status: r.status, body: JSON.parse(toJson(r.body)) };
  };

  test("the vault, its decision and the previews", async () => {
    expect((await ask("/vault")).body).toMatchObject({ network: "devnet", ref: vault.ref, nav: String(100n * ADA), pools: [{ index: 0, stalePrice: null }, { index: 1 }] });
    expect((await ask("/vault/decision?window=2h&exitWindow=3d")).body).toMatchObject({ network: "devnet", vault: vault.ref, action: "hold", trades: [] });
    expect(asked.at(-1)).toEqual({ strategy: "balanced", windowMs: 2 * HOUR, exitWindowMs: 72 * HOUR });
    expect((await ask(`/vault/preview/deposit?amount=${10n * ADA}`)).body.shares).toBe(String(10n * ADA));
    expect((await ask(`/vault/preview/withdraw?shares=${99n * ADA}`)).body).toMatchObject({ lovelace: String(99n * ADA), needsSale: true });
    expect((await ask("/vault/preview/withdraw")).status).toBe(400);
    expect((await ask("/vault/preview/deposit?amount=0")).status).toBe(400);
    expect((await ask("/vault/decision?exitWindow=never")).status).toBe(400);
  });

  test("each vault by its id, and /vault is the balanced one", async () => {
    expect((await ask("/vault")).body.strategy).toBe("balanced");
    expect((await ask("/vaults/aggressive")).body.strategy).toBe("aggressive");
    const d = await ask("/vaults/conservative/decision");
    expect(d.body).toMatchObject({ strategy: "conservative", vault: vault.ref });
    expect(asked.at(-1)).toEqual({ strategy: "conservative", windowMs: 168 * HOUR, exitWindowMs: 336 * HOUR });
    expect((await ask(`/vaults/aggressive/preview/deposit?amount=${10n * ADA}`)).status).toBe(200);
    expect((await ask("/vaults")).body).toMatchObject([{ id: "conservative", onRecord: false }, { id: "balanced" }, { id: "aggressive" }]);
    expect((await ask("/vaults/reckless")).status).toBe(404);
    expect((await ask("/vaults/reckless/decision")).body.error).toMatch(/conservative, balanced, aggressive/);
  });

  test("without a devnet or a vault, they say so", async () => {
    const r = await get("/vault/decision");
    expect(r.status).toBe(404);
    expect(r.body.error).toMatch(/INDEXER_URL/);
  });
});
