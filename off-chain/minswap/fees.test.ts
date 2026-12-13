// Offline checks for how LPs earn and for the pool's fee admin: no wallet, no devnet.
//
// get_trading_fee_numerator is checked against its tests in
// vendor/minswap-dex-v2/lib/amm_dex_v2/pool_validation.ak. Swap figures were
// worked out independently from the formulas:
//   out    = floor((10000 − f) · in · reserve_out / (10000 · reserve_in + (10000 − f) · in))
//   earned = floor(in · f · fee_sharing / 10000²)
// UpdatePoolFee is checked against a real preprod transaction (fixtures/).
import { readFileSync } from "node:fs";

import { Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { koiosToData, utxoValue, type KoiosUtxo } from "./calibration.js";
import {
  decodePoolBatchingRedeemer,
  decodePoolDatum,
  decodePoolRedeemer,
  poolBatchingRedeemer,
  poolDatum,
  PoolRedeemer,
  type OrderDatum,
} from "./data.js";
import {
  annualise,
  circulatingLp,
  feeGrowth,
  growthIndex,
  lpPosition,
  planUpdateDynamicFee,
  planUpdatePoolFee,
  planWithdrawFeeSharing,
  protocolFeeBalance,
  swapFeeSplit,
} from "./fees.js";
import { applyOrders, effectiveTradingFee, planDeposit, planWithdraw, viewPool, type Value } from "./liquidity.js";
import { ADA, lpAssetName, MIN_POOL_ADA, planPool, unitOf } from "./pool.js";

const AUTHEN = "cc".repeat(28);
const BATCHING = "bb".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "01" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: { type: "Key" as const, hash: "22".repeat(28) } };
const opts = { slippageBps: 100n, maxBatcherFee: 2_000_000n, outputAda: 2_000_000n };

// A fresh ADA / TOKEN pool: 1000 ADA and 5 000 000 TOKEN, fee 0.3%; L = 70 710 679.
function freshPool(feeSharingNumerator?: bigint, allowDynamicFee = false) {
  const plan = planPool({ assetA: ADA, amountA: 1_000_000_000n, assetB: TOKEN, amountB: 5_000_000n, baseFeeNumerator: 30n }, BATCHING);
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = {
    lovelace: plan.poolLovelace,
    [unitOf(TOKEN)]: plan.amountB,
    [unitOf(lpAsset)]: plan.poolLp,
    [unitOf(MSP)]: 1n,
  };
  const datum = { ...plan.datum, feeSharingNumerator, allowDynamicFee };
  return { view: viewPool(datum, value, lpAsset, MSP), lpAsset, value };
}

const order = (lpAsset: { policyId: string; tokenName: string }, step: OrderDatum["step"]): OrderDatum => ({
  canceller: { type: "Signature", hash: OWNER.payment.hash },
  refundReceiver: OWNER,
  refundReceiverDatum: { type: "NoDatum" },
  successReceiver: OWNER,
  successReceiverDatum: { type: "NoDatum" },
  lpAsset,
  step,
  maxBatcherFee: 2_000_000n,
});

/** A 10 ADA → TOKEN swap order (minimum 1), batched with `volFee`. */
function swap10Ada(p: ReturnType<typeof freshPool>, volFee?: bigint) {
  const step = { type: "SwapExactIn" as const, aToB: true, amount: { type: "Specific" as const, amountIn: 10_000_000n }, minimumReceive: 1n, killable: false };
  return applyOrders(p.view, [{ datum: order(p.lpAsset, step), value: { lovelace: 14_000_000n } }], undefined, volFee);
}

const viewAfter = (p: ReturnType<typeof freshPool>, poolOut: { datum: typeof p.view.datum; value: Value }) =>
  viewPool(poolOut.datum, poolOut.value, p.lpAsset, MSP);

