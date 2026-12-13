// The devnet trading simulator's decisions (spec/devnet-simulation.md): which
// trade a random trader makes, when the next order arrives, which pending
// orders a batch can fill, and the run's summary. Pure: no wallet, no chain;
// simulate.ts does the I/O.
import { growthIndex } from "./fees.js";
import { DEFAULT_MAX_BATCHER_FEE, DEFAULT_OUTPUT_ADA, type PoolView } from "./liquidity.js";
import { planBatch, type OrderUtxo, type PoolUtxo } from "./txs.js";

export type TradeRules = {
  /** A trade's value in whole ADA, drawn log-uniformly from [minAda, maxAda]. */
  minAda: number;
  maxAda: number;
  /** The most of a trader's input-side holding one order may take. */
  maxShare: number;
  /** ADA a trader always keeps for fees, batcher fees and min-ADA (lovelace). */
  adaFloor: bigint;
  /** How hard the direction leans back to the anchor price: 0 is a pure random walk. */
  anchorStrength: number;
  /** Push the price one way instead: 9 trades in 10 buy the token (up), or sell it (down). */
  trend?: "up" | "down";
  /** Slippage choices (basis points) and their weights. */
  slippage: readonly { bps: bigint; weight: number }[];
};

export const DEFAULT_TRADE_RULES: TradeRules = {
  minAda: 5,
  maxAda: 2_000,
  maxShare: 0.5,
  adaFloor: 50_000_000n,
  anchorStrength: 5,
  slippage: [
    { bps: 50n, weight: 0.5 },
    { bps: 100n, weight: 0.35 },
    { bps: 200n, weight: 0.15 },
  ],
};

/** ADA an order carries beside a swap's input: the max batcher fee and the output's ADA. */
export const ORDER_OVERHEAD = DEFAULT_MAX_BATCHER_FEE + DEFAULT_OUTPUT_ADA;

/** What the trader holds of the pool's two assets, in the smallest unit. */
export type Holdings = { lovelace: bigint; token: bigint };

/** A trade: aToB pays ADA (asset A) for the token (asset B). */
export type Trade = { aToB: boolean; amountIn: bigint; slippageBps: bigint; adaValue: number };

/** The pool's price of one token unit in lovelace (A per B). Needs an ADA/token pool. */
export function spotPrice(view: PoolView): number {
  if (view.datum.assetA.policyId !== "") throw new Error("the simulator trades on an ADA pool (asset A is ADA)");
  return Number(view.datum.reserveA) / Number(view.datum.reserveB);
}

/** Chance that a trade buys the token, leaning toward bringing the price back to `anchor`. */
export function buyChance(price: number, anchor: number, strength: number): number {
  const p = 0.5 - strength * Math.log(price / anchor);
  return Math.min(0.9, Math.max(0.1, p));
}

function pickSlippage(rng: () => number, rules: TradeRules): bigint {
  const total = rules.slippage.reduce((s, x) => s + x.weight, 0);
  let r = rng() * total;
  for (const s of rules.slippage) {
    r -= s.weight;
    if (r < 0) return s.bps;
  }
  return rules.slippage[rules.slippage.length - 1]!.bps;
}

/**
 * One random swap for a trader against the pool, or null when the trader can't
 * afford one. The value is drawn log-uniformly in ADA; the direction leans
 * toward the anchor price; a trader holding none of the token buys. Every draw
 * is made whatever the outcome, so one trader's draws don't shift the next's.
 */
export function drawTrade(
  rng: () => number,
  held: Holdings,
  view: PoolView,
  anchor: number,
  rules: TradeRules = DEFAULT_TRADE_RULES,
): Trade | null {
  const adaValue = Math.round(Math.exp(Math.log(rules.minAda) + rng() * (Math.log(rules.maxAda) - Math.log(rules.minAda))));
  const chance = rules.trend ? { up: 0.9, down: 0.1 }[rules.trend] : buyChance(spotPrice(view), anchor, rules.anchorStrength);
  const wantBuy = rng() < chance;
  const slippageBps = pickSlippage(rng, rules);
  const spendable = held.lovelace - rules.adaFloor - ORDER_OVERHEAD;
  if (spendable <= 0n) return null;
  const lovelace = BigInt(adaValue) * 1_000_000n;

  const buy = wantBuy || held.token <= 0n;
  if (buy) {
    const cap = minBig(spendable, BigInt(Math.floor(Number(held.lovelace) * rules.maxShare)));
    const amountIn = minBig(lovelace, cap);
    return amountIn > 0n ? { aToB: true, amountIn, slippageBps, adaValue: Number(amountIn) / 1e6 } : null;
  }
  // The token amount worth `lovelace` at the spot price.
  const units = (lovelace * view.datum.reserveB) / view.datum.reserveA;
  const cap = BigInt(Math.floor(Number(held.token) * rules.maxShare));
  const amountIn = minBig(units, cap);
  if (amountIn <= 0n) return null;
  return { aToB: false, amountIn, slippageBps, adaValue: Number((amountIn * view.datum.reserveA) / view.datum.reserveB) / 1e6 };
}

