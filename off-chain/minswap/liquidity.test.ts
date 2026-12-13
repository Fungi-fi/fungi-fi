// Offline checks for deposit / withdraw orders and batching: no wallet, no devnet.
//
// The arithmetic is checked against the test vectors in Minswap's own Aiken
// library (vendor/minswap-dex-v2/lib/amm_dex_v2/math.ak); the order and
// batching flow is checked end to end on a pool built by planPool, the same
// way the validators would recompute it.
import { CBOR, Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import {
  address,
  asset,
  decodeOrderDatum,
  decodePoolDatum,
  orderDatum,
  poolBatchingRedeemer,
  poolDatum,
  type OrderDatum,
} from "./data.js";
import {
  applyOrder,
  applyOrders,
  depositAmount,
  depositSwapAmount,
  earnedFeeInFraction,
  floorDiv,
  orderInputIndexes,
  planDeposit,
  planWithdraw,
  viewPool,
  withdrawAmount,
  type Value,
} from "./liquidity.js";
import { ADA, MAX_INT64, MIN_POOL_ADA, planPool, unitOf } from "./pool.js";

const AUTHEN = "cc".repeat(28);
const BATCHING = "bb".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "01" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: { type: "Key" as const, hash: "22".repeat(28) } };

describe("math.ak, ported", () => {
  it("floorDiv rounds toward negative infinity like Aiken's /", () => {
    expect(floorDiv(7n, 2n)).toBe(3n);
    expect(floorDiv(-7n, 2n)).toBe(-4n);
    expect(floorDiv(7n, -2n)).toBe(-4n);
    expect(floorDiv(-8n, 2n)).toBe(-4n);
  });

  it("calculate_earned_fee_in_fraction matches its test vector", () => {
    expect(earnedFeeInFraction(100_000_000n, 1n, 30n, 1666n)).toBe(49_980n);
    expect(earnedFeeInFraction(100_000_000n, 1n, 30n, undefined)).toBe(0n);
  });

  it("calculate_deposit_swap_amount matches its test vector", () => {
    expect(depositSwapAmount(5000n, 2000n, 1_000_000n, 1_000_000n, 30n)).toEqual([29_932_544_594_688n, 19_979_880_000n]);
  });

  it("calculate_deposit_amount matches its test vectors", () => {
    const base = { reserveA: 1_000_000n, reserveB: 1_000_000n, totalLiquidity: 1_000_000n, tradingFeeANumerator: 30n, tradingFeeBNumerator: 100n, feeSharingNumerator: 5000n };
    expect(depositAmount({ ...base, amountA: 5000n, amountB: 2000n })).toEqual([2n, 0n, 3496n]);
    expect(depositAmount({ ...base, amountA: 2000n, amountB: 5000n })).toEqual([0n, 7n, 3491n]);
    // balanced: no swap, LP pro rata
    expect(depositAmount({ ...base, amountA: 5000n, amountB: 5000n })).toEqual([0n, 0n, 5000n]);
  });

  it("calculate_withdraw matches its test vector", () => {
    expect(withdrawAmount(1_000_000n, 213_231_211n, 123_456n, 12_345_678n)).toEqual([9999n, 2_132_298n]);
  });
});

describe("input_indexes", () => {
  it("entry k is the ledger position of the k-th order to process", () => {
    const a0 = { txHash: "0a".repeat(32), outputIndex: 0 };
    const a1 = { txHash: "0a".repeat(32), outputIndex: 1 };
    const b0 = { txHash: "0b".repeat(32), outputIndex: 0 };
    const processing = [b0, a1, a0];
    const idx = orderInputIndexes(processing);
    expect(idx).toEqual([2, 1, 0]);
    // the validator: sorted_order_inputs[k] = ledger_sorted[idx[k]]
    const ledger = [a0, a1, b0];
    expect(idx.map((i) => ledger[i])).toEqual(processing);
  });
});

