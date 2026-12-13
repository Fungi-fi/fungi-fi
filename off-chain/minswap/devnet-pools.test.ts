// Offline checks of the devnet pool list (spec/devnet-pools.md): generating it
// from a snapshot, reading it back, and planning it against a chain. No network.
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { CalibratedPool, Calibration } from "./calibration.js";
import type { PoolDatum } from "./data.js";
import {
  appendTokens,
  creationNeeds,
  formatPoolConfig,
  generatePoolConfig,
  impliedAmount,
  loadPoolConfig,
  parsePoolConfig,
  planDevnetPool,
  POOL_CONFIG,
  poolActions,
  settingsMatch,
  supplyFor,
  type PoolSpec,
} from "./devnet-pools.js";
import { MIN_POOL_ADA } from "./pool.js";
import { loadTokenConfig, parseTokenConfig, TOKEN_CONFIG, type DevnetToken, type TokenConfig } from "./test-tokens.js";

// Generic assets: policy ids of one repeated byte.
const asset = (byte: string, nameHex: string) => ({ policyId: byte.repeat(28), tokenName: nameHex });
const ADA = { policyId: "", tokenName: "" };
const ONE = asset("aa", "4f4e45");
const TWO = asset("bb", "54574f");
const THREE = asset("cc", "5448524545");

const pool = (label: string, a: typeof ADA, b: typeof ADA, ra: string, rb: string, over: Partial<CalibratedPool> = {}): CalibratedPool => ({
  label,
  lpName: `${label}-lp`,
  utxo: `${label}-utxo#1`,
  assetA: a,
  assetB: b,
  feeA: "30",
  feeB: "30",
  feeSharing: "1666",
  allowDynamicFee: false,
  reserveA: ra,
  reserveB: rb,
  totalLiquidity: "1",
  protocolBalanceA: "0",
  protocolBalanceB: "0",
  ...over,
});

// ADA/ONE: 2 lovelace per ONE. ADA/TWO: 0.25. ADA/THREE: 1.
const adaOne = pool("ADA/ONE", ADA, ONE, "2000000000000", "1000000000000", { feeB: "100", feeSharing: "3333" });
const adaTwo = pool("ADA/TWO", ADA, TWO, "1000000000000", "4000000000000");
const adaThree = pool("ADA/THREE", ADA, THREE, "500000000000", "500000000000", { feeSharing: null });
// ONE/THREE: 100,000 ONE is worth 200,000 THREE by the ADA pools; mainnet holds 210,000 (5% off).
const oneThree = pool("ONE/THREE", ONE, THREE, "100000000000", "210000000000", { feeA: "30", feeB: "100" });

const snapshot = {
  network: "mainnet",
  fetchedAt: "2026-12-12T00:00:00.000Z",
  pools: { sampled: [adaOne, adaTwo, adaThree], sampledPairs: [oneThree] },
} as unknown as Calibration;

const supply = 10n ** 15n;
const twoTokens: TokenConfig = {
  holderAccount: 3,
  validator: "tokens.mint",
  tokens: [
    { index: 0, label: "TKN0", decimals: 6, initialSupply: supply },
    { index: 1, label: "TKN1", decimals: 6, initialSupply: supply },
  ],
};