describe("pool_validation.get_trading_fee_numerator, ported", () => {
  it("matches its tests", () => {
    expect(effectiveTradingFee(2000n, undefined, false)).toBe(2000n);
    expect(effectiveTradingFee(2000n, 200n, false)).toBe(2000n); // vol fee ignored, unchecked
    expect(effectiveTradingFee(1800n, 200n, true)).toBe(2000n);
    expect(effectiveTradingFee(900n, 100n, true)).toBe(1000n);
  });

  it("fails, rather than caps, past the bounds", () => {
    expect(() => effectiveTradingFee(1900n, 300n, true)).toThrow(/vol fee 300/); // vol > 200
    expect(() => effectiveTradingFee(2100n, 200n, true)).toThrow(/trading fee 2300/);
    expect(() => effectiveTradingFee(1900n, 200n, true)).toThrow(/trading fee 2100/);
  });
});

describe("what an LP owns", () => {
  it("a position is its share of the datum reserves (calculate_withdraw)", () => {
    const { view } = freshPool();
    const pos = lpPosition(view.datum, 1_000_000n);
    expect([pos.amountA, pos.amountB]).toEqual([14_142_135n, 70_710n]);
    expect(pos.share).toBeCloseTo(1_000_000 / 70_710_679, 12);
    expect(circulatingLp(view.datum)).toBe(70_710_669n); // 10 locked at creation
  });

  it("a swap's fee splits into the LPs' part and the protocol's cut", () => {
    expect(swapFeeSplit(10_000_000n, 30n, 1666n)).toEqual({ tradingFee: 30_000n, protocol: 4_998n, lp: 25_002n });
    expect(swapFeeSplit(10_000_000n, 30n, undefined)).toEqual({ tradingFee: 30_000n, protocol: 0n, lp: 30_000n });
  });
});

describe("the growth index", () => {
  it("is sqrt(reserve_a · reserve_b) / L", () => {
    // floor(sqrt(1e9 · 5e6 · 1e36) / 70 710 679)
    expect(growthIndex(freshPool().view.datum)).toBe(999_999_987_535_896_133n);
  });

  it("rises with a swap's fee, and less when the protocol takes its cut", () => {
    const plain = freshPool();
    const shared = freshPool(1666n);
    const g0 = growthIndex(plain.view.datum);
    const gPlain = feeGrowth(plain.view.datum, swap10Ada(plain).poolOut.datum);
    const gShared = feeGrowth(shared.view.datum, swap10Ada(shared).poolOut.datum);
    expect(gPlain.before).toBe(g0);
    expect(gPlain.growth).toBeGreaterThan(0);
    expect(gShared.growth).toBeGreaterThan(0);
    expect(gShared.growth).toBeLessThan(gPlain.growth);
    // sqrt(reserves after / reserves before) − 1, with out = 49 357 TOKEN:
    //   no sharing:  sqrt(1 010 000 000 · 4 950 643 / 5e15) − 1 = 1.4942888e-5
    //   1666:        sqrt(1 009 995 002 · 4 950 643 / 5e15) − 1 = 1.2468591e-5
    expect(gPlain.growth).toBeCloseTo(1.4942888e-5, 11);
    expect(gShared.growth).toBeCloseTo(1.2468591e-5, 11);
  });

  it("stays level, to rounding in the pool's favour, through a deposit and a withdraw", () => {
    const p = freshPool();
    const g0 = growthIndex(p.view.datum);
    const dep = planDeposit(p.view, 100_000_000n, 500_000n, opts);
    const afterDep = applyOrders(p.view, [
      { datum: order(p.lpAsset, { type: "Deposit", amount: { type: "Specific", amountA: 100_000_000n, amountB: 500_000n }, minimumLp: dep.minimumLp, killable: false }), value: dep.orderValue },
    ]).poolOut;
    const g1 = growthIndex(afterDep.datum);
    expect(g1).toBeGreaterThanOrEqual(g0);
    expect(Number(g1 - g0) / Number(g0)).toBeLessThan(1e-7);

    const v1 = viewAfter(p, afterDep);
    const w = planWithdraw(v1, 3_000_000n, opts);
    const afterW = applyOrders(v1, [
      { datum: order(p.lpAsset, { type: "Withdraw", amount: { type: "Specific", lp: 3_000_000n }, minimumA: w.minimumA, minimumB: w.minimumB, killable: false }), value: w.orderValue },
    ]).poolOut;
    const g2 = growthIndex(afterW.datum);
    expect(g2).toBeGreaterThanOrEqual(g1);
    expect(Number(g2 - g1) / Number(g1)).toBeLessThan(1e-7);
  });

  it("annualises by compounding", () => {
    const day = 24n * 3600n * 1000n;
    expect(annualise(0.0001, day)).toBeCloseTo(Math.pow(1.0001, 365) - 1, 9);
    expect(() => annualise(0.1, 0n)).toThrow();
  });

  it("refuses readings of two different pools", () => {
    const a = freshPool().view.datum;
    expect(() => feeGrowth(a, { ...a, assetB: { policyId: "dd".repeat(28), tokenName: "" } })).toThrow(/different pools/);
  });
});

