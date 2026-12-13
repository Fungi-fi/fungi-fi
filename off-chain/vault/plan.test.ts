// Offline checks of the vault's maths and planning: no wallet, no chain, no aiken.
import { describe, expect, it } from "vitest";

import type { PendingOrder, Rational, VaultDatum } from "./data.js";
import { decodeParamsDatum, decodeUserOrder, decodeVaultDatum, paramsDatum, userOrderDatum, vaultDatum } from "./data.js";
import { fairValue, isqrt, minLpFloor, minZapOutFloor, realise, remaining, unrealisedFee } from "./math.js";
import { matchReturns, planFill, returnPositions } from "./plan.js";

const pool = { reserveA: 5_280_610_841_393n, reserveB: 17_049_933_855_230n, totalLiquidity: 9_488_616_000_000n };
const price: Rational = { num: 5_280_610_841_393n, den: 17_049_933_855_230n };
const one: Rational = { num: 1n, den: 100n };

describe("maths", () => {
  it("isqrt rounds down", () => {
    for (let n = 0n; n < 2_000n; n++) {
      const x = isqrt(n);
      expect(x * x <= n && (x + 1n) * (x + 1n) > n).toBe(true);
    }
    expect(isqrt(10n ** 60n - 1n)).toBe(10n ** 30n - 1n);
  });

  // The conditions of nav.ak, as they are written there.
  const isMinLp = (min: bigint, lovelace: bigint) => {
    const kept = lovelace * pool.totalLiquidity * (one.den - one.num);
    const m = min * one.den;
    return m * m * 4n * pool.reserveA * pool.reserveB * price.num >= kept * kept * price.den;
  };
  const isMinZappedOut = (min: bigint, lp: bigint) => {
    const kept = lp * (one.den - one.num);
    const m = min * one.den * pool.totalLiquidity;
    return m * m * price.den >= 4n * pool.reserveA * pool.reserveB * price.num * kept * kept;
  };

  it("the floors are the least that the vault accepts", () => {
    for (const x of [1n, 999n, 5_000_000n, 123_456_789_012n]) {
      const lp = minLpFloor(x, pool, price, one);
      expect(isMinLp(lp, x)).toBe(true);
      expect(isMinLp(lp - 1n, x)).toBe(false);
      const ada = minZapOutFloor(x, pool, price, one);
      expect(isMinZappedOut(ada, x)).toBe(true);
      expect(isMinZappedOut(ada - 1n, x)).toBe(false);
    }
  });

  it("the fair value is rounded down", () => {
    const lp = 179_248_580n;
    const v = fairValue(lp, pool, price);
    const unit = price.den * pool.totalLiquidity * pool.totalLiquidity;
    const square = 4n * pool.reserveA * pool.reserveB * price.num * lp * lp;
    expect(v * v * unit <= square && square < (v + 1n) * (v + 1n) * unit).toBe(true);
  });

  // The cases of the on-chain tests of fees.ak are there; these only fix the signs.
  it("realise takes the fee on the part of the earnings that was sold", () => {
    const tenth: Rational = { num: 1n, den: 10n };
    expect(realise(200n, 0n, -200n, tenth)).toEqual({ fee: 0n, cost: 200n });
    expect(realise(150n, 200n, 150n, tenth)).toEqual({ fee: 5n, cost: 100n });
    expect(realise(50n, 200n, 50n, tenth)).toEqual({ fee: 0n, cost: 150n });
    expect(realise(0n, 200n, 300n, tenth)).toEqual({ fee: 10n, cost: 0n });
    expect(realise(0n, 200n, 150n, tenth)).toEqual({ fee: 0n, cost: 50n });
    expect(unrealisedFee(205n, 200n, tenth)).toBe(1n);
  });

  it("remaining rounds like Aiken, also for a negative cost", () => {
    expect(remaining(10n, 1n, 3n)).toBe(7n);
    // -10 * 1 / 3 is -4 in Aiken, which rounds down
    expect(remaining(-10n, 1n, 3n)).toBe(-6n);
  });
});

