import { describe, expect, it } from "vitest";

import type { Pool } from "./quote.js";
import { bigPool, NOW, vaultOf } from "./test-fixtures.js";
import {
  allReturned,
  fairValue,
  isNearOracle,
  minLpFloor,
  minZapOutFloor,
  previewDeposit,
  previewWithdraw,
  pricePools,
  readBook,
  toLovelace,
  toShares,
  unrealisedFee,
  valueVault,
  type UserOrder,
  type VaultState,
} from "./vault.js";

const ADA = 1_000_000n;
const pct = (n: bigint) => ({ num: n, den: 100n });
const pools = new Map<string, Pool>([bigPool("01"), bigPool("02")].map((p) => [p.poolId, p]));
const LP0 = bigPool("01").lpUnit;
const TOKEN0 = bigPool("01").assetB;
const value = (v: VaultState) => valueVault(v, pricePools(v, pools, NOW));

describe("the vault's maths", () => {
  // Made with off-chain/vault/math.ts, which the contract's tests check
  const pool = { reserveA: 5_280_610_841_393n, reserveB: 17_049_933_855_230n, totalLiquidity: 9_488_662_118_000n };
  const spot = { num: pool.reserveA, den: pool.reserveB };
  const other = { num: 313n, den: 1_000n };

  it.each([
    [1n, spot, 1n, 1n, 2n],
    [1n, other, 1n, 1n, 2n],
    [5_000_000n, spot, 5_565_179n, 4_447_296n, 5_509_528n],
    [5_000_000n, other, 5_594_620n, 4_423_893n, 5_538_675n],
    [30_000_000_000n, spot, 33_391_077_324n, 26_683_775_171n, 33_057_166_551n],
    [30_000_000_000n, other, 33_567_721_845n, 26_543_356_267n, 33_232_044_627n],
  ])("is the one of off-chain, for %s", (x, price, fair, minLp, minOut) => {
    expect(fairValue(x, pool, price)).toBe(fair);
    expect(minLpFloor(x, pool, price, pct(1n))).toBe(minLp);
    expect(minZapOutFloor(x, pool, price, pct(1n))).toBe(minOut);
  });

  it("agrees on the price, the fee and the shares", () => {
    expect(isNearOracle(pool, other, pct(2n))).toBe(true);
    expect(isNearOracle(pool, other, pct(1n))).toBe(false);
    expect(unrealisedFee(39_940_066n, 39_568_185n, pct(10n))).toBe(37_189n);
    expect(unrealisedFee(1n, 2n, pct(10n))).toBe(0n);
    expect(toShares(100n * ADA, 1_005_777_164n, 1_000n * ADA)).toBe(99_425_601n);
    expect(toLovelace(980n * ADA, 1_005_777_164n, 1_000n * ADA)).toBe(985_661_620n);
  });
});

describe("pricePools", () => {
  const stale = (over: Parameters<typeof vaultOf>[0]) => pricePools(vaultOf(over), pools, NOW).get(0)!.stale;
  const spot = { num: bigPool("01").reserveA, den: bigPool("01").reserveB };

  it("uses the oracle's price only if the vault would", () => {
    expect(stale({})).toBeUndefined();
    expect(stale({ prices: new Map() })).toMatch(/no price feed/);
    expect(stale({ prices: new Map([[0, { ...spot, timestamp: NOW - 3_500_000n }]]) })).toMatch(/58 min old/);
    expect(stale({ prices: new Map([[0, { num: spot.num * 103n, den: spot.den * 100n, timestamp: NOW }]]) })).toMatch(/too far/);
  });
  it("then works with the pool's own", () => {
    const p = pricePools(vaultOf({ prices: new Map() }), pools, NOW).get(0)!;
    expect(p.price).toEqual(spot);
  });
});