describe("dynamic (vol) fee in a batch", () => {
  it("adds to the base fee when the pool allows it, and the protocol's cut is on the sum", () => {
    const p = freshPool(1666n, true);
    const { results, poolOut } = swap10Ada(p, 100n);
    // fee 130: out = floor(9870 · 1e7 · 5e6 / (1e13 + 9870 · 1e7)) = 48 867
    expect(results[0]!.applied.outputValue[unitOf(TOKEN)]).toBe(48_867n);
    // earned = floor(1e7 · 130 · 1666 / 1e8) = 21 658
    expect(protocolFeeBalance(viewAfter(p, poolOut))).toEqual({ a: 21_658n, b: 0n });
  });

  it("is ignored when the pool doesn't allow it", () => {
    const p = freshPool(undefined, false);
    // fee 30: out = 49 357, the same as with no vol fee
    expect(swap10Ada(p, 100n).results[0]!.applied.outputValue[unitOf(TOKEN)]).toBe(49_357n);
    expect(swap10Ada(p).results[0]!.applied.outputValue[unitOf(TOKEN)]).toBe(49_357n);
  });

  it("fails the batch past 2%", () => {
    expect(() => swap10Ada(freshPool(undefined, true), 201n)).toThrow(/vol fee 201/);
  });

  it("is written into the batch redeemer as Some(n) or None, and reads back", () => {
    const base = { batcherIndex: 0n, ordersFee: [2_000_000n], inputIndexes: [0] };
    expect(decodePoolBatchingRedeemer(poolBatchingRedeemer({ ...base, volFee: 100n }))).toEqual({ ...base, poolInputIndexes: undefined, volFees: [100n] });
    expect(decodePoolBatchingRedeemer(poolBatchingRedeemer(base)).volFees).toEqual([undefined]);
  });
});

describe("fee admin plans", () => {
  it("UpdatePoolFee changes only the base fees and fee sharing, within range", () => {
    const d = freshPool().view.datum;
    expect(planUpdatePoolFee(d, { feeA: 30n, feeB: 100n, feeSharing: 3333n })).toEqual({
      ...d,
      baseFeeANumerator: 30n,
      baseFeeBNumerator: 100n,
      feeSharingNumerator: 3333n,
    });
    expect(() => planUpdatePoolFee(d, { feeA: 4n, feeB: 30n, feeSharing: undefined })).toThrow(/base fee A 4/);
    expect(() => planUpdatePoolFee(d, { feeA: 30n, feeB: 2001n, feeSharing: undefined })).toThrow(/base fee B 2001/);
    expect(() => planUpdatePoolFee(d, { feeA: 30n, feeB: 30n, feeSharing: 1665n })).toThrow(/fee sharing 1665/);
    expect(() => planUpdatePoolFee(d, { feeA: 30n, feeB: 30n, feeSharing: 5001n })).toThrow(/fee sharing 5001/);
    expect(() => planUpdatePoolFee(d, { feeA: 30n, feeB: 30n, feeSharing: undefined })).toThrow(/already/);
  });

  it("UpdateDynamicFee flips only allow_dynamic_fee", () => {
    const d = freshPool().view.datum;
    expect(planUpdateDynamicFee(d, true)).toEqual({ ...d, allowDynamicFee: true });
    expect(() => planUpdateDynamicFee(d, false)).toThrow(/already off/);
  });

  it("WithdrawFeeSharing takes exactly the protocol's cut and leaves value = datum reserves", () => {
    const p = freshPool(1666n);
    const { poolOut } = swap10Ada(p);
    const v = viewAfter(p, poolOut);
    const plan = planWithdrawFeeSharing(v, poolOut.value);
    expect(plan.taken).toEqual({ a: 4_998n, b: 0n });
    expect(plan.poolOutValue.lovelace).toBe(poolOut.value.lovelace! - 4_998n);
    expect(plan.poolOutValue.lovelace).toBe(poolOut.datum.reserveA + MIN_POOL_ADA);
    const after = viewPool(poolOut.datum, plan.poolOutValue, p.lpAsset, MSP);
    expect(protocolFeeBalance(after)).toEqual({ a: 0n, b: 0n });
    expect(() => planWithdrawFeeSharing(after, plan.poolOutValue)).toThrow(/no protocol fee/);
  });
});