describe("returns", () => {
  const LP = "cc".repeat(28) + "01";
  const params = {
    maxDexFee: 4n,
    pools: [
      {
        lpAsset: { policyId: "cc".repeat(28), tokenName: "01" },
        assetB: { policyId: "aa".repeat(28), tokenName: "" },
      },
    ],
  } as unknown as Parameters<typeof matchReturns>[2];
  const order = (min: bigint): PendingOrder => ({ sent: { lovelace: 1_000n }, minReturn: { [LP]: min } });

  it("finds the only assignment that completes every order", () => {
    // The first return fits both orders, and the second only the first one.
    const values = [{ lovelace: 2n, [LP]: 100n }, { lovelace: 2n, [LP]: 50n }];
    expect(matchReturns(values, [order(40n), order(90n)], params)).toEqual([1, 0]);
  });

  it("waits until all of them are back, and tells refunds and donations apart", () => {
    expect(matchReturns([{ lovelace: 2n, [LP]: 100n }], [order(40n), order(90n)], params)).toBeUndefined();
    expect(matchReturns([{ lovelace: 5n }, { lovelace: 996n }], [order(40n)], params)).toEqual([undefined, 0]);
    expect(matchReturns([{ lovelace: 995n }], [order(40n)], params)).toBeUndefined();
  });

  it("never uses a return with a token that the vault would refuse", () => {
    expect(matchReturns([{ lovelace: 1_000n, ["ee".repeat(28)]: 1n }], [order(40n)], params)).toBeUndefined();
  });

  it("gives positions among the orders that remain", () => {
    expect(returnPositions([1, 0])).toEqual([1, 0]);
    expect(returnPositions([0, undefined, 2, 1])).toEqual([0, -1, 1, 0]);
  });
});

describe("filling users' orders", () => {
  const SHARE = "dd".repeat(28);
  const at = { nav: 2_000n, totalShares: 1_000n, paused: false };
  const base = { owner: "11".repeat(28), payout: { payment: { type: "Key" as const, hash: "11".repeat(28) } }, fee: 10n, minOut: 0n };

  it("pays shares for Ada, and Ada for shares", () => {
    const deposit = { ...base, action: { type: "Deposit" as const, lovelace: 400n } };
    expect(planFill(deposit, { lovelace: 500n }, SHARE, at)).toMatchObject({ payout: { lovelace: 90n, [SHARE]: 200n }, lovelace: 400n, shares: 200n });
    const withdraw = { ...base, action: { type: "Withdraw" as const, shares: 30n } };
    expect(planFill(withdraw, { lovelace: 50n, [SHARE]: 40n }, SHARE, at)).toMatchObject({
      payout: { lovelace: 100n, [SHARE]: 10n },
      lovelace: -60n,
      shares: -30n,
    });
  });

  it("leaves out those that the script would refuse, or that would lose tokens", () => {
    const deposit = { ...base, action: { type: "Deposit" as const, lovelace: 400n } };
    expect(planFill({ ...deposit, minOut: 201n }, { lovelace: 500n }, SHARE, at)).toHaveProperty("skip");
    expect(planFill(deposit, { lovelace: 405n }, SHARE, at)).toHaveProperty("skip");
    expect(planFill(deposit, { lovelace: 500n }, SHARE, { ...at, paused: true })).toHaveProperty("skip");
    expect(planFill(deposit, { lovelace: 500n, ["ee".repeat(28)]: 1n }, SHARE, at)).toHaveProperty("skip");
    expect(planFill({ ...base, action: { type: "Withdraw", shares: 41n } }, { lovelace: 50n, [SHARE]: 40n }, SHARE, at)).toHaveProperty("skip");
  });
});

describe("datums", () => {
  it("read back as they were written", () => {
    const address = { payment: { type: "Script" as const, hash: "12".repeat(28) }, stake: { type: "Key" as const, hash: "34".repeat(28) } };
    const a = (b: string) => ({ policyId: b.repeat(28), tokenName: "00" });
    const params = {
      actions: ["01".repeat(28), "02".repeat(28)],
      adminAt: a("03"),
      managerAt: a("04"),
      treasury: address,
      dexOwner: { type: "Script" as const, hash: "05".repeat(28) },
      perfFee: one,
      pools: [{ poolNft: a("06"), lpAsset: a("07"), assetB: a("08"), oracleFeed: a("09"), orderAddress: address, maxWeight: one, active: true }],
      minBuffer: one,
      maxSlippage: one,
      maxOracleDev: one,
      maxDexFee: 4n,
      oracleMaxAge: 5n,
      maxRangeWidth: 6n,
      escapeTimeout: 7n,
      paused: false,
    };
    expect(decodeParamsDatum(paramsDatum(params))).toEqual(params);
    expect(decodeParamsDatum(paramsDatum({ ...params, dexOwner: undefined })).dexOwner).toBeUndefined();
    const vault: VaultDatum = {
      totalShares: 1n,
      nav: 2n,
      invested: 3n,
      cost: -4n,
      pending: [{ sent: { lovelace: 5n, ["bb".repeat(28) + "02"]: 6n }, minReturn: { ["aa".repeat(28)]: 7n } }],
      lastActivity: 8n,
    };
    expect(decodeVaultDatum(vaultDatum(vault))).toEqual(vault);
    const order = { owner: "11".repeat(28), payout: address, action: { type: "Withdraw" as const, shares: 9n }, fee: 10n, minOut: 11n };
    expect(decodeUserOrder(userOrderDatum(order))).toEqual(order);
  });
});
