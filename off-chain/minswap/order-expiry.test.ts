// Offline checks for order expiry: the datum encoding, the batch's time
// check, and the refunds an expired-order cancel pays. No wallet, no devnet.
//
// The datum form Constr 0 [[expired_time, max_tip]] is the one the deployed
// expired-order-cancel and order scripts accepted when run with aiken's UPLC
// evaluator; Constr 0 [expired_time, max_tip] failed both (spec/minswap-order-expiry.md).
import { Address, Assets, CBOR, Data, DatumHash, ScriptHash, TransactionHash, UTxO } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { decodeOrderDatum, orderDatum, OrderRedeemer, type OrderDatum } from "./data.js";
import { applyOrders, batchTimeApproximation, isLive, viewPool, type Value } from "./liquidity.js";
import { ADA, planPool, unitOf } from "./pool.js";
import { batchValidity, planExpiredRefunds, toAssets, type OrderUtxo } from "./txs.js";

const AUTHEN = "cc".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "01" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: undefined };
const ORDER_SCRIPT = "22".repeat(28);

function freshPool() {
  const plan = planPool({ assetA: ADA, amountA: 1_000_000_000n, assetB: TOKEN, amountB: 5_000_000n, baseFeeNumerator: 30n }, "bb".repeat(28));
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = { lovelace: plan.poolLovelace, [unitOf(TOKEN)]: plan.amountB, [unitOf(lpAsset)]: plan.poolLp, [unitOf(MSP)]: 1n };
  return { view: viewPool(plan.datum, value, lpAsset, MSP), lpAsset };
}

const order = (lpAsset: { policyId: string; tokenName: string }, expiry?: OrderDatum["expiry"]): OrderDatum => ({
  canceller: { type: "Signature", hash: OWNER.payment.hash },
  refundReceiver: OWNER,
  refundReceiverDatum: { type: "NoDatum" },
  successReceiver: OWNER,
  successReceiverDatum: { type: "NoDatum" },
  lpAsset,
  step: { type: "SwapExactIn", aToB: true, amount: { type: "Specific", amountIn: 10_000_000n }, minimumReceive: 1n, killable: false },
  maxBatcherFee: 2_000_000n,
  expiry,
});
const swapValue = { lovelace: 14_000_000n };

function orderUtxo(txHash: string, index: bigint, datum: OrderDatum, value: Value): OrderUtxo {
  return {
    utxo: new UTxO.UTxO({
      transactionId: TransactionHash.fromHex(txHash),
      index,
      address: new Address.Address({ networkId: 0, paymentCredential: ScriptHash.fromHex(ORDER_SCRIPT) }),
      assets: toAssets(value),
    }),
    datum,
  };
}

describe("expiry in the order datum", () => {
  it("encodes Some((time, tip)) as Constr 0 [[time, tip]] (aiken v1.0 tuple-as-list) and reads back", () => {
    const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
    const o = order(lpAsset, { time: 1_000n, maxTip: 500_000n });
    const field = (orderDatum(o) as unknown as { fields: readonly Data.Data[] }).fields[8]!;
    const expected = Data.constr(0n, [Data.list([Data.int(1_000n), Data.int(500_000n)])]);
    expect(CBOR.toCBORBytes(field as never)).toEqual(CBOR.toCBORBytes(expected as never));
    expect(decodeOrderDatum(orderDatum(o))).toEqual(o);
    expect(decodeOrderDatum(orderDatum(order(lpAsset))).expiry).toBeUndefined();
  });

  it("refuses a negative time or tip", () => {
    expect(() => orderDatum(order({ policyId: AUTHEN, tokenName: "dd" }, { time: -1n, maxTip: 0n }))).toThrow(/non-negative/);
  });

  it("CancelExpiredOrderByAnyone is OrderRedeemer constructor 2", () => {
    expect(CBOR.toCBORBytes(OrderRedeemer.CancelExpiredOrderByAnyone() as never)).toEqual(CBOR.toCBORBytes(Data.constr(2n, []) as never));
  });
});

describe("batching an order with an expiry", () => {
  it("the batch time is the validity range's midpoint, and the range is at most 10 minutes", () => {
    expect(batchTimeApproximation(1_000n, 301_000n)).toBe(151_000n);
    expect(batchTimeApproximation(0n, 600_000n)).toBe(300_000n);
    expect(() => batchTimeApproximation(0n, 600_001n)).toThrow(/10 minutes/);
    expect(() => batchTimeApproximation(5n, 5n)).toThrow();
  });

  it("an order is live up to and including its expiry", () => {
    const o = order({ policyId: AUTHEN, tokenName: "dd" }, { time: 100n, maxTip: 0n });
    expect(isLive(o, 100n)).toBe(true);
    expect(isLive(o, 101n)).toBe(false);
    expect(isLive(order({ policyId: AUTHEN, tokenName: "dd" }), 10n ** 15n)).toBe(true);
  });

  it("applies a live order, refuses an expired one, and needs a time when an order has an expiry", () => {
    const { view, lpAsset } = freshPool();
    const o = { datum: order(lpAsset, { time: 1_000n, maxTip: 0n }), value: swapValue };
    expect(applyOrders(view, [o], 1_000n).results[0]!.applied.outcome).toBe("filled");
    expect(() => applyOrders(view, [o], 1_001n)).toThrow(/expired/);
    expect(() => applyOrders(view, [o])).toThrow(/known time/);
    // no expiry: no time needed
    expect(applyOrders(view, [{ datum: order(lpAsset), value: swapValue }]).results[0]!.applied.outcome).toBe("filled");
  });
});

