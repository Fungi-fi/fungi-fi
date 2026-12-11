// Offline checks for swap (SwapExactIn) orders and batching: no wallet, no devnet.
//
// calculate_amount_out and calculate_earned_fee_in are checked against the
// test vectors in vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak; the expected
// swap outputs below were worked out independently from that formula:
//   out = floor((10000 - fee) * in * reserve_out / (10000 * reserve_in + (10000 - fee) * in))
import { CBOR, Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { decodeOrderDatum, orderDatum, type OrderDatum } from "./data.js";
import { amountOut, applyOrders, earnedFeeIn, planDeposit, planSwap, viewPool, type Value } from "./liquidity.js";
import { ADA, MIN_POOL_ADA, planPool, unitOf } from "./pool.js";

const AUTHEN = "cc".repeat(28);
const BATCHING = "bb".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "01" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: { type: "Key" as const, hash: "22".repeat(28) } };
const opts = { slippageBps: 100n, maxBatcherFee: 2_000_000n, outputAda: 2_000_000n };

// A fresh ADA / TOKEN pool: 1000 ADA and 5 000 000 TOKEN, fee 0.3%.
function freshPool(feeSharingNumerator?: bigint) {
  const plan = planPool({ assetA: ADA, amountA: 1_000_000_000n, assetB: TOKEN, amountB: 5_000_000n, baseFeeNumerator: 30n }, BATCHING);
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = {
    lovelace: plan.poolLovelace,
    [unitOf(TOKEN)]: plan.amountB,
    [unitOf(lpAsset)]: plan.poolLp,
    [unitOf(MSP)]: 1n,
  };
  // Fee sharing is a datum field the admin sets later; it doesn't change the pool's value.
  const datum = { ...plan.datum, feeSharingNumerator };
  return { view: viewPool(datum, value, lpAsset, MSP), lpAsset };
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

const swapStep = (aToB: boolean, amountIn: bigint, minimumReceive: bigint, killable = false) => ({
  type: "SwapExactIn" as const,
  aToB,
  amount: { type: "Specific" as const, amountIn },
  minimumReceive,
  killable,
});

describe("math.ak, ported", () => {
  it("calculate_amount_out matches its test vector", () => {
    expect(amountOut(25_434_557_769_208n, 413_300_185_707_175n, 1_000_000_000n, 30n)).toBe(16_200_168_971n);
  });

  it("calculate_earned_fee_in matches its test vector", () => {
    expect(earnedFeeIn(100_000_000n, 30n, 1666n)).toBe(49_980n);
    expect(earnedFeeIn(100_000_000n, 30n, undefined)).toBe(0n);
  });
});

describe("swap order, then batch", () => {
  it("A → B (ADA → TOKEN): pays the quote and leaves a pool the validator accepts", () => {
    const { view, lpAsset } = freshPool();
    const plan = planSwap(view, true, 10_000_000n, opts);
    expect(plan.expectedOut).toBe(49_357n);
    expect(plan.minimumReceive).toBe((49_357n * 9_900n) / 10_000n);
    expect(plan.orderValue).toEqual({ lovelace: 14_000_000n });
    // spot would give 50 000; 49 357 is 1.286% short (0.3% fee + ~1% impact)
    expect(plan.priceImpactBps).toBe(129n);

    const { results, poolOut } = applyOrders(view, [{ datum: order(lpAsset, swapStep(true, 10_000_000n, plan.minimumReceive)), value: plan.orderValue }]);
    expect(results[0]!.applied.outcome).toBe("filled");
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n, [unitOf(TOKEN)]: 49_357n });
    expect(poolOut.datum.reserveA).toBe(1_010_000_000n);
    expect(poolOut.datum.reserveB).toBe(5_000_000n - 49_357n);
    expect(poolOut.datum.totalLiquidity).toBe(view.datum.totalLiquidity); // a swap mints no LP
    expect(poolOut.value.lovelace).toBe(MIN_POOL_ADA + 1_010_000_000n);
    expect(poolOut.value[unitOf(lpAsset)]).toBe(view.lpInPool);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("B → A (TOKEN → ADA): the ADA output lands on top of the 2 ADA carrier", () => {
    const { view, lpAsset } = freshPool();
    const plan = planSwap(view, false, 50_000n, opts);
    expect(plan.expectedOut).toBe(9_871_580n);
    expect(plan.orderValue).toEqual({ lovelace: 4_000_000n, [unitOf(TOKEN)]: 50_000n });
    const { results, poolOut } = applyOrders(view, [{ datum: order(lpAsset, swapStep(false, 50_000n, plan.minimumReceive)), value: plan.orderValue }]);
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n + 9_871_580n });
    expect(poolOut.datum.reserveA).toBe(1_000_000_000n - 9_871_580n);
    expect(poolOut.datum.reserveB).toBe(5_050_000n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("with fee sharing, the protocol's cut stays in the value but leaves the datum reserve", () => {
    const { view, lpAsset } = freshPool(1666n);
    const plan = planSwap(view, true, 10_000_000n, opts);
    const { poolOut } = applyOrders(view, [{ datum: order(lpAsset, swapStep(true, 10_000_000n, plan.minimumReceive)), value: plan.orderValue }]);
    const earned = (10_000_000n * 30n * 1666n) / 100_000_000n; // 4998
    expect(poolOut.datum.reserveA).toBe(1_010_000_000n - earned);
    expect(poolOut.value.lovelace).toBe(MIN_POOL_ADA + 1_010_000_000n);
  });

  it("swap-all spends what the order holds less the deducted amount", () => {
    const { view, lpAsset } = freshPool();
    const value: Value = { lovelace: 4_000_000n, [unitOf(TOKEN)]: 50_000n };
    const step = { type: "SwapExactIn" as const, aToB: false, amount: { type: "All" as const, deducted: 0n }, minimumReceive: 1n, killable: false };
    const { results } = applyOrders(view, [{ datum: order(lpAsset, step), value }]);
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n + 9_871_580n });
  });

  it("slippage not met: a killable order is refunded minus the fee, a pending one can't be batched", () => {
    const { view, lpAsset } = freshPool();
    const value: Value = { lovelace: 14_000_000n };
    const killed = applyOrders(view, [{ datum: order(lpAsset, swapStep(true, 10_000_000n, 50_000n, true)), value }]);
    expect(killed.results[0]!.applied.outcome).toBe("killed");
    expect(killed.results[0]!.applied.outputValue).toEqual({ lovelace: 12_000_000n });
    expect(killed.poolOut.datum).toEqual(view.datum);
    expect(() => applyOrders(view, [{ datum: order(lpAsset, swapStep(true, 10_000_000n, 50_000n, false)), value }])).toThrow(/not killable/);
  });

  it("refuses an order that holds less than it swaps", () => {
    const { view, lpAsset } = freshPool();
    expect(() => applyOrders(view, [{ datum: order(lpAsset, swapStep(true, 10_000_000n, 1n)), value: { lovelace: 5_000_000n } }])).toThrow(/holds less/);
  });

  it("swap then deposit in one batch: the deposit is valued at the post-swap pool", () => {
    const { view, lpAsset } = freshPool();
    const swap = planSwap(view, true, 10_000_000n, opts);
    const dep = planDeposit(view, 100_000_000n, 500_000n, opts);
    const { results, poolOut } = applyOrders(view, [
      { datum: order(lpAsset, swapStep(true, 10_000_000n, swap.minimumReceive)), value: swap.orderValue },
      { datum: order(lpAsset, { type: "Deposit", amount: { type: "Specific", amountA: dep.amountA, amountB: dep.amountB }, minimumLp: 1n, killable: false }), value: dep.orderValue },
    ]);
    expect(results.map((r) => r.applied.outcome)).toEqual(["filled", "filled"]);
    expect(poolOut.datum.reserveA).toBe(1_110_000_000n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("planSwap refuses an amount too small to return anything", () => {
    const { view } = freshPool();
    expect(() => planSwap(view, true, 100n, opts)).toThrow(/too small/);
  });
});

describe("Plutus data", () => {
  it("SwapExactIn = Constr 0 [a_to_b, SwapAmountOption, minimum_receive, killable], and reads back", () => {
    const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
    const o = order(lpAsset, swapStep(true, 10_000_000n, 49_000n, false));
    const step = (orderDatum(o) as unknown as { fields: readonly Data.Data[] }).fields[6]!;
    const expected = Data.constr(0n, [
      Data.constr(1n, []), // True
      Data.constr(0n, [Data.int(10_000_000n)]), // SAOSpecificAmount
      Data.int(49_000n),
      Data.constr(0n, []), // False
    ]);
    expect(CBOR.toCBORBytes(step as never)).toEqual(CBOR.toCBORBytes(expected as never));
    expect(decodeOrderDatum(orderDatum(o))).toEqual({ ...o, expiryTime: undefined });

    const all = order(lpAsset, { type: "SwapExactIn", aToB: false, amount: { type: "All", deducted: 7n }, minimumReceive: 1n, killable: true });
    expect(decodeOrderDatum(orderDatum(all))).toEqual({ ...all, expiryTime: undefined });
  });
});