// A fresh ADA / TOKEN pool: 1000 ADA and 5 000 000 TOKEN, fee 0.3%.
function freshPool() {
  const plan = planPool({ assetA: ADA, amountA: 1_000_000_000n, assetB: TOKEN, amountB: 5_000_000n, baseFeeNumerator: 30n }, BATCHING);
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = {
    lovelace: plan.poolLovelace,
    [unitOf(TOKEN)]: plan.amountB,
    [unitOf(lpAsset)]: plan.poolLp,
    [unitOf(MSP)]: 1n,
  };
  return { view: viewPool(plan.datum, value, lpAsset, MSP), value, lpAsset };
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

const opts = { slippageBps: 100n, maxBatcherFee: 2_000_000n, outputAda: 2_000_000n };

describe("deposit order, then batch", () => {
  it("fills at the planned LP and leaves a pool the validator accepts", () => {
    const { view, lpAsset } = freshPool();
    const plan = planDeposit(view, 100_000_000n, 500_000n, opts); // pool ratio: 1/10 of each side
    expect(plan.expectedLp).toBe(view.datum.totalLiquidity / 10n);
    expect(plan.orderValue).toEqual({ lovelace: 104_000_000n, [unitOf(TOKEN)]: 500_000n });

    const datum = order(lpAsset, {
      type: "Deposit",
      amount: { type: "Specific", amountA: plan.amountA, amountB: plan.amountB },
      minimumLp: plan.minimumLp,
      killable: false,
    });
    const { results, poolOut } = applyOrders(view, [{ datum, value: plan.orderValue }]);
    const r = results[0]!;
    expect(r.applied.outcome).toBe("filled");
    expect(r.fee).toBe(2_000_000n);
    // Output: the 2 ADA left after fee and deposit, plus the LP.
    expect(r.applied.outputValue).toEqual({ lovelace: 2_000_000n, [unitOf(lpAsset)]: plan.expectedLp });

    expect(poolOut.datum.reserveA).toBe(1_100_000_000n);
    expect(poolOut.datum.reserveB).toBe(5_500_000n);
    expect(poolOut.datum.totalLiquidity).toBe(view.datum.totalLiquidity + plan.expectedLp);
    expect(poolOut.value.lovelace).toBe(MIN_POOL_ADA + 1_100_000_000n);
    expect(poolOut.value[unitOf(lpAsset)]).toBe(view.lpInPool - plan.expectedLp);
    // LP in pool + LP circulating stays MAX_INT64 + 10 burned (the 10 never leave)
    expect(poolOut.value[unitOf(lpAsset)]! + poolOut.datum.totalLiquidity).toBe(MAX_INT64 + 10n);
    // The new pool output reads back as a valid pool.
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("one-sided deposit swaps part of it and still mints LP", () => {
    const { view } = freshPool();
    const plan = planDeposit(view, 50_000_000n, 0n, opts);
    expect(plan.expectedLp).toBeGreaterThan(0n);
    expect(plan.expectedLp).toBeLessThan(view.datum.totalLiquidity / 20n); // less than a balanced 5% would get
  });

  it("slippage not met: a killable order is refunded minus the fee, a pending one can't be batched", () => {
    const { view, lpAsset } = freshPool();
    const value: Value = { lovelace: 104_000_000n, [unitOf(TOKEN)]: 500_000n };
    const step = (killable: boolean) => ({
      type: "Deposit" as const,
      amount: { type: "Specific" as const, amountA: 100_000_000n, amountB: 500_000n },
      minimumLp: view.datum.totalLiquidity, // impossible
      killable,
    });
    const killed = applyOrders(view, [{ datum: order(lpAsset, step(true)), value }]);
    expect(killed.results[0]!.applied.outcome).toBe("killed");
    expect(killed.results[0]!.applied.outputValue).toEqual({ ...value, lovelace: 102_000_000n });
    expect(killed.poolOut.datum.totalLiquidity).toBe(view.datum.totalLiquidity);
    expect(() => applyOrders(view, [{ datum: order(lpAsset, step(false)), value }])).toThrow(/not killable/);
  });

  it("refuses an order for another pool", () => {
    const { view } = freshPool();
    const other = { policyId: AUTHEN, tokenName: "ee".repeat(32) };
    const params = { assetA: ADA, assetB: TOKEN, lpAsset: view.lpAsset, feeA: 30n, feeB: 30n, feeSharing: undefined };
    const datum = order(other, { type: "Withdraw", amount: { type: "Specific", lp: 1n }, minimumA: 1n, minimumB: 1n, killable: false });
    expect(() => applyOrder(params, view.state, { datum, value: {} }, 1n)).toThrow(/different pool/);
  });
});

describe("withdraw order, then batch", () => {
  it("returns the pro-rata share and the pool stays valid", () => {
    const { view, lpAsset } = freshPool();
    const total = view.datum.totalLiquidity; // ceil(sqrt(1e9 * 5e6)) = 70 710 679
    expect(total).toBe(70_710_679n);
    const lp = total / 4n;
    const plan = planWithdraw(view, lp, opts);
    const a = (lp * 1_000_000_000n) / total; // floor(lp * reserve / total)
    const b = (lp * 5_000_000n) / total;
    expect(plan.expectedA).toBe(a);
    expect(plan.expectedB).toBe(b);
    expect(plan.minimumA).toBe((a * 9_900n) / 10_000n); // 1% slippage
    expect(plan.orderValue).toEqual({ lovelace: 4_000_000n, [unitOf(lpAsset)]: lp });

    const datum = order(lpAsset, {
      type: "Withdraw",
      amount: { type: "Specific", lp },
      minimumA: plan.minimumA,
      minimumB: plan.minimumB,
      killable: false,
    });
    const { results, poolOut } = applyOrders(view, [{ datum, value: plan.orderValue }]);
    expect(results[0]!.applied.outputValue).toEqual({ lovelace: 2_000_000n + a, [unitOf(TOKEN)]: b });
    expect(poolOut.datum.reserveA).toBe(1_000_000_000n - a);
    expect(poolOut.value.lovelace).toBe(MIN_POOL_ADA + 1_000_000_000n - a);
    expect(poolOut.datum.totalLiquidity).toBe(view.datum.totalLiquidity - lp);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });

  it("deposit then withdraw in one batch chains the pool state", () => {
    const { view, lpAsset } = freshPool();
    const dep = planDeposit(view, 100_000_000n, 500_000n, opts);
    const wd = planWithdraw(view, 1000n, opts);
    const { poolOut } = applyOrders(view, [
      { datum: order(lpAsset, { type: "Deposit", amount: { type: "Specific", amountA: dep.amountA, amountB: dep.amountB }, minimumLp: dep.minimumLp, killable: false }), value: dep.orderValue },
      { datum: order(lpAsset, { type: "Withdraw", amount: { type: "Specific", lp: 1000n }, minimumA: wd.minimumA, minimumB: wd.minimumB, killable: false }), value: wd.orderValue },
    ]);
    expect(poolOut.datum.totalLiquidity).toBe(view.datum.totalLiquidity + dep.expectedLp - 1000n);
    expect(() => viewPool(poolOut.datum, poolOut.value, lpAsset, MSP)).not.toThrow();
  });
});

describe("Plutus data", () => {
  it("OrderDatum encodes field by field as types.ak declares and reads back", () => {
    const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
    const o = order(lpAsset, { type: "Deposit", amount: { type: "Specific", amountA: 5n, amountB: 7n }, minimumLp: 3n, killable: true });
    const ownerAddr = address(OWNER.payment, OWNER.stake);
    const expected = Data.constr(0n, [
      Data.constr(0n, [Data.bytearray(OWNER.payment.hash)]), // OAMSignature
      ownerAddr,
      Data.constr(0n, []), // EODNoDatum
      ownerAddr,
      Data.constr(0n, []),
      asset(lpAsset),
      Data.constr(4n, [Data.constr(0n, [Data.int(5n), Data.int(7n)]), Data.int(3n), Data.constr(1n, [])]),
      Data.int(2_000_000n),
      Data.constr(1n, []), // no expiry
    ]);
    const cbor = (d: Data.Data) => CBOR.toCBORBytes(d as never);
    expect(cbor(orderDatum(o))).toEqual(cbor(expected));
    expect(decodeOrderDatum(orderDatum(o))).toEqual({ ...o, expiry: undefined });

    const w = order(lpAsset, { type: "Withdraw", amount: { type: "Specific", lp: 9n }, minimumA: 1n, minimumB: 2n, killable: false });
    expect(decodeOrderDatum(orderDatum(w))).toEqual({ ...w, expiry: undefined });
  });

  it("reads an expiry in aiken's tuple-as-list form and refuses the two-field form the scripts can't read", () => {
    const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
    const base = orderDatum(order(lpAsset, { type: "Withdraw", amount: { type: "All", deductedLp: 0n }, minimumA: 1n, minimumB: 1n, killable: false }));
    const withExpiry = (e: Data.Data) => Data.constr(0n, [...(base as unknown as { fields: readonly Data.Data[] }).fields.slice(0, 8), e]);
    expect(decodeOrderDatum(withExpiry(Data.constr(0n, [Data.list([Data.int(123n), Data.int(1n)])]))).expiry).toEqual({ time: 123n, maxTip: 1n });
    expect(() => decodeOrderDatum(withExpiry(Data.constr(0n, [Data.int(456n), Data.int(1n)])))).toThrow(/tuple-as-list/);
  });

  it("PoolDatum reads back", () => {
    const { view } = freshPool();
    expect(decodePoolDatum(poolDatum(view.datum))).toEqual(view.datum);
  });

  it("PoolBatchingRedeemer: indexes as bytes, no pool indexes, one None vol fee", () => {
    const r = poolBatchingRedeemer({ batcherIndex: 0n, ordersFee: [2_000_000n, 1n], inputIndexes: [1, 0] });
    const expected = Data.constr(0n, [
      Data.int(0n),
      Data.list([Data.int(2_000_000n), Data.int(1n)]),
      Data.bytearray("0100"),
      Data.constr(1n, []),
      Data.list([Data.constr(1n, [])]),
    ]);
    expect(CBOR.toCBORBytes(r as never)).toEqual(CBOR.toCBORBytes(expected as never));
  });
});
