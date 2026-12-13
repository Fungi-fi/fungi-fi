// Offline checks for the trading simulator's decisions (spec/devnet-simulation.md).
import { Address, ScriptHash, TransactionHash, UTxO } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import type { OrderDatum } from "./data.js";
import { seededRandom } from "./devnet-traders.js";
import { viewPool, type Value } from "./liquidity.js";
import { ADA, planPool, unitOf } from "./pool.js";
import {
  buyChance,
  DEFAULT_TRADE_RULES,
  drawTrade,
  nextArrivalMs,
  ORDER_OVERHEAD,
  selectFillable,
  spotPrice,
  summarise,
  type SimEvent,
} from "./trade-sim.js";
import { toAssets, type OrderUtxo, type PoolUtxo } from "./txs.js";

const AUTHEN = "cc".repeat(28);
const TOKEN = { policyId: "aa".repeat(28), tokenName: "" };
const MSP = { policyId: AUTHEN, tokenName: "4d5350" };
const OWNER = { payment: { type: "Key" as const, hash: "11".repeat(28) }, stake: undefined };

/** A 1,000,000 ADA / 3,000,000,000,000 token pool: 1/3 lovelace per unit. */
function pool(): PoolUtxo {
  const plan = planPool(
    { assetA: ADA, amountA: 1_000_000_000_000n, assetB: TOKEN, amountB: 3_000_000_000_000n, baseFeeNumerator: 30n },
    "bb".repeat(28),
  );
  const lpAsset = { policyId: AUTHEN, tokenName: plan.lpName };
  const value: Value = { lovelace: plan.poolLovelace, [unitOf(TOKEN)]: plan.amountB, [unitOf(lpAsset)]: plan.poolLp, [unitOf(MSP)]: 1n };
  return {
    utxo: new UTxO.UTxO({
      transactionId: TransactionHash.fromHex("00".repeat(32)),
      index: 0n,
      address: new Address.Address({ networkId: 0, paymentCredential: ScriptHash.fromHex("33".repeat(28)) }),
      assets: toAssets(value),
    }),
    view: viewPool(plan.datum, value, lpAsset, MSP),
  };
}

function buyOrder(p: PoolUtxo, tx: string, amountIn: bigint, minimumReceive: bigint): OrderUtxo {
  const datum: OrderDatum = {
    canceller: { type: "Signature", hash: OWNER.payment.hash },
    refundReceiver: OWNER,
    refundReceiverDatum: { type: "NoDatum" },
    successReceiver: OWNER,
    successReceiverDatum: { type: "NoDatum" },
    lpAsset: p.view.lpAsset,
    step: { type: "SwapExactIn", aToB: true, amount: { type: "Specific", amountIn }, minimumReceive, killable: false },
    maxBatcherFee: 2_000_000n,
  };
  return {
    utxo: new UTxO.UTxO({
      transactionId: TransactionHash.fromHex(tx.repeat(64 / tx.length)),
      index: 0n,
      address: new Address.Address({ networkId: 0, paymentCredential: ScriptHash.fromHex("22".repeat(28)) }),
      assets: toAssets({ lovelace: amountIn + ORDER_OVERHEAD }),
    }),
    datum,
  };
}

const RICH = { lovelace: 10_000_000_000n, token: 50_000_000_000n };

