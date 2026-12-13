// Offline checks for zap-out (ZapOut) orders and batching: no wallet, no devnet.
//
// calculate_zap_out is checked against its test vector in
// vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak; the pool figures below were
// worked out independently from that formula:
//   (wA, wB) = (lp * reserve_a / L, lp * reserve_b / L)
//   to B: out = wB + amount_out(reserve_a - wA, reserve_b - wB, wA, fee_a)
//   to A: out = wA + amount_out(reserve_b - wB, reserve_a - wA, wB, fee_b)
import { CBOR, Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { decodeOrderDatum, orderDatum, type OrderDatum } from "./data.js";
import { applyOrders, planSwap, planZapOut, viewPool, zapOutAmount, type Value } from "./liquidity.js";
import { ADA, MIN_POOL_ADA, planPool, unitOf } from "./pool.js";

const AUTHEN = "cc".repeat(28);
const BATCHING = "bb".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "01" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: { type: "Key" as const, hash: "22".repeat(28) } };
const opts = { slippageBps: 100n, maxBatcherFee: 2_000_000n, outputAda: 2_000_000n };

// A fresh ADA / TOKEN pool: 1000 ADA and 5 000 000 TOKEN, fee 0.3%; L = ceil(sqrt(1e9 * 5e6)) = 70 710 679 (calculate_initial_liquidity).
function freshPool(feeSharingNumerator?: bigint) {
  const plan = planPool({ assetA: ADA, amountA: 1_000_000_000n, assetB: TOKEN, amountB: 5_000_000n, baseFeeNumerator: 30n }, BATCHING);
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = {
    lovelace: plan.poolLovelace,
    [unitOf(TOKEN)]: plan.amountB,
    [unitOf(lpAsset)]: plan.poolLp,
    [unitOf(MSP)]: 1n,
  };
  const datum = { ...plan.datum, feeSharingNumerator };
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

const zapStep = (aToB: boolean, lp: bigint, minimumReceive: bigint, killable = false) => ({
  type: "ZapOut" as const,
  aToB,
  amount: { type: "Specific" as const, lp },
  minimumReceive,
  killable,
});

describe("math.ak, ported", () => {
  it("calculate_zap_out matches its test vector", () => {
    const p = {
      lp: 123_456n,
      reserveA: 1_000_000n,
      reserveB: 213_231_211n,
      totalLiquidity: 12_345_678n,
      tradingFeeANumerator: 30n,
      tradingFeeBNumerator: 100n,
      feeSharingNumerator: 5000n,
    };
    expect(zapOutAmount({ ...p, aToB: true })).toEqual([14n, 0n, 4_236_806n]);
    expect(zapOutAmount({ ...p, aToB: false })).toEqual([0n, 10_661n, 19_800n]);
  });
});

describe("zap-out order, then batch", () => {
  it("to A (ADA): pays the quote and leaves a pool the validator accepts", () => {
    const { view, lpAsset, value } = freshPool();
    expect(view.datum.totalLiquidity).toBe(70_710_679n);
    const plan = planZapOut(view, false, 1_000_000n, opts);
    expect([plan.withdrawnA, plan.withdrawnB]).toEqual([14_142_135n, 70_710n]);
    expect(plan.expectedOut).toBe(28_042_900n);
    expect(plan.minimumReceive).toBe(27_762_471n); // 1% slippage, floored
    expect(plan.tradingFeeNumerator).toBe(30n);
    expect(plan.orderValue).toEqual({ lovelace: 4_000_000n, [unitOf(lpAsset)]: 1_000_000n });

    const { results, poolOut } = applyOrders(view, [{ datum: order(lpAsset, zapStep(false, 1_000_000n, plan.minimumReceive)), value: plan.orderValue }]);
    const r = results[0]!.applied;
    expect(r.outcome).toBe("filled");
    // the LP is gone; ADA came back: 4 ADA - 2 ADA fee + 28.0429 ADA
    expect(r.outputValue).toEqual({ lovelace: 2_000_000n + 28_042_900n });
    // ADA leaves the pool; the TOKEN share was swapped back in, so the TOKEN side never moves
    expect(poolOut.datum.reserveA).toBe(1_000_000_000n - 28_042_900n);
    expect(poolOut.datum.reserveB).toBe(5_000_000n);
    expect(poolOut.datum.totalLiquidity).toBe(70_710_679n - 1_000_000n);
    expect(poolOut.value.lovelace).toBe(1_000_000_000n - 28_042_900n + MIN_POOL_ADA);
    expect(poolOut.value[unitOf(TOKEN)]).toBe(5_000_000n);
    expect(poolOut.value[unitOf(lpAsset)]).toBe(value[unitOf(lpAsset)]! + 1_000_000n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("to B (TOKEN)", () => {
    const { view, lpAsset } = freshPool();
    const plan = planZapOut(view, true, 1_000_000n, opts);
    expect(plan.expectedOut).toBe(140_214n);
    const { results, poolOut } = applyOrders(view, [{ datum: order(lpAsset, zapStep(true, 1_000_000n, plan.minimumReceive)), value: plan.orderValue }]);
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n, [unitOf(TOKEN)]: 140_214n });
    expect(poolOut.datum.reserveA).toBe(1_000_000_000n);
    expect(poolOut.datum.reserveB).toBe(5_000_000n - 140_214n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("with fee sharing, the shared cut of the swapped share leaves the datum reserve but not the value", () => {
    const { view, lpAsset } = freshPool(1666n);
    const plan = planZapOut(view, false, 1_000_000n, opts);
    expect(plan.expectedOut).toBe(28_042_900n);
    const { poolOut } = applyOrders(view, [{ datum: order(lpAsset, zapStep(false, 1_000_000n, plan.minimumReceive)), value: plan.orderValue }]);
    // earned_fee_b = floor(70 710 * 30 * 1666 / 10 000²) = 35
    expect(poolOut.datum.reserveB).toBe(5_000_000n - 35n);
    expect(poolOut.value[unitOf(TOKEN)]).toBe(5_000_000n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("zap out all (WAOAll) uses the order's LP less the deducted amount", () => {
    const { view, lpAsset } = freshPool();
    const value = { lovelace: 4_000_000n, [unitOf(lpAsset)]: 1_000_100n };
    const step = { ...zapStep(false, 0n, 1n), amount: { type: "All" as const, deductedLp: 100n } };
    const { results } = applyOrders(view, [{ datum: order(lpAsset, step), value }]);
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n + 28_042_900n, [unitOf(lpAsset)]: 100n });
  });

  it("slippage miss: killed (refunded less the fee) when killable, refused when not", () => {
    const { view, lpAsset } = freshPool();
    const value = { lovelace: 4_000_000n, [unitOf(lpAsset)]: 1_000_000n };
    const killed = applyOrders(view, [{ datum: order(lpAsset, zapStep(false, 1_000_000n, 28_042_901n, true)), value }]);
    expect(killed.results[0]!.applied).toMatchObject({ outcome: "killed", receiver: "refund", outputValue: { lovelace: 2_000_000n, [unitOf(lpAsset)]: 1_000_000n } });
    expect(killed.poolOut.datum).toEqual(view.datum);
    expect(() => applyOrders(view, [{ datum: order(lpAsset, zapStep(false, 1_000_000n, 28_042_901n, false)), value }])).toThrow(/not killable/);
  });

  it("an order holding less LP than it zaps out is refused", () => {
    const { view, lpAsset } = freshPool();
    const value = { lovelace: 4_000_000n, [unitOf(lpAsset)]: 10n };
    expect(() => applyOrders(view, [{ datum: order(lpAsset, zapStep(false, 1_000_000n, 1n)), value }])).toThrow(/holds less/);
  });

  it("a swap and a zap-out in one batch: the zap-out prices against the pool the swap left", () => {
    const { view, lpAsset } = freshPool();
    const swap = planSwap(view, true, 10_000_000n, opts);
    const swapOrder = {
      datum: order(lpAsset, { type: "SwapExactIn" as const, aToB: true, amount: { type: "Specific" as const, amountIn: 10_000_000n }, minimumReceive: swap.minimumReceive, killable: false }),
      value: swap.orderValue,
    };
    const zap = { datum: order(lpAsset, zapStep(false, 1_000_000n, 1n)), value: { lovelace: 4_000_000n, [unitOf(lpAsset)]: 1_000_000n } };
    const { results, poolOut } = applyOrders(view, [swapOrder, zap]);
    // after the swap the reserves are (1 010 000 000, 4 950 643), so the zap-out
    // pays 28 323 330 instead of the 28 042 900 it pays on the fresh pool
    expect(results[1]!.applied.outputValue).toEqual({ lovelace: 2_000_000n + 28_323_330n });
    expect(poolOut.datum.reserveA).toBe(1_010_000_000n - 28_323_330n);
    expect(poolOut.datum.reserveB).toBe(5_000_000n - 49_357n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("planZapOut refuses the whole pool and a dust amount", () => {
    const { view } = freshPool();
    expect(() => planZapOut(view, false, 70_710_679n, opts)).toThrow(/whole pool/);
    expect(() => planZapOut(view, true, 1n, opts)).toThrow(/too small/);
  });
});

describe("ZapOut datum", () => {
  it("encodes as Constr 6 [a_to_b_direction, WithdrawAmountOption, minimum_receive, killable] and reads back", () => {
    const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
    const o = order(lpAsset, zapStep(true, 9n, 3n, true));
    const step = (orderDatum(o) as unknown as { fields: readonly Data.Data[] }).fields[6]!;
    const expected = Data.constr(6n, [Data.constr(1n, []), Data.constr(0n, [Data.int(9n)]), Data.int(3n), Data.constr(1n, [])]);
    expect(CBOR.toCBORBytes(step as never)).toEqual(CBOR.toCBORBytes(expected as never));
    expect(decodeOrderDatum(orderDatum(o))).toEqual({ ...o, expiry: undefined });

    const all = order(lpAsset, { ...zapStep(false, 0n, 1n), amount: { type: "All", deductedLp: 5n } });
    expect(decodeOrderDatum(orderDatum(all))).toEqual({ ...all, expiry: undefined });
  });
});