const minBig = (a: bigint, b: bigint) => (a < b ? a : b);

/** Time to the next order of a Poisson process at `ratePerMin` (exponential, in ms). */
export function nextArrivalMs(rng: () => number, ratePerMin: number): number {
  if (!(ratePerMin > 0)) throw new Error("the order rate must be positive");
  return (-Math.log(1 - rng()) * 60_000) / ratePerMin;
}

/**
 * The orders one batch can fill, greedily in the order given (processing
 * order): an order is kept when the batch still plans with it added. An order
 * whose minimum can no longer be met (its slippage was exceeded) is left
 * pending, as Minswap's batcher leaves it, and so is one that has expired.
 */
export function selectFillable(pool: PoolUtxo, orders: readonly OrderUtxo[], time: bigint, max: number) {
  const kept: OrderUtxo[] = [];
  const skipped: { order: OrderUtxo; reason: string }[] = [];
  for (const o of orders) {
    if (kept.length >= max) break;
    try {
      planBatch(pool, [...kept, o], time);
      kept.push(o);
    } catch (err) {
      skipped.push({ order: o, reason: (err as Error).message });
    }
  }
  return { kept, skipped };
}

// ---------------------------------------------------------------------------
// Events and the summary
// ---------------------------------------------------------------------------

/** `token` is the label of the pool's token, as a run can trade on several pools. */
export type SimEvent =
  | { type: "start"; at: number; token?: string; seed: string; pool: string; price: number; growth: string }
  | { type: "order"; at: number; token?: string; account: number; ref: string; aToB: boolean; amountIn: string; minimumReceive: string; adaValue: number; inFlight: number }
  | { type: "batch"; at: number; token?: string; tx: string; orders: string[]; skipped: number; price: number; fee: string }
  | { type: "cancel"; at: number; account: number; tx: string; orders: string[] }
  | { type: "error"; at: number; who: string; message: string }
  | { type: "stop"; at: number; token?: string; reason: string; price: number; growth: string };

export type Summary = {
  seconds: number;
  ordersPlaced: number;
  ordersFilled: number;
  ordersCancelled: number;
  batches: number;
  ordersPerBatch: number;
  fillSeconds: { median: number; p90: number } | null;
  buys: number;
  sells: number;
  volumeAda: number;
  priceStart: number;
  priceEnd: number;
  growth: number;
  errors: number;
};

const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))]!;
};

/** The run's totals from its events (only orders this run placed count as placed, filled or cancelled). */
export function summarise(events: readonly SimEvent[], end: { at: number; price: number; growth: bigint }): Summary {
  const start = events.find((e) => e.type === "start");
  const placedAt = new Map<string, number>();
  let buys = 0;
  let sells = 0;
  let volumeAda = 0;
  const fills: number[] = [];
  let batches = 0;
  let batchedOrders = 0;
  let cancelled = 0;
  let errors = 0;
  for (const e of events) {
    if (e.type === "order") {
      placedAt.set(e.ref, e.at);
      if (e.aToB) buys++;
      else sells++;
      volumeAda += e.adaValue;
    } else if (e.type === "batch") {
      batches++;
      batchedOrders += e.orders.length;
      for (const r of e.orders) {
        const t = placedAt.get(r);
        if (t !== undefined) fills.push((e.at - t) / 1000);
      }
    } else if (e.type === "cancel") {
      cancelled += e.orders.filter((r) => placedAt.has(r)).length;
    } else if (e.type === "error") errors++;
  }
  const g0 = start ? BigInt(start.growth) : end.growth;
  return {
    seconds: start ? (end.at - start.at) / 1000 : 0,
    ordersPlaced: placedAt.size,
    ordersFilled: fills.length,
    ordersCancelled: cancelled,
    batches,
    ordersPerBatch: batches ? batchedOrders / batches : 0,
    fillSeconds: fills.length ? { median: quantile(fills, 0.5), p90: quantile(fills, 0.9) } : null,
    buys,
    sells,
    volumeAda,
    priceStart: start?.price ?? end.price,
    priceEnd: end.price,
    growth: g0 > 0n ? Number(end.growth - g0) / Number(g0) : 0,
    errors,
  };
}

/** The events of one of the run's pools. Cancels are kept, as their orders tell them apart, and errors belong to none. */
export const eventsOf = (events: readonly SimEvent[], token: string) =>
  events.filter((e) => e.type === "cancel" || (e.type !== "error" && e.token === token));

/** The pool's growth index (fees.ts), for the start and stop events. */
export const poolGrowth = (view: PoolView) => growthIndex(view.datum);
