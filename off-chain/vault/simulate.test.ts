// The trading simulator next to the vault, on the emulator: minswap/simulate.ts runs as the
// program does, and only what connects it to the devnet is replaced.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Address } from "@evolution-sdk/evolution";
import { afterAll, afterEach, expect, it, vi } from "vitest";

import { toAssets } from "../minswap/txs.js";
import { makeWorld, worldParts, type TestPool, type World } from "./fixture.js";

const parts = worldParts();
const dir = mkdtempSync(join(tmpdir(), "vault-simulate-"));
const ADA = 1_000_000n;
// Test tokens have the empty token name on the devnet
const pools: TestPool[] = [
  { token: { policyId: "a1".repeat(28), tokenName: "" }, ada: 5_588_746n * ADA, amount: 16_100_000n * ADA, fee: 30n, feeSharing: 1666n },
  { token: { policyId: "b2".repeat(28), tokenName: "" }, ada: 3_194_033n * ADA, amount: 168_000_000n * ADA, fee: 30n, feeSharing: 3333n },
  { token: { policyId: "c3".repeat(28), tokenName: "" }, ada: 2_421_745n * ADA, amount: 309_175n * ADA, fee: 75n, feeSharing: 3666n },
  { token: { policyId: "d4".repeat(28), tokenName: "" }, ada: 2_213_945n * ADA, amount: 278_531n * ADA, fee: 30n, feeSharing: 1666n },
];

const MOCKS = ["../minswap/cli-common.js", "../minswap/network.js", "../minswap/test-tokens.js", "../minswap/devnet-traders.js"];
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  for (const m of MOCKS) vi.doUnmock(m);
  for (const f of readdirSync(dir)) rmSync(join(dir, f));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Runs the simulator with three traders, who have every token, and returns what it printed. */