describe("Plutus data", () => {
  it("PoolRedeemer: Batching 0, UpdatePoolParameters 1 [action], WithdrawFeeSharing 2", () => {
    expect(PoolRedeemer.Batching()).toEqual(Data.constr(0n, []));
    expect(PoolRedeemer.UpdatePoolParameters("UpdatePoolFee")).toEqual(Data.constr(1n, [Data.constr(0n, [])]));
    expect(PoolRedeemer.UpdatePoolParameters("UpdateDynamicFee")).toEqual(Data.constr(1n, [Data.constr(1n, [])]));
    expect(PoolRedeemer.WithdrawFeeSharing()).toEqual(Data.constr(2n, []));
    expect(decodePoolRedeemer(PoolRedeemer.UpdatePoolParameters("UpdateDynamicFee"))).toEqual({ type: "UpdatePoolParameters", action: "UpdateDynamicFee" });
  });
});

describe("a real preprod UpdatePoolFee (tx 48e7e8bb…)", () => {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/preprod-update-pool-fee.json", import.meta.url), "utf8")) as {
    poolIn: KoiosUtxo & { address: string };
    poolOut: KoiosUtxo & { inline_datum: { bytes: string } };
    redeemer: Parameters<typeof koiosToData>[0];
  };
  const inDatum = decodePoolDatum(Data.fromCBORHex(fx.poolIn.inline_datum!.bytes));
  const outDatum = decodePoolDatum(Data.fromCBORHex(fx.poolOut.inline_datum.bytes));

  it("its redeemer is our UpdatePoolParameters(UpdatePoolFee)", () => {
    expect(koiosToData(fx.redeemer)).toEqual(PoolRedeemer.UpdatePoolParameters("UpdatePoolFee"));
  });

  it("our plan for the same change gives the same pool datum", () => {
    expect([inDatum.baseFeeANumerator, inDatum.baseFeeBNumerator, inDatum.feeSharingNumerator]).toEqual([10n, 10n, undefined]);
    const planned = planUpdatePoolFee(inDatum, { feeA: 10n, feeB: 10n, feeSharing: 1666n });
    expect(planned).toEqual(outDatum);
    expect(Data.toCBORHex(poolDatum(planned))).toBe(fx.poolOut.inline_datum.bytes);
  });

  it("the pool's value is unchanged, and of the form the validator accepts", () => {
    expect(utxoValue(fx.poolOut)).toEqual(utxoValue(fx.poolIn));
    const lp = { policyId: MSP_PREPROD, tokenName: lpAssetName(inDatum.assetA, inDatum.assetB) };
    expect(() => viewPool(inDatum, utxoValue(fx.poolIn), lp, { policyId: MSP_PREPROD, tokenName: "4d5350" })).not.toThrow();
  });
});

const MSP_PREPROD = "d6aae2059baee188f74917493cf7637e679cd219bdfbbf4dcbeb1d0b";