describe("returning expired orders", () => {
  const lpAsset = { policyId: AUTHEN, tokenName: "dd".repeat(32) };
  const now = 1_000_000n;

  it("pays refunds in ledger input order, keeping every token and at most the max tip", () => {
    const later = orderUtxo("bb".repeat(32), 0n, order(lpAsset, { time: 10n, maxTip: 300_000n }), { lovelace: 4_000_000n, [unitOf(TOKEN)]: 7n });
    const first = orderUtxo("aa".repeat(32), 1n, order(lpAsset, { time: 10n, maxTip: 0n }), swapValue);
    const second = orderUtxo("aa".repeat(32), 2n, order(lpAsset, { time: 10n, maxTip: 50_000_000n }), swapValue);
    const { from, refunds } = planExpiredRefunds([later, second, first], now);
    expect(from).toBe(now - 1_000n);
    expect(refunds.map((r) => r.order)).toEqual([first, second, later]);
    expect(refunds.map((r) => r.tip)).toEqual([0n, 14_000_000n, 300_000n]); // a tip can't exceed the order's lovelace
    expect(refunds[2]!.value).toEqual({ lovelace: 3_700_000n, [unitOf(TOKEN)]: 7n });
    expect(Assets.getByUnit(toAssets(refunds[0]!.value), "lovelace")).toBe(14_000_000n);
  });

  it("refuses an order without an expiry and one not yet expired", () => {
    const none = orderUtxo("aa".repeat(32), 0n, order(lpAsset), swapValue);
    expect(() => planExpiredRefunds([none], now)).toThrow(/no expiry/);
    // the lower bound may round down a slot: the expiry must be over a second before `from`
    const edge = orderUtxo("aa".repeat(32), 0n, order(lpAsset, { time: now - 2_000n, maxTip: 0n }), swapValue);
    expect(() => planExpiredRefunds([edge], now)).toThrow(/not yet expired/);
    const ok = orderUtxo("aa".repeat(32), 0n, order(lpAsset, { time: now - 2_001n, maxTip: 0n }), swapValue);
    expect(planExpiredRefunds([ok], now).refunds).toHaveLength(1);
    expect(() => planExpiredRefunds([], now)).toThrow(/no orders/);
  });

  it("attaches a script refund receiver's datum, as validate_cancel_expired_orders requires", () => {
    const SCRIPT = { payment: { type: "Script" as const, hash: "33".repeat(28) }, stake: undefined };
    const datum = Data.constr(0n, [Data.bytearray("fe")]);
    const hash = DatumHash.toHex(Data.toDatumHash(datum));
    const withRefund = (refundReceiver: typeof OWNER | typeof SCRIPT, refundReceiverDatum: OrderDatum["refundReceiverDatum"]) =>
      orderUtxo("aa".repeat(32), 0n, { ...order(lpAsset, { time: 10n, maxTip: 0n }), refundReceiver, refundReceiverDatum }, swapValue);

    // a key receiver's datum is never checked: none is attached
    expect(planExpiredRefunds([withRefund(OWNER, { type: "DatumHash", hash })], now).refunds[0]!.datum).toBeUndefined();
    // script receivers: NoDatum → none, DatumHash → that hash, InlineDatum → the full datum
    expect(planExpiredRefunds([withRefund(SCRIPT, { type: "NoDatum" })], now).refunds[0]!.datum).toBeUndefined();
    const byHash = planExpiredRefunds([withRefund(SCRIPT, { type: "DatumHash", hash })], now).refunds[0]!.datum;
    expect(byHash?._tag === "DatumHash" && DatumHash.toHex(byHash)).toBe(hash);
    const inline = withRefund(SCRIPT, { type: "InlineDatum", hash });
    const resolved = planExpiredRefunds([inline], now, (h) => (h === hash ? datum : undefined)).refunds[0]!.datum;
    expect(resolved?._tag === "InlineDatum" && Data.toCBORHex(resolved.data)).toBe(Data.toCBORHex(datum));
    // an inline datum known only by its hash can't be attached
    expect(() => planExpiredRefunds([inline], now)).toThrow(/inline datum .* is unknown/);
  });
});

describe("the batch's validity range", () => {
  const now = 1_000_000_000n;

  it("is mainnet's 540 s from now − 20 s when the horizon is far (mainnet, preprod: 36 h)", () => {
    expect(batchValidity(now)).toEqual({ from: now - 20_000n, to: now + 520_000n });
    expect(batchValidity(now, 129_600_000n)).toEqual({ from: now - 20_000n, to: now + 520_000n });
  });

  it("ends 30 s inside a short forecast horizon (the devnet's 300 s)", () => {
    const { from, to } = batchValidity(now, 300_000n);
    expect(from).toBe(now - 20_000n);
    expect(to).toBe(now + 270_000n);
    expect(batchTimeApproximation(from, to)).toBe(now + 125_000n);
    expect(() => batchValidity(now, 10_000n)).toThrow(/horizon/); // no room left after the margin
  });
});