async function simulate(w: World, ...args: string[]): Promise<string> {
  const traders = await Promise.all(
    [6, 7, 8].map(async (account) => {
      const address = await w.walletOf(account).address();
      for (let i = 0; i < 2; i++) {
        w.chain.seed({ address, assets: toAssets({ lovelace: 5_000n * ADA, ...Object.fromEntries(pools.map((p) => [p.token.policyId, 1_000n * ADA])) }) });
      }
      return { account, address: Address.toBech32(address) };
    }),
  );

  vi.doMock("../minswap/cli-common.js", async (original) => ({
    ...(await original<object>()),
    setupMinswap: async () => ({ network: "devnet", loaded: {}, d: w.d, networkId: 0, horizonMs: 300_000n, read: w.chain.read, walletFor: w.walletOf }),
  }));
  vi.doMock("../minswap/network.js", async (original) => ({ ...(await original<object>()), fetchReferenceScripts: async () => w.minswapRefs }));
  vi.doMock("../minswap/test-tokens.js", async (original) => ({
    ...(await original<object>()),
    loadLedger: () => ({ tokens: Object.fromEntries(pools.map((p, i) => [String(i), { policyId: p.token.policyId }])) }),
  }));
  vi.doMock("../minswap/devnet-traders.js", async (original) => ({ ...(await original<object>()), loadTraderRecord: () => ({ traders }) }));
  // Its records go to a temporary folder
  vi.doMock("node:fs", async (original) => {
    const fs = await original<typeof import("node:fs")>();
    const to = (path: unknown) => String(path).replace(/^.*\/deployed\/devnet\/simulator\//, `${dir}/`);
    return {
      ...fs,
      existsSync: (p: string) => fs.existsSync(to(p)),
      mkdirSync: (p: string, o: object) => fs.mkdirSync(to(p), o),
      writeFileSync: (p: string, x: string) => fs.writeFileSync(to(p), x),
      appendFileSync: (p: string, x: string) => fs.appendFileSync(to(p), x),
    };
  });
  const started = performance.now();
  const at = Number(w.chain.now);
  vi.spyOn(Date, "now").mockImplementation(() => at + Math.floor(performance.now() - started));
  const out: string[] = [];
  vi.spyOn(console, "log").mockImplementation((...x) => void out.push(x.join(" ")));

  const argv = process.argv;
  const signals = (["SIGINT", "SIGTERM"] as const).map((s) => [s, process.listeners(s)] as const);
  process.argv = ["node", "simulate.ts", "run", "--rate", "1200", "--batch-every", "0.2", "--seed", "t", ...args];
  try {
    vi.resetModules();
    // @ts-expect-error a program: it exports nothing
    await import("../minswap/simulate.ts");
  } finally {
    process.argv = argv;
    for (const [s, had] of signals) for (const l of process.listeners(s)) if (!had.includes(l as never)) process.off(s, l as never);
    vi.doUnmock("node:fs");
  }

  return out.join("\n");
}
const records = (ending: string) => readdirSync(dir).filter((f) => f.endsWith(ending)).map((f) => readFileSync(join(dir, f), "utf8")).join("");

it.skipIf(!parts)("trades one way, and fills the vault's orders on both pools", async () => {
  const w = await makeWorld(parts!, { pools: pools.slice(0, 2) });
  await w.rebalance([
    { type: "zap-in", pool: 0, amount: 200n * ADA },
    { type: "zap-in", pool: 1, amount: 100n * ADA },
  ]);
  const before = (await w.pools([0])).get(0)!.view.datum;
  const log = await simulate(w, "--orders", "12", "--trend", "down");
  expect(log).toMatch(/the price goes down/);
  expect(log).toMatch(/1 order\(s\) on another pool/);
  expect(log).toMatch(/errors +0/);
  // Mostly sells, and the price shows it
  const after = (await w.pools([0])).get(0)!.view.datum;
  expect(after.reserveA * before.reserveB).toBeLessThan(before.reserveA * after.reserveB);
  // All that the vault sent is back, and it can take it in
  const { collected } = await w.rebalance([]);
  expect(collected).toBe(2);
  expect(records(".jsonl")).toMatch(/"type":"stop"/);
  expect(JSON.parse(records("status.json"))).toMatchObject({ ordersPlaced: 12, priceStart: expect.any(Number) });
}, 120_000);

it.skipIf(!parts)("trades on several pools at once, next to a vault with four", async () => {
  const w = await makeWorld(parts!, { pools });
  await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 500n * ADA }, fee: ADA, minOut: 1n });
  expect((await w.settle()).fills).toHaveLength(1);
  // Pool 3 is one that the traders leave alone
  await w.rebalance([0, 1, 2, 3].map((pool) => ({ type: "zap-in" as const, pool, amount: 100n * ADA })));
  const prices = async () => [...(await w.pools()).values()].map((p) => Number(p.view.datum.reserveA) / Number(p.view.datum.reserveB));
  const before = await prices();

  const log = await simulate(w, "--token", "TKN0,TKN1,TKN2", "--orders", "24");
  expect(log).toMatch(/simulating on ADA\/TKN0, ADA\/TKN1, ADA\/TKN2/);
  expect(log).toMatch(/1 order\(s\) on another pool/);
  expect(log).toMatch(/errors +0/);
  const status = JSON.parse(records("status.json")) as { ordersPlaced: number; pools: Record<string, { ordersPlaced: number; ordersFilled: number; ordersCancelled: number; batches: number }> };
  expect(Object.keys(status.pools)).toEqual(["TKN0", "TKN1", "TKN2"]);
  for (const p of Object.values(status.pools)) {
    expect(p.batches).toBeGreaterThan(0);
    expect(p.ordersFilled).toBeGreaterThan(0);
    expect(p.ordersFilled + p.ordersCancelled).toBe(p.ordersPlaced);
  }
  expect(Object.values(status.pools).reduce((n, p) => n + p.ordersPlaced, 0)).toBe(status.ordersPlaced);
  const after = await prices();
  expect(after.slice(0, 3).every((p, i) => p !== before[i])).toBe(true);

  // The vault can still value four pools, with its own liquidity in all of them
  expect((await w.rebalance([])).collected).toBe(4);
  await w.publishPrices();
  await w.settle(); // the emulator refuses what is too big for the devnet
}, 120_000);
