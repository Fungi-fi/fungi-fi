// What each of the three vaults starts with, and whether the largest, with seven pools,
// still fits in a transaction: the emulator has the limits of the network.
import { describe, expect, it } from "vitest";

import { unitOf } from "../minswap/pool.js";
import { defaultParams, MAX_POOLS } from "./config.js";
import { makeWorld, worldParts, type TestPool } from "./fixture.js";
import { deriveVault } from "./scripts.js";
import { DEFAULT_VAULT, recordName, VAULT_IDS, VAULTS } from "./vaults.js";

const ADA = 1_000_000n;
const parts = worldParts();

describe("the plans", () => {
  it("leave the balanced vault as it was, and its record where it was", () => {
    expect(VAULTS[DEFAULT_VAULT]).toMatchObject({ maxWeight: 50, minBuffer: 10, maxSlippage: 1 });
    expect(VAULT_IDS.map(recordName)).toEqual(["vault-conservative.json", "vault.json", "vault-aggressive.json"]);
  });
  it("fit in a vault, and never risk more than 40% of it on small stakes", () => {
    for (const { devnet, stakes } of Object.values(VAULTS)) {
      const labels = [...devnet.pools, ...devnet.stakes];
      expect(new Set(labels).size).toBe(labels.length);
      expect(labels.length).toBeLessThanOrEqual(MAX_POOLS);
      expect(devnet.stakes.length).toBeLessThanOrEqual(stakes?.atMost ?? 0);
      expect((stakes?.atMost ?? 0) * (stakes?.maxWeight ?? 0)).toBeLessThanOrEqual(40);
    }
  });
});

/** Two like the devnet's established tokens, and five like its small stakes. */
const seven: TestPool[] = ([
  [5_280_610n, 17_049_933n, 30n], [3_193_983n, 168_140_191n, 30n], [1_946_922n, 733n, 100n], [1_390_020n, 403_738n, 100n],
  [1_370_897n, 7_973_032n, 80n], [1_242_262n, 1_108_603n, 100n], [505_123n, 18_752_977n, 50n],
] as const).map(([ada, amount, fee], i) => ({
  token: { policyId: `${i + 1}a`.repeat(28), tokenName: "" }, ada: ada * ADA, amount: amount * ADA, fee, feeSharing: 1666n,
}));

describe.skipIf(!parts)("the aggressive vault", () => {
  const world = async (seedAda: bigint) => {
    // Derived again in makeWorld: only the limits are taken from here
    const scripts = deriveVault(parts!.project, `${"11".repeat(32)}#0`, 0);
    const probe = await makeWorld(parts!, { pools: seven.slice(0, 1) });
    const p = defaultParams({ scripts, d: probe.d, treasury: await probe.manager.address(), pools: seven.slice(0, 2).map((x) => x.token), stakes: seven.slice(2).map((x) => x.token), vault: "aggressive" });
    const w = await makeWorld(parts!, { pools: seven, seedAda, params: { minBuffer: p.minBuffer, maxSlippage: p.maxSlippage } });
    const { pools } = (await w.state()).params.datum;
    await w.updateParams({ pools: pools.map((x, i) => ({ ...x, maxWeight: p.pools[i]!.maxWeight })) });
    return w;
  };

  it("refuses small stakes that another vault doesn't have, or too many", async () => {
    const w = await makeWorld(parts!);
    const of = { scripts: w.scripts, d: w.d, treasury: await w.manager.address(), pools: [] };
    const tokens = seven.map((x) => x.token);
    expect(() => defaultParams({ ...of, stakes: tokens.slice(0, 1) })).toThrow(/Balanced vault can have 0 small stakes/);
    expect(() => defaultParams({ ...of, stakes: tokens.slice(0, 6), vault: "aggressive" })).toThrow(/can have 5/);
    expect(defaultParams({ ...of, pools: tokens.slice(0, 1), stakes: tokens.slice(1, 2), vault: "aggressive" }).pools.map((p) => p.maxWeight)).toEqual([{ num: 30n, den: 100n }, { num: 8n, den: 100n }]);
  }, 60_000);

  it("enters all seven pools, values them, and gets out again", async () => {
    const w = await world(3_000n * ADA);
    const amounts = [750n, 750n, 235n, 235n, 235n, 235n, 235n];
    await w.rebalance(amounts.map((x, pool) => ({ type: "zap-in" as const, pool, amount: x * ADA - 5n * ADA })));
    await w.batch(w.batcher);
    expect((await w.rebalance([])).collected).toBe(7);
    await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 100n * ADA }, fee: ADA, minOut: 1n });
    await w.publishPrices();
    expect((await w.settle()).fills).toHaveLength(1);
    const { vault, params } = await w.state();
    await w.rebalance(params.datum.pools.map((p, pool) => ({ type: "zap-out" as const, pool, amount: vault.value[unitOf(p.lpAsset)]! })));
    await w.batch(w.batcher);
    expect((await w.rebalance([])).collected).toBe(7);
  }, 120_000);
});
