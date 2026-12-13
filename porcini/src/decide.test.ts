import { describe, expect, it } from "vitest";

import { decide, DEFAULT_DECISION_SETTINGS, largestZapOut, type DecisionInput } from "./decide.js";
import type { Pool } from "./quote.js";
import { bigPool, NOW, vaultOf } from "./test-fixtures.js";
import { fairValue, minZapOutFloor, pricePools, type UserOrder } from "./vault.js";
import type { YieldResult } from "./yield.js";

const ADA = 1_000_000n;
const DAY = 86_400_000;
const [P0, P1] = [bigPool("01"), bigPool("02")];
const S = DEFAULT_DECISION_SETTINGS;

const yieldOf = (latest: Pool, netApy: number, elapsedMs: number): YieldResult => ({
  ok: true,
  yield: {
    poolId: latest.poolId, from: "", to: "", elapsedMs, growth: 0, feeApy: netApy, priceChange: 0, impermanentLoss: 0, ilApy: 0, netApy,
    tvlA: 2n * latest.reserveA, latest,
  },
});
/** Decides for yields over a day, and over a week if they're given (not known otherwise). */
function run(over: Parameters<typeof vaultOf>[0], day: number[] = [0, 0], week?: number[], extra: Pool[] = [], pools: Pool[] = [P0, P1]) {
  const input: DecisionInput = {
    vault: vaultOf(over),
    pools: new Map([...pools, ...extra].map((p) => [p.poolId, p])),
    yields: [...pools.map((p, i) => yieldOf(p, day[i]!, DAY)), ...extra.map((p) => yieldOf(p, 5, DAY))],
    exitYields: pools.map((p, i) => yieldOf(p, week ? week[i]! : day[i]!, week ? 7 * DAY : DAY)),
    now: NOW,
  };
  return decide(input);
}
const share = vaultOf().shareToken;
const withdraw = (shares: bigint): UserOrder => ({
  ref: "aa#0", value: { lovelace: 3n * ADA, [share]: shares }, action: { type: "withdraw", shares }, fee: ADA, minOut: 1n,
});
const deposit = (lovelace: bigint): UserOrder => ({
  ref: "ab#0", value: { lovelace: lovelace + 3n * ADA }, action: { type: "deposit", lovelace }, fee: ADA, minOut: 1n,
});
/** LP worth this much ADA, in either pool. */
const lpFor = (ada: bigint) => (ada * ADA * P0.totalLiquidity) / (2n * P0.reserveA);

describe("orders in flight come first", () => {
  const pending = [{ sent: { lovelace: 204n * ADA }, minReturn: { [P0.lpUnit]: 100n } }];
  const orders = [deposit(50n * ADA)];
  it("waits, even with users waiting", () => {
    expect(run({ orders, datum: { pending } }, [1, 1])).toMatchObject({ action: "wait", trades: [] });
  });
  it("cancels what nobody filled", () => {
    expect(run({ datum: { pending, lastActivity: NOW - 601_000n } }).action).toBe("cancel");
  });
  it("collects once all are back, with a price to pay the fee", () => {
    const returns = [{ ref: "cc#0", value: { lovelace: 2n * ADA, [P0.lpUnit]: 120n } }];
    expect(run({ datum: { pending, lastActivity: 0n }, returns, prices: new Map() })).toMatchObject({ action: "collect", stalePrices: [{ pool: 0 }] });
  });
});