describe("drawing a trade", () => {
  it("the same seed gives the same trades", () => {
    const p = pool();
    const draw = (seed: string) => {
      const rng = seededRandom(seed);
      return Array.from({ length: 20 }, () => drawTrade(rng, RICH, p.view, spotPrice(p.view)));
    };
    expect(draw("s1")).toEqual(draw("s1"));
    expect(draw("s1")).not.toEqual(draw("s2"));
  });

  it("stays within the value range, the share cap and the ADA floor", () => {
    const p = pool();
    const rng = seededRandom("caps");
    for (let i = 0; i < 500; i++) {
      const t = drawTrade(rng, RICH, p.view, spotPrice(p.view))!;
      expect(t.adaValue).toBeGreaterThanOrEqual(4.9);
      expect(t.adaValue).toBeLessThanOrEqual(2_000.1);
      if (!t.aToB) expect(t.amountIn).toBeLessThanOrEqual(RICH.token / 2n);
    }
    const poor = { lovelace: DEFAULT_TRADE_RULES.adaFloor + ORDER_OVERHEAD + 3_000_000n, token: 0n };
    for (let i = 0; i < 200; i++) {
      const t = drawTrade(rng, poor, p.view, spotPrice(p.view));
      if (t) expect(t.amountIn).toBeLessThanOrEqual(3_000_000n);
    }
    expect(drawTrade(rng, { lovelace: DEFAULT_TRADE_RULES.adaFloor, token: 10n ** 12n }, p.view, spotPrice(p.view))).toBeNull();
  });

  it("pushes the price one way with a trend, wherever it is", () => {
    const p = pool();
    const buys = (trend: "up" | "down", anchor: number) => {
      const rng = seededRandom("trend");
      return Array.from({ length: 500 }, () => drawTrade(rng, RICH, p.view, anchor, { ...DEFAULT_TRADE_RULES, trend })!).filter((t) => t.aToB).length;
    };
    expect(buys("up", spotPrice(p.view) / 2)).toBeGreaterThan(420);
    expect(buys("down", spotPrice(p.view) * 2)).toBeLessThan(80);
  });

  it("never sells a token the trader doesn't hold", () => {
    const p = pool();
    const rng = seededRandom("no-token");
    for (let i = 0; i < 300; i++) expect(drawTrade(rng, { lovelace: RICH.lovelace, token: 0n }, p.view, spotPrice(p.view))!.aToB).toBe(true);
  });

  it("leans back toward the anchor price, and is even without one", () => {
    expect(buyChance(1, 1, 5)).toBeCloseTo(0.5);
    expect(buyChance(1.02, 1, 5)).toBeLessThan(0.5); // above the anchor: sell more
    expect(buyChance(0.98, 1, 5)).toBeGreaterThan(0.5);
    expect(buyChance(10, 1, 5)).toBe(0.1);
    expect(buyChance(0.1, 1, 5)).toBe(0.9);
    expect(buyChance(1.5, 1, 0)).toBe(0.5);

    const p = pool();
    const buys = (anchorFactor: number, strength: number) => {
      const rng = seededRandom("lean");
      const rules = { ...DEFAULT_TRADE_RULES, anchorStrength: strength };
      let n = 0;
      for (let i = 0; i < 2_000; i++) if (drawTrade(rng, RICH, p.view, spotPrice(p.view) * anchorFactor, rules)!.aToB) n++;
      return n / 2_000;
    };
    expect(buys(1.05, 5)).toBeGreaterThan(0.65); // price below the anchor: mostly buys
    expect(buys(0.95, 5)).toBeLessThan(0.35);
    expect(Math.abs(buys(0.95, 0) - 0.5)).toBeLessThan(0.05);
  });
});

describe("arrivals", () => {
  it("average to the rate", () => {
    const rng = seededRandom("poisson");
    let total = 0;
    for (let i = 0; i < 5_000; i++) total += nextArrivalMs(rng, 20);
    expect(total / 5_000).toBeGreaterThan(2_850);
    expect(total / 5_000).toBeLessThan(3_150);
    expect(() => nextArrivalMs(rng, 0)).toThrow();
  });
});

describe("choosing the orders of a batch", () => {
  it("leaves pending an order whose minimum the earlier ones pushed out of reach", () => {
    const p = pool();
    // 1000 ADA buys about 2,991,000,000 units alone; after a 100,000 ADA buy it gets far less.
    const big = buyOrder(p, "01", 100_000_000_000n, 1n);
    const tight = buyOrder(p, "02", 1_000_000_000n, 2_980_000_000n);
    const loose = buyOrder(p, "03", 1_000_000_000n, 1n);
    const { kept, skipped } = selectFillable(p, [big, tight, loose], 0n, 10);
    expect(kept).toEqual([big, loose]);
    expect(skipped.map((s) => s.order)).toEqual([tight]);
    // Alone, the tight order fills.
    expect(selectFillable(p, [tight], 0n, 10).kept).toEqual([tight]);
  });

  it("takes at most `max` orders", () => {
    const p = pool();
    const orders = ["01", "02", "03", "04"].map((h) => buyOrder(p, h, 10_000_000n, 1n));
    expect(selectFillable(p, orders, 0n, 2).kept).toEqual(orders.slice(0, 2));
  });
});

describe("the summary", () => {
  it("counts this run's orders, fills, cancels and fill times", () => {
    const ev: SimEvent[] = [
      { type: "start", at: 0, seed: "s", pool: "lp", price: 1, growth: "1000" },
      { type: "order", at: 1_000, account: 5, ref: "a#0", aToB: true, amountIn: "1", minimumReceive: "1", adaValue: 10, inFlight: 1 },
      { type: "order", at: 2_000, account: 6, ref: "b#0", aToB: false, amountIn: "1", minimumReceive: "1", adaValue: 20, inFlight: 1 },
      { type: "order", at: 3_000, account: 7, ref: "c#0", aToB: true, amountIn: "1", minimumReceive: "1", adaValue: 30, inFlight: 1 },
      { type: "batch", at: 5_000, tx: "t1", orders: ["a#0", "b#0", "x#0"], skipped: 1, price: 1.01, fee: "1" },
      { type: "cancel", at: 9_000, account: 7, tx: "t2", orders: ["c#0"] },
      { type: "error", at: 9_500, who: "batcher", message: "m" },
    ];
    const s = summarise(ev, { at: 10_000, price: 1.02, growth: 1_001n });
    expect(s).toMatchObject({ seconds: 10, ordersPlaced: 3, ordersFilled: 2, ordersCancelled: 1, batches: 1, ordersPerBatch: 3, buys: 2, sells: 1, volumeAda: 60, priceStart: 1, priceEnd: 1.02, errors: 1 });
    expect(s.fillSeconds).toEqual({ median: 4, p90: 4 });
    expect(s.growth).toBeCloseTo(0.001);
  });
});