describe("generating the pool list from a snapshot", () => {
  const g = generatePoolConfig(snapshot, twoTokens, "calibration/mainnet.json");

  it("token n copies the n-th sampled ADA pool's token; a token past the list is added", () => {
    expect(g.config.tokens.map((t) => [t.index, t.mirrors.label, t.mirrors.policyId])).toEqual([
      [0, "ONE", ONE.policyId],
      [1, "TWO", TWO.policyId],
      [2, "THREE", THREE.policyId],
    ]);
    expect(g.added).toEqual([{ index: 2, label: "TKN2", decimals: 6, initialSupply: supply }]);
    expect(g.tokenConfig.tokens.map((t) => t.index)).toEqual([0, 1, 2]);
  });

  it("ADA pools copy mainnet's reserves and fees, created at the ADA side's fee", () => {
    const [p0, , p2] = g.config.pools;
    expect(p0).toMatchObject({ name: "ADA/TKN0", createFee: 30n, feeSharing: 3333n, allowDynamicFee: false });
    expect(p0!.sides).toEqual([
      { asset: "ada", amount: 2_000_000_000_000n, fee: 30n },
      { asset: 0, amount: 1_000_000_000_000n, fee: 100n },
    ]);
    expect(p2!.feeSharing).toBeUndefined();
  });

  it("a pool without ADA keeps its first side and prices the second from the two ADA pools", () => {
    const p = g.config.pools[3]!;
    expect(p.name).toBe("TKN0/TKN2");
    expect(p.sides).toEqual([
      { asset: 0, amount: 100_000_000_000n, fee: 30n },
      { asset: 2, amount: 200_000_000_000n, fee: 100n },
    ]);
    expect(impliedAmount(100_000_000_000n, adaOne, adaThree)).toBe(200_000_000_000n);
    expect(p.mirrors.note).toContain("5.00% off");
  });

  it("totals each token across its pools", () => {
    expect(g.need.get(0)).toBe(1_100_000_000_000n);
    expect(g.need.get(2)).toBe(700_000_000_000n);
  });

  it("reads back what it writes", () => {
    expect(parsePoolConfig(JSON.parse(formatPoolConfig(g.config)))).toEqual(g.config);
  });

  it("refuses pools that need more of a token than its supply", () => {
    const small = { ...twoTokens, tokens: [{ ...twoTokens.tokens[0]!, initialSupply: 1000n }, twoTokens.tokens[1]!] };
    expect(() => generatePoolConfig(snapshot, small, "x")).toThrow(/more than its supply/);
  });

  it("refuses a pair whose token has no ADA pool in the snapshot", () => {
    const c = { ...snapshot, pools: { sampled: [adaOne, adaTwo], sampledPairs: [oneThree] } } as unknown as Calibration;
    expect(() => generatePoolConfig(c, twoTokens, "x")).toThrow(/no ADA pool/);
  });

  it("gives an added token ten times what the pools need, and at least 10^15", () => {
    expect(supplyFor(1n)).toBe(supply);
    expect(supplyFor(100_000_000_000_000n)).toBe(supply);
    expect(supplyFor(200_000_000_000_000n)).toBe(10n ** 16n);
  });
});

describe("reading the pool list", () => {
  const good = {
    source: { network: "mainnet", fetchedAt: "t", snapshot: "s" },
    tokens: [{ index: 0, mirrors: { label: "ONE", policyId: ONE.policyId, tokenName: ONE.tokenName } }],
    pools: [
      {
        name: "ADA/TKN0",
        sides: [
          { asset: "ada", amount: "1000", fee: 30 },
          { asset: 0, amount: "2000", fee: 30 },
        ],
        createFee: 30,
        feeSharing: 1666,
        allowDynamicFee: false,
        mirrors: { label: "ADA/ONE", utxo: "u#1", lpName: "lp", reserves: ["1000", "2000"] },
      },
    ],
  };
  const withPool = (f: (p: (typeof good.pools)[0]) => void) => {
    const c = structuredClone(good);
    f(c.pools[0]!);
    return c;
  };

  it("accepts a well-formed list", () => {
    expect(parsePoolConfig(good).pools[0]!.sides[1]).toEqual({ asset: 0, amount: 2000n, fee: 30n });
  });

  it.each([
    ["a fee under 5", (p: (typeof good.pools)[0]) => (p.sides[0]!.fee = 4), /fee must be/],
    ["a protocol cut under 1666", (p: (typeof good.pools)[0]) => (p.feeSharing = 1000), /feeSharing must be/],
    ["a token not listed", (p: (typeof good.pools)[0]) => (p.sides[1]!.asset = 7), /token index listed/],
    ["a zero amount", (p: (typeof good.pools)[0]) => (p.sides[1]!.amount = "0"), /positive whole number/],
    ["the same asset twice", (p: (typeof good.pools)[0]) => (p.sides[1]!.asset = "ada"), /same asset/],
  ])("rejects %s", (_, f, err) => {
    expect(() => parsePoolConfig(withPool(f))).toThrow(err);
  });

  it("rejects a pair listed twice, in either order", () => {
    const c = structuredClone(good);
    c.pools.push({ ...structuredClone(good.pools[0]!), name: "again", sides: [good.pools[0]!.sides[1]!, good.pools[0]!.sides[0]!] });
    expect(() => parsePoolConfig(c)).toThrow(/listed twice/);
  });
});