describe("users' orders", () => {
  it("are settled before anything is invested", () => {
    expect(run({ orders: [deposit(50n * ADA)] }, [1, 1])).toMatchObject({ action: "settle", reason: "1 user order(s) to fill" });
  });
  it("are paid by selling liquidity, from the pool that earns least", () => {
    const value = { lovelace: 1_000n * ADA, [P0.lpUnit]: lpFor(20_000n), [P1.lpUnit]: lpFor(20_000n) };
    const d = run({ value, orders: [withdraw(9_000n * ADA)], datum: { totalShares: 41_000n * ADA, cost: 40_000n * ADA } }, [0.4, 0.2]);
    expect(d).toMatchObject({ action: "raise-cash", trades: [{ type: "zap-out", pool: 1 }] });
    // What's missing, and not much more
    const out = d.trades[0]!.expected;
    expect(out).toBeGreaterThan(8_000n * ADA);
    expect(out).toBeLessThan(8_300n * ADA);
  });
  it("don't take the ADA that the next order needs: liquidity is sold first", () => {
    // `settle` could pay this one and leave 6 ADA, and then nothing could ever be sold
    const value = { lovelace: 1_000n * ADA, [P0.lpUnit]: lpFor(1_000n) };
    const at = { value, datum: { totalShares: 2_000n * ADA, cost: 1_000n * ADA } };
    expect(run({ ...at, orders: [withdraw(994n * ADA)] }).action).toBe("raise-cash");
    expect(run({ ...at, orders: [withdraw(900n * ADA)] }).action).toBe("settle");
    // With nothing to sell, there's nothing to keep it for
    expect(run({ value: { lovelace: 1_000n * ADA }, orders: [withdraw(994n * ADA)] }).action).toBe("settle");
  });
  it("say so when the vault can't pay or sell", () => {
    const d = run({ value: { lovelace: 6n * ADA, [P0.lpUnit]: lpFor(100n) }, orders: [withdraw(50n * ADA)], datum: { totalShares: 106n * ADA, cost: 100n * ADA } });
    expect(d.action).toBe("hold");
    expect(d.notes.join()).toMatch(/can't carry an order/);
  });
});

describe("investing", () => {
  it("keeps the vault's buffer, which is more than Porcini's own", () => {
    const d = run({ value: { lovelace: 100_000n * ADA } }, [0.5, 0.6]);
    expect(d.action).toBe("send");
    expect(d.trades.map((t) => [t.type, t.pool, t.amount])).toEqual([["zap-in", 0, 30_000n * ADA], ["zap-in", 1, 30_000n * ADA]]);
    const tight = run({ value: { lovelace: 100_000n * ADA }, params: { minBuffer: { num: 60n, den: 100n } } }, [0.5, 0.6]);
    const spent = tight.trades.reduce((t, x) => t + x.amount + 4n * ADA, 0n);
    expect(spent).toBeLessThanOrEqual(40_000n * ADA);
    expect(spent).toBeGreaterThan(39_000n * ADA);
  });
  it("only uses the vault's pools, up to their own weight, if they're active", () => {
    const base = vaultOf().params.pools;
    const d = run(
      { params: { pools: [{ ...base[0]!, maxWeight: { num: 5n, den: 100n } }, { ...base[1]!, active: false }] } },
      [0.9, 0.9],
      undefined,
      [bigPool("03")],
    );
    expect(d.trades.map((t) => [t.pool, t.amount])).toEqual([[0, 5_000n * ADA]]);
    expect(d.notes.join()).toMatch(/pool 1: no deposit, it isn't active/);
  });
  it("asks for the prices that it needs", () => {
    expect(run({ prices: new Map() }, [0.9, 0]).stalePrices.map((p) => p.pool)).toEqual([0]);
  });
  it("wants a fresh price for a trade, though the vault would still take the old one", () => {
    /** The oracle's price over the pool's, in 1/1000. */
    const oracle = (over: bigint) => new Map([[0, { num: P0.reserveA * (1_000n + over), den: P0.reserveB * 1_000n, timestamp: NOW }], [1, { num: P1.reserveA, den: P1.reserveB, timestamp: NOW }]]);
    expect(run({ prices: oracle(2n) }, [0.9, 0])).toMatchObject({ action: "send", stalePrices: [] });
    expect(run({ prices: oracle(15n) }, [0.9, 0])).toMatchObject({ action: "send", stalePrices: [{ pool: 0, why: expect.stringMatching(/moved since/) }] });
    // The same to get out, which 1.5% under the oracle's price would have made impossible
    const at = { value: { lovelace: 70_000n * ADA, [P0.lpUnit]: lpFor(30_000n) }, datum: { totalShares: 100_000n * ADA, nav: 100_000n * ADA, cost: 30_000n * ADA } };
    expect(run({ ...at, prices: oracle(15n) }, [-0.9, 0], [-0.9, 0])).toMatchObject({ action: "send", trades: [{ type: "zap-out", amount: lpFor(30_000n) }], stalePrices: [{ pool: 0 }] });
    // `settle` is fine with it
    expect(run({ prices: oracle(15n), orders: [deposit(50n * ADA)], value: at.value, datum: at.datum })).toMatchObject({ action: "settle", stalePrices: [] });
  });

  it("stays out of a pool that it couldn't leave", () => {
    const dear = { ...P0, baseFeeANumerator: 100n, baseFeeBNumerator: 200n };
    const d = run({}, [3, 0], undefined, [], [dear, P1]);
    expect(d.trades).toEqual([]);
    expect(d.notes.join()).toMatch(/pool 0: no deposit, the vault's max_slippage/);
  });
  it("doesn't buy on a good day what it would sell on the week", () => {
    expect(run({}, [0.9, 0], [-0.2, 0]).trades).toEqual([]);
    expect(run({}, [0.9, 0], [0.3, 0]).trades).toHaveLength(1);
  });
});

describe("leaving", () => {
  const value = { lovelace: 70_000n * ADA, [P0.lpUnit]: lpFor(30_000n) };
  const at = { value, datum: { totalShares: 100_000n * ADA, nav: 100_000n * ADA, cost: 30_000n * ADA } };

  it("takes more than one bad day", () => {
    expect(run(at, [-0.9, 0]).trades).toEqual([]); // a week isn't known yet
    expect(run(at, [-0.9, 0], [0.05, 0]).trades).toEqual([]);
    expect(run(at, [-0.9, 0], [-0.9, 0])).toMatchObject({ action: "send", trades: [{ type: "zap-out", pool: 0, amount: lpFor(30_000n) }] });
  });
  it("moves to a pool that is clearly better, for a day and for the week", () => {
    expect(run(at, [0.02, 0.9], [0.02, 0.9])).toMatchObject({ action: "send", trades: [{ type: "zap-out", pool: 0 }] });
    expect(run(at, [0.02, 0.9], [0.02, 0.01]).trades).toEqual([]);
  });
  it("goes a part at a time when all of it would lose too much", () => {
    const shallow = { ...P0, reserveA: P0.reserveA / 100n, reserveB: P0.reserveB / 100n, totalLiquidity: P0.totalLiquidity / 100n };
    const v = { ...at, value: { lovelace: 70_000n * ADA, [P0.lpUnit]: lpFor(3_000n) } };
    const d = run(v, [-0.9, 0], [-0.9, 0], [], [shallow, P1]);
    const t = d.trades[0]!;
    expect(t.amount).toBeLessThan(lpFor(3_000n));
    expect(t.reason).toMatch(/part of the position/);
    // Exactly as much as leaves room for the price to move
    const p = pricePools(vaultOf(v), new Map([[shallow.poolId, shallow]]), NOW).get(0)!;
    expect(largestZapOut(p, lpFor(3_000n), vaultOf(v), S)).toBe(t.amount);
    const floor = minZapOutFloor(t.amount, shallow, p.price, vaultOf(v).params.maxSlippage);
    expect((t.expected * 998n) / 1_000n).toBeGreaterThanOrEqual(floor);
    expect(fairValue(t.amount, shallow, p.price)).toBeGreaterThan(240n * ADA);
  });
});

describe("with nothing to do", () => {
  it("holds, and settles now and then so that users can't act for the manager", () => {
    expect(run({}).action).toBe("hold");
    expect(run({ datum: { lastActivity: NOW - 460_000n } })).toMatchObject({ action: "settle", reason: expect.stringMatching(/7 min ago/) });
  });
  it("holds if the vault has something that can't be valued", () => {
    expect(run({ value: { lovelace: ADA, ["99".repeat(28)]: 1n } })).toMatchObject({ action: "hold", reason: expect.stringMatching(/can't be valued/) });
  });
});
