import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { loadConfig, parseInterval, readConnection, whyNoConnection } from "./config.js";

describe("parseInterval", () => {
  test("units", () => {
    expect(parseInterval("300000")).toBe(300_000);
    expect(parseInterval("30s")).toBe(30_000);
    expect(parseInterval("5m")).toBe(300_000);
    expect(parseInterval("1.5h")).toBe(5_400_000);
    expect(parseInterval(" 10S ")).toBe(10_000);
  });

  test("rejects garbage and too-short intervals", () => {
    expect(() => parseInterval("five minutes")).toThrow(/not a duration/);
    expect(() => parseInterval("5s")).toThrow(/below the minimum/);
    expect(() => parseInterval("500")).toThrow(/below the minimum/);
  });
});

describe("loadConfig", () => {
  test("defaults", () => {
    const c = loadConfig({});
    expect(c.pollIntervalMs).toBe(300_000);
    expect(c.pace).toEqual({ windowMs: 86_400_000, minHistoryMs: 3_600_000, exitWindowMs: 604_800_000 });
    expect(c.port).toBe(3000);
    expect(c.dbPath).toBe("./porcini.sqlite");
    expect(c.minPoolLovelace).toBe(0n);
    expect(c.explicit).toEqual({ indexerUrl: undefined, yaciAdminUrl: undefined });
  });

  test("explicit settings, trailing slashes stripped", () => {
    const c = loadConfig({ INDEXER_URL: "http://localhost:8080/api/v1/", POLL_INTERVAL: "1m", PORT: "4000" });
    expect(c.explicit.indexerUrl).toBe("http://localhost:8080/api/v1");
    expect(c.pollIntervalMs).toBe(60_000);
    expect(c.port).toBe(4000);
  });

  test("a fast pace for the devnet, which can be changed", () => {
    const fast = { windowMs: 300_000, minHistoryMs: 180_000, exitWindowMs: 600_000 };
    expect(loadConfig({ PACE: "fast" })).toMatchObject({ pollIntervalMs: 60_000, pace: fast });
    expect(loadConfig({ DEFAULT_PACE: "fast" }).pace).toEqual(fast);
    expect(loadConfig({ DEFAULT_PACE: "fast", PACE: "normal" }).pollIntervalMs).toBe(300_000);
    expect(loadConfig({ PACE: "fast", POLL_INTERVAL: "30s", EXIT_WINDOW: "20m" })).toMatchObject({ pollIntervalMs: 30_000, pace: { ...fast, exitWindowMs: 1_200_000 } });
    expect(() => loadConfig({ PACE: "ludicrous" })).toThrow(/normal or fast/);
    expect(() => loadConfig({ PACE: "fast", WINDOW: "soon" })).toThrow(/WINDOW: /);
  });

  test("refuses a window that never has the history it needs", () => {
    expect(() => loadConfig({ PACE: "fast", POLL_INTERVAL: "5m" })).toThrow(/never has/);
    expect(() => loadConfig({ WINDOW: "30m" })).toThrow(/MIN_HISTORY/);
  });

  test("rejects a bad port or pool size", () => {
    expect(() => loadConfig({ PORT: "nope" })).toThrow(/PORT/);
    expect(() => loadConfig({ MIN_POOL_ADA: "1.5" })).toThrow(/MIN_POOL_ADA/);
  });
});

describe("readConnection", () => {
  let dir: string | undefined;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));

  test("re-reads the shared .env each call, and explicit values win", () => {
    dir = mkdtempSync(join(tmpdir(), "porcini-"));
    const config = loadConfig({ FUNGI_FI_DIR: dir });

    // No .env yet: devnet not running.
    expect(readConnection(config)).toEqual({ indexerUrl: undefined, yaciAdminUrl: "http://localhost:10000" });

    // The devnet's set-env.mjs publishes its details.
    writeFileSync(join(dir, ".env"), "CARDANO_NETWORK=preview\nINDEXER_URL=http://localhost:8080/api/v1/\nYACI_ADMIN_URL=http://localhost:10000\n");
    expect(readConnection(config).indexerUrl).toBe("http://localhost:8080/api/v1");

    // `just -f devnet/Justfile clean` blanks it again.
    writeFileSync(join(dir, ".env"), "INDEXER_URL=\n");
    expect(readConnection(config).indexerUrl).toBeUndefined();

    const explicit = loadConfig({ FUNGI_FI_DIR: dir, INDEXER_URL: "http://other:1/api" });
    expect(readConnection(explicit).indexerUrl).toBe("http://other:1/api");
  });

  test("preprod: when no devnet is named, and for as long as it runs", () => {
    dir = mkdtempSync(join(tmpdir(), "porcini-"));
    const shared = join(dir, ".env");
    const env = { FUNGI_FI_DIR: dir, CARDANO_NETWORK: "preprod", BLOCKFROST_PROJECT_ID: "preprodKey" };

    writeFileSync(shared, "CARDANO_NETWORK=preview\nINDEXER_URL=http://localhost:8080/api/v1/\n");
    expect(loadConfig(env).preprod).toBeUndefined();
    const blockfrost = loadConfig({ ...env, INDEXER_URL: "" });
    expect(readConnection(blockfrost)).toMatchObject({ indexerUrl: "https://cardano-preprod.blockfrost.io/api/v0", projectId: "preprodKey" });
    expect(blockfrost.dbPath).toBe("./porcini-preprod.sqlite");
    expect(blockfrost.minPoolLovelace).toBe(10_000_000_000n);
    // The fast pace that `just dev` and `just report` ask for is the devnet's
    expect(loadConfig({ ...env, INDEXER_URL: "", DEFAULT_PACE: "fast" }).pace).toEqual(blockfrost.pace);

    writeFileSync(shared, "CARDANO_NETWORK=preprod\nINDEXER_URL=\n");
    const demeter = loadConfig({ FUNGI_FI_DIR: dir, DEMETER_API_KEY: "dmtr" });
    writeFileSync(shared, "INDEXER_URL=http://localhost:8080/api/v1/\n");
    expect(readConnection(demeter).indexerUrl).toBe("https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0");
  });

  test("preprod without a key, or with another network's, isn't connected, and says why", () => {
    const env = { FUNGI_FI_DIR: "/nowhere", CARDANO_NETWORK: "preprod" };
    expect(readConnection(loadConfig(env)).indexerUrl).toBeUndefined();
    expect(whyNoConnection(loadConfig(env))).toMatch(/BLOCKFROST_PROJECT_ID or DEMETER_API_KEY/);
    expect(whyNoConnection(loadConfig({ ...env, BLOCKFROST_PROJECT_ID: "mainnetKey" }))).toMatch(/another network/);
  });
});
