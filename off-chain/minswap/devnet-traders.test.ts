// Offline checks of the devnet trader distribution (spec/devnet-traders.md):
// fresh seeds, planning from a seed and a pool list, and the chain record. No network.
import { describe, expect, it } from "vitest";

import { loadPoolConfig, type PoolConfig, type PoolSpec } from "./devnet-pools.js";
import {
  adaPoolReserves,
  distributionTotals,
  GENESIS_ACCOUNTS,
  newSeed,
  planTraders,
  seededRandom,
  traderAccounts,
  traderRecord,
  unitsFor,
} from "./devnet-traders.js";
import { loadTokenConfig, type TokenConfig } from "./test-tokens.js";

const tokens: TokenConfig = {
  holderAccount: 3,
  validator: "tokens.mint",
  tokens: [0, 1, 2].map((index) => ({ index, label: `T${index}`, decimals: 6, initialSupply: 10n ** 15n })),
};

const side = (asset: "ada" | number, amount: bigint) => ({ asset, amount, fee: 30n });
const spec = (name: string, x: ReturnType<typeof side>, y: ReturnType<typeof side>): PoolSpec => ({
  name,
  sides: [x, y],
  createFee: 30n,
  feeSharing: undefined,
  allowDynamicFee: false,
  mirrors: { label: name, utxo: "u#0", lpName: "lp", reserves: ["0", "0"] },
});
// T0: 1 ADA = 2 units; T1: 1 ADA = 0.5 units (ADA second, as some mainnet pools); T2: pair pool only.
const pools: PoolConfig = {
  source: { network: "mainnet", fetchedAt: "x", snapshot: "x" },
  tokens: [],
  pools: [
    spec("ADA/T0", side("ada", 1_000_000_000_000n), side(0, 2_000_000_000_000n)),
    spec("T1/ADA", side(1, 500_000_000_000n), side("ada", 1_000_000_000_000n)),
    spec("T0/T2", side(0, 1_000_000n), side(2, 1_000_000n)),
  ],
};

describe("seeds", () => {
  it("draws a fresh seed each time", () => {
    const seeds = new Set(Array.from({ length: 50 }, newSeed));
    expect(seeds.size).toBe(50);
    for (const s of seeds) expect(s).toMatch(/^[0-9a-f]{16}$/);
  });
  it("repeats the generator for a seed and differs between seeds", () => {
    const a = seededRandom("one_seed");
    const b = seededRandom("one_seed");
    const c = seededRandom("two_seed");
    const xs = [a(), a(), a()];
    expect([b(), b(), b()]).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });
});

describe("pricing", () => {
  it("reads each token's ADA pool whichever side ADA is on, and skips pair pools", () => {
    const r = adaPoolReserves(pools);
    expect(r.get(0)).toEqual([1_000_000_000_000n, 2_000_000_000_000n]);
    expect(r.get(1)).toEqual([1_000_000_000_000n, 500_000_000_000n]);
    expect(r.has(2)).toBe(false);
  });
  it("converts whole ADA to units at the pool's price, never to zero", () => {
    expect(unitsFor(100n, [1_000_000_000_000n, 2_000_000_000_000n])).toBe(200_000_000n);
    expect(unitsFor(1n, [10n ** 15n, 1n])).toBe(1n);
  });
});

describe("accounts", () => {
  it("keeps the account after the liquidity provider for the protocol and makes the rest traders", () => {
    const a = traderAccounts(tokens);
    expect(a.protocolAccount).toBe(4);
    expect(a.traders).toEqual(Array.from({ length: GENESIS_ACCOUNTS - 5 }, (_, i) => i + 5));
  });
  it("refuses a protocol wallet on or before a deployment account, or no room for traders", () => {
    expect(() => traderAccounts(tokens, { protocolAccount: 1 })).toThrow(/batcher/);
    expect(() => traderAccounts(tokens, { protocolAccount: 3 })).toThrow(/liquidity/);
    expect(() => traderAccounts({ ...tokens, holderAccount: 6 }, { protocolAccount: 4 })).toThrow(/deployment/);
    expect(() => traderAccounts(tokens, { endAccount: 5 })).toThrow(/no trader accounts/);
  });
});

describe("planTraders", () => {
  const p = planTraders(pools, tokens, "fixture_a");

  it("plans every trader and never the protocol wallet", () => {
    expect(p.traders.map((t) => t.account)).toEqual(traderAccounts(tokens).traders);
    expect(p.traders.some((t) => t.account === p.protocolAccount)).toBe(false);
  });

  it("only hands out priced tokens, within the value range, at the pool price", () => {
    const r = adaPoolReserves(pools);
    for (const t of p.traders) {
      expect(t.holdings.length).toBeGreaterThan(0);
      for (const h of t.holdings) {
        expect([0, 1]).toContain(h.token);
        expect(h.adaValue >= 100n && h.adaValue <= 10_000n).toBe(true);
        expect(h.amount).toBe(unitsFor(h.adaValue, r.get(h.token)!));
      }
    }
  });

  it("repeats for a recorded seed and differs between fresh seeds", () => {
    expect(planTraders(pools, tokens, "fixture_a")).toEqual(p);
    const a = planTraders(pools, tokens, newSeed());
    const b = planTraders(pools, tokens, newSeed());
    expect(a.traders).not.toEqual(b.traders);
  });

  it("gives every trader a token even when the chance says none", () => {
    const g = planTraders(pools, tokens, "fixture_a", { rules: { holdChance: 1e-9, minAda: 100, maxAda: 100 } });
    for (const t of g.traders) expect(t.holdings.map((h) => h.token)).toEqual([0]);
  });

  it("refuses bad rules", () => {
    expect(() => planTraders(pools, tokens, "x", { rules: { holdChance: 0, minAda: 1, maxAda: 2 } })).toThrow(/holdChance/);
    expect(() => planTraders(pools, tokens, "x", { rules: { holdChance: 0.5, minAda: 5, maxAda: 2 } })).toThrow(/minAda/);
  });

  it("totals the holdings and records the seed with every holding", () => {
    const total = p.traders.flatMap((t) => t.holdings).filter((h) => h.token === 0).reduce((s, h) => s + h.amount, 0n);
    expect(distributionTotals(p).get(0)).toBe(total);

    const addrs = new Map(p.traders.map((t) => [t.account, `addr_${t.account}`]));
    const r = traderRecord(p, (i) => `T${i}`, { protocol: "addr_4", from: { account: 3, address: "addr_3" }, traders: addrs }, "ab".repeat(32), "t");
    expect(r.seed).toBe("fixture_a");
    expect(r.protocol).toEqual({ account: 4, address: "addr_4" });
    const back = JSON.parse(JSON.stringify(r)) as typeof r;
    expect(back.traders.map((t) => t.holdings.map((h) => [h.token, BigInt(h.amount)]))).toEqual(
      p.traders.map((t) => t.holdings.map((h) => [h.token, h.amount])),
    );
  });
});

describe("with the committed pool and token lists", () => {
  it("prices every test token and fits within the supplies", () => {
    const tc = loadTokenConfig();
    const p = planTraders(loadPoolConfig()!, tc, newSeed());
    const held = new Set(p.traders.flatMap((t) => t.holdings.map((h) => h.token)));
    expect(p.traders.length).toBe(15);
    for (const [i, q] of distributionTotals(p)) {
      expect(q).toBeLessThan(tc.tokens.find((t) => t.index === i)!.initialSupply / 100n);
    }
    expect(held.size).toBeGreaterThan(0);
  });
});