describe("planning against a chain", () => {
  // Token 0's policy sorts after token 1's, so a TKN0/TKN1 pool is the other way round on chain.
  const tok = (index: number, byte: string) => ({ index, label: `TKN${index}`, decimals: 6, initialSupply: supply, policyId: byte.repeat(28), unit: byte.repeat(28) }) as DevnetToken;
  const tokens = [tok(0, "ff"), tok(1, "11")];
  const batching = "00".repeat(28);
  const spec: PoolSpec = {
    name: "TKN0/TKN1",
    sides: [
      { asset: 0, amount: 5000n, fee: 30n },
      { asset: 1, amount: 9000n, fee: 100n },
    ],
    createFee: 30n,
    feeSharing: 1666n,
    allowDynamicFee: false,
    mirrors: { label: "ONE/TWO", utxo: "u#1", lpName: "lp", reserves: ["5000", "9000"] },
  };

  it("creates with equal fees and no protocol cut, and each target fee follows its asset", () => {
    const p = planDevnetPool(spec, tokens, batching);
    expect(p.plan.assetA.policyId).toBe("11".repeat(28));
    expect([p.plan.amountA, p.plan.amountB]).toEqual([9000n, 5000n]);
    expect(p.plan.datum).toMatchObject({ baseFeeANumerator: 30n, baseFeeBNumerator: 30n, feeSharingNumerator: undefined, allowDynamicFee: false });
    expect(p.target).toEqual({ feeA: 100n, feeB: 30n, feeSharing: 1666n, allowDynamicFee: false });
  });

  it("a missing pool is created, then given its fees", () => {
    const p = planDevnetPool(spec, tokens, batching);
    expect(poolActions(undefined, p)).toEqual({ create: true, updateFee: true, dynamicFee: false });
  });

  it("a pool already set up needs nothing; one with other fees needs UpdatePoolFee", () => {
    const p = planDevnetPool(spec, tokens, batching);
    const done: PoolDatum = { ...p.plan.datum, baseFeeANumerator: 100n, baseFeeBNumerator: 30n, feeSharingNumerator: 1666n };
    expect(poolActions(done, p)).toEqual({ create: false, updateFee: false, dynamicFee: false });
    expect(settingsMatch(done, p.target)).toBe(true);
    expect(poolActions(p.plan.datum, p)).toEqual({ create: false, updateFee: true, dynamicFee: false });
    expect(poolActions({ ...done, allowDynamicFee: true }, p)).toMatchObject({ dynamicFee: true });
  });

  it("creating takes the reserves plus 4.5 ADA per pool", () => {
    const ada: PoolSpec = { ...spec, name: "ADA/TKN0", sides: [{ asset: "ada", amount: 7_000_000n, fee: 30n }, spec.sides[0]] };
    const needs = creationNeeds([planDevnetPool(spec, tokens, batching), planDevnetPool(ada, tokens, batching)]);
    expect(needs.lovelace).toBe(2n * MIN_POOL_ADA + 7_000_000n);
    expect(needs.units.get("ff".repeat(28))).toBe(10_000n);
    expect(needs.units.get("11".repeat(28))).toBe(9000n);
  });
});

describe("adding tokens to devnet-tokens.json", () => {
  it("appends one token per line and keeps every other field", () => {
    const raw = readFileSync(TOKEN_CONFIG, "utf-8");
    const next = Math.max(...loadTokenConfig().tokens.map((t) => t.index)) + 1;
    const out = appendTokens(raw, [{ index: next, label: `TKN${next}`, decimals: 6, initialSupply: supply }]);
    const before = JSON.parse(raw) as Record<string, unknown> & { tokens: unknown[] };
    const after = JSON.parse(out) as typeof before;
    expect(after.holderRole).toBe(before.holderRole);
    expect(after.tokens).toHaveLength(before.tokens.length + 1);
    expect(out).toContain(`    { "index": ${next}, "label": "TKN${next}", "decimals": 6, "initialSupply": "1000000000000000" }`);
    expect(parseTokenConfig(after).tokens.at(-1)).toEqual({ index: next, label: `TKN${next}`, decimals: 6, initialSupply: supply });
    // the existing file is already in this form
    expect(appendTokens(raw, [])).toBe(raw);
  });
});

describe.skipIf(!existsSync(POOL_CONFIG))("the committed pool list", () => {
  it("parses, and every token it uses is in devnet-tokens.json with enough supply", () => {
    const c = loadPoolConfig()!;
    const tokens = loadTokenConfig();
    const need = new Map<number, bigint>();
    for (const p of c.pools) for (const s of p.sides) if (s.asset !== "ada") need.set(s.asset, (need.get(s.asset) ?? 0n) + s.amount);
    for (const [i, n] of need) {
      const t = tokens.tokens.find((x) => x.index === i);
      expect(t, `token ${i}`).toBeDefined();
      expect(n <= t!.initialSupply, `token ${i} supply`).toBe(true);
    }
  });
});