describe("valueVault", () => {
  it("counts ADA, LP tokens and what is left of the other asset, less the fee that is due", () => {
    const v = vaultOf({ value: { lovelace: 100n * ADA, [LP0]: 5_000_000n, [TOKEN0]: 1_000_000n }, datum: { cost: 5_000_000n } });
    const w = value(v);
    expect(w.holdings.map((h) => [h.kind, h.value])).toEqual([["lp", 5_565_179n], ["token", 309_714n]]);
    expect(w.invested).toBe(5_874_893n);
    expect(w.nav).toBe(100n * ADA + 5_874_893n - 87_490n); // 10% of the 874,893 earned, rounded up
  });
  it("refuses what `settle` couldn't value", () => {
    expect(() => value(vaultOf({ value: { lovelace: ADA, ["99".repeat(28)]: 1n } }))).toThrow(/no pool in its params lists/);
    expect(() => valueVault(vaultOf({ value: { lovelace: ADA, [LP0]: 1n } }), new Map())).toThrow(/isn't on chain/);
  });
});

describe("allReturned", () => {
  const sent = { lovelace: 204n * ADA };
  const pending = [{ sent, minReturn: { [LP0]: 100n } }, { sent, minReturn: { [LP0]: 200n } }];
  const back = (...values: Record<string, bigint>[]) =>
    allReturned(vaultOf({ datum: { pending }, returns: values.map((x, i) => ({ ref: `r#${i}`, value: x })) }));

  it("needs one return for each order, in any order", () => {
    expect(back({ lovelace: 2n * ADA, [LP0]: 250n })).toBe(false);
    expect(back({ lovelace: 2n * ADA, [LP0]: 250n }, { lovelace: 2n * ADA, [LP0]: 150n })).toBe(true);
    expect(back({ lovelace: 2n * ADA, [LP0]: 150n }, { lovelace: 2n * ADA, [LP0]: 150n })).toBe(false);
  });
  it("takes a refund, less the order's fee", () => {
    expect(back({ lovelace: 200n * ADA }, { lovelace: 2n * ADA, [LP0]: 200n })).toBe(true);
    expect(back({ lovelace: 199n * ADA }, { lovelace: 2n * ADA, [LP0]: 200n })).toBe(false);
  });
  it("doesn't take what the vault couldn't hold", () => {
    expect(back({ lovelace: 2n * ADA, [LP0]: 250n, ["99".repeat(28)]: 1n }, { lovelace: 2n * ADA, [LP0]: 150n })).toBe(false);
  });
});

describe("readBook", () => {
  const share = vaultOf().shareToken;
  const deposit = (ref: string, lovelace: bigint, over: Partial<UserOrder> = {}): UserOrder => ({
    ref, value: { lovelace: lovelace + 3n * ADA }, action: { type: "deposit", lovelace }, fee: ADA, minOut: 1n, ...over,
  });
  const withdraw = (ref: string, shares: bigint, over: Partial<UserOrder> = {}): UserOrder => ({
    ref, value: { lovelace: 3n * ADA, [share]: shares }, action: { type: "withdraw", shares }, fee: ADA, minOut: 1n, ...over,
  });
  const book = (orders: UserOrder[], over: Parameters<typeof vaultOf>[0] = {}) => {
    const v = vaultOf({ value: { lovelace: 100n * ADA }, ...over, orders });
    return readBook(v, value(v));
  };

  it("fills in the ledger's order while there's enough ADA", () => {
    const b = book([withdraw("bb#1", 60n * ADA), withdraw("bb#0", 50n * ADA), deposit("cc#0", 30n * ADA), withdraw("aa#10", 10n * ADA)]);
    expect(b.fillable.map((x) => [x.order.ref, x.lovelace])).toEqual([["aa#10", -10n * ADA], ["bb#0", -50n * ADA], ["cc#0", 30n * ADA]]);
    expect(b.short.map((x) => [x.order.ref, x.lovelace])).toEqual([["bb#1", -60n * ADA]]);
    expect(b.cashAfter).toBe(70n * ADA);
  });
  it("leaves out what `settle` would", () => {
    const why = (o: UserOrder, over = {}) => book([o], over).skipped[0]?.why;
    expect(why(deposit("a#0", 5n * ADA, { minOut: 6n * ADA }))).toMatch(/fewer shares/);
    expect(why(deposit("a#0", 5n * ADA, { value: { lovelace: 5n * ADA } }))).toMatch(/less than what it deposits/);
    expect(why(deposit("a#0", 5n * ADA, { value: { lovelace: 9n * ADA, ["99".repeat(28)]: 1n } }))).toMatch(/other tokens/);
    expect(why(deposit("a#0", 5n * ADA), { params: { paused: true } })).toMatch(/paused/);
    expect(why(withdraw("a#0", 5n * ADA, { value: { lovelace: 3n * ADA } }))).toMatch(/fewer shares than it withdraws/);
    expect(why(withdraw("a#0", 5n * ADA), { params: { paused: true } })).toBeUndefined();
  });
});

describe("previews", () => {
  const v = vaultOf({ value: { lovelace: 100n * ADA, [LP0]: 90_000_000n }, datum: { totalShares: 200n * ADA, cost: 90n * ADA } });
  it("a deposit buys at the NAV, and never lowers the price of a share", () => {
    const w = value(v);
    const p = previewDeposit(v, w, 33n * ADA);
    expect(p.shares).toBe((33n * ADA * 200n * ADA) / w.nav);
    expect((w.nav + 33n * ADA) * 200n * ADA).toBeGreaterThanOrEqual(w.nav * (200n * ADA + p.shares));
    expect(() => previewDeposit(v, w, 0n)).toThrow(/positive/);
  });
  it("a withdrawal is paid at the NAV, and says whether liquidity has to be sold", () => {
    expect(previewWithdraw(v, value(v), 50n * ADA)).toMatchObject({ needsSale: false, lovelace: (50n * value(v).nav) / 200n });
    expect(previewWithdraw(v, value(v), 100n * ADA).needsSale).toBe(true);
    expect(() => previewWithdraw(v, value(v), 201n * ADA)).toThrow();
  });
});
