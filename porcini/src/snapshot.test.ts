import { describe, expect, test } from "vitest";

import type { ProviderClient } from "./chain.js";
import type { Connection } from "./config.js";
import { Store } from "./db.js";
import type { Deployment } from "./deployment.js";
import type { PoolState } from "./pools.js";
import { dispatch, makeRoutes } from "./server.js";
import { Poller } from "./poller.js";
import { NORMAL } from "./test-fixtures.js";
import { makeSnapshotTask } from "./snapshot.js";

const config = { projectDir: "/nowhere", explicit: {}, minPoolLovelace: 0n };
const live: Connection = { indexerUrl: "http://indexer", yaciAdminUrl: "http://admin" };

const deployment: Deployment = {
  path: "x",
  lpPolicyId: "aa".repeat(28),
  poolNftUnit: "aa".repeat(28) + "4d5350",
  poolAddresses: ["addr_test1x"],
};

const pool = (reserveA: bigint): PoolState => ({
  poolBatchingStakeCredential: { type: "Script", hash: "bb".repeat(28) },
  assetA: { policyId: "", assetName: "" },
  assetB: { policyId: "cc".repeat(28), assetName: "4d494e" },
  totalLiquidity: 1000n,
  reserveA,
  reserveB: 99_999_999_999_999_999_999n, // > 2^64: must survive storage
  baseFeeANumerator: 30n,
  baseFeeBNumerator: 30n,
  feeSharingNumerator: null,
  allowDynamicFee: false,
  poolId: "dd".repeat(32),
  lpUnit: "aa".repeat(28) + "dd".repeat(32),
  outRef: `${"ee".repeat(32)}#${reserveA}`,
  address: "addr_test1x",
  lovelace: reserveA + 2_000_000n,
  datumCbor: "d87980",
});

const silent = () => {};
const fakeClient = {} as ProviderClient;

describe("snapshot task + store", () => {
  test("records ok runs and serves latest pools and history", async () => {
    const store = new Store(":memory:");
    let reserve = 100n;
    const task = makeSnapshotTask({
      config,
      store,
      log: silent,
      readConnection: () => live,
      loadDeployment: () => deployment,
      connect: async () => fakeClient,
      fetch: async () => ({ pools: [pool(reserve++)], skipped: [] }),
    });
    await task();
    const second = await task();
    expect(second.status).toBe("ok");
    expect(second.poolCount).toBe(1);

    const { snapshot, pools } = store.latestPools();
    expect(snapshot?.id).toBe(second.id);
    expect(pools[0]!.reserveA).toBe("101");
    expect(pools[0]!.reserveB).toBe("99999999999999999999");
    expect(pools[0]!.assetA).toBe("lovelace");

    const history = store.poolHistory("DD".repeat(32), 10);
    expect(history.map((h) => h.reserveA)).toEqual(["101", "100"]);
  });

  test("records failures and recovers, reconnecting after an error", async () => {
    const store = new Store(":memory:");
    let connects = 0;
    let fail = true;
    const task = makeSnapshotTask({
      config,
      store,
      log: silent,
      readConnection: () => live,
      loadDeployment: () => deployment,
      connect: async () => (connects++, fakeClient),
      fetch: async () => {
        if (fail) throw new Error("indexer down");
        return { pools: [], skipped: [] };
      },
    });
    const bad = await task();
    expect(bad.status).toBe("error");
    expect(bad.error).toContain("indexer down");
    fail = false;
    const good = await task();
    expect(good.status).toBe("ok");
    expect(connects).toBe(2);
    expect(store.latestPools().pools).toEqual([]);
  });

  test("picks up the devnet once it appears, without a restart", async () => {
    const store = new Store(":memory:");
    let connection: Connection = { yaciAdminUrl: "http://admin" };
    const task = makeSnapshotTask({
      config,
      store,
      log: silent,
      readConnection: () => connection,
      loadDeployment: () => deployment,
      connect: async () => fakeClient,
      fetch: async () => ({ pools: [], skipped: [] }),
    });
    expect((await task()).status).toBe("skipped");
    connection = live;
    expect((await task()).status).toBe("ok");
  });

  test("skips when the deployment is missing", async () => {
    const store = new Store(":memory:");
    const task = makeSnapshotTask({ config, store, log: silent, readConnection: () => live, loadDeployment: () => undefined });
    const row = await task();
    expect(row.status).toBe("skipped");
    expect(row.error).toContain("minswap all");
    expect(store.latestPools().snapshot).toBeNull();
  });
});

test("stores only ADA pools of the size asked for", async () => {
  const store = new Store(":memory:");
  const token = { policyId: "cc".repeat(28), assetName: "41" };
  const task = makeSnapshotTask({
    config: { ...config, minPoolLovelace: 100n },
    store,
    log: silent,
    readConnection: () => live,
    loadDeployment: () => deployment,
    connect: async () => fakeClient,
    fetch: async () => ({ pools: [pool(99n), pool(100n), { ...pool(101n), assetA: token }], skipped: [] }),
  });
  expect(await task()).toMatchObject({ status: "ok", poolCount: 1 });
  expect(store.latestPools().pools.map((p) => p.reserveA)).toEqual(["100"]);
});

describe("HTTP routes", () => {
  test("pools, history, snapshots, refresh and errors", async () => {
    const store = new Store(":memory:");
    const task = makeSnapshotTask({
      config,
      store,
      log: silent,
      readConnection: () => live,
      loadDeployment: () => deployment,
      connect: async () => fakeClient,
      fetch: async () => ({ pools: [pool(5n)], skipped: [] }),
    });
    const poller = new Poller(task, 60_000);
    const routes = makeRoutes({
      config: { ...config, pollIntervalMs: 60_000, port: 0, host: "127.0.0.1", paces: NORMAL, dbPath: ":memory:" },
      store,
      poller,
    });

    const refresh = await dispatch(routes, "POST", "/refresh");
    expect(refresh.status).toBe(200);
    expect((refresh.body as { status: string }).status).toBe("ok");

    const pools = await dispatch(routes, "GET", "/pools");
    expect((pools.body as { pools: unknown[] }).pools).toHaveLength(1);

    const one = await dispatch(routes, "GET", `/pools/${"DD".repeat(32)}`);
    expect(one.status).toBe(200);
    expect((one.body as { priceAInB: string }).priceAInB).toBe("19999999999999999999.8");

    expect((await dispatch(routes, "GET", `/pools/${"dd".repeat(32)}/history?limit=5`)).status).toBe(200);
    expect((await dispatch(routes, "GET", "/snapshots")).body).toHaveLength(1);
    expect((await dispatch(routes, "GET", "/pools/abc")).status).toBe(404);
    expect((await dispatch(routes, "GET", "/nope")).status).toBe(404);
    expect((await dispatch(routes, "GET", "/refresh")).status).toBe(405);
    await poller.stop();
  });
});
