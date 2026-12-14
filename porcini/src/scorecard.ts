// Did a position make money, and why? (spec/porcini.md, "Scorecard and backtest").
//
// A position's result splits into parts that add up exactly to its profit:
//
//   profit = cashOutNow − deposited − entry order cost
//          = −entryCost + feesEarned + priceEffect − exitCost
//
//   entryCost    what the deposit itself lost: its internal swap and price impact,
//                plus the deposit order's batcher and network fee
//   feesEarned   the part of today's value that trading fees added (growth index)
//   priceEffect  what price moves did to it, including impermanent loss
//   exitCost     what zapping out to ADA now would lose, plus that order's fees
//
// Pure: pool states in, a report out. The baseline is "just keep the ADA".
import type { PoolRow } from "./db.js";
import { floorDiv, growthIndex } from "./math.js";
import { poolFromRow, positionValue, quoteZapOut, type Pool } from "./quote.js";
import { allocate, DEFAULT_SETTINGS, orderCost, rankPools, type StrategySettings } from "./strategy.js";
import { fallFrom, poolYield, type Fall } from "./yield.js";

const DAY_MS = 86_400_000n;
/** Fees at or below this many lovelace are rounding noise. */
const FEE_DUST = 10n;

export type PositionReport = {
  poolId: string;
  lp: bigint;
  entryAt: string;
  nowAt: string;
  elapsedMs: number;
  deposited: bigint;
  valueAtEntry: bigint;
  valueNow: bigint;
  /** What zapping out to ADA would pay now, less that order's fees. */
  cashOutNow: bigint;
  entryCost: bigint;
  feesEarned: bigint;
  priceEffect: bigint;
  exitCost: bigint;
  profit: bigint;
  /** profit / deposited, for display. */
  profitPct: number;
  /** Fees earned per day at the rate so far; null over no time. */
  feesPerDay: bigint | null;
  /** Days of fees, at that rate, that pay for getting in and out. Null with no fees. */
  breakEvenDays: number | null;
  verdict: string;
  /** The same in ADA, as decimal strings, to read at a glance. */
  summary: Record<string, string>;
};

/** Lovelace as ADA: "1,234.56", up to 6 decimals, at least 2. */
export function fmtAda(lovelace: bigint): string {
  const neg = lovelace < 0n;
  const x = neg ? -lovelace : lovelace;
  const whole = (x / 1_000_000n).toLocaleString("en-US");
  const frac = (x % 1_000_000n).toString().padStart(6, "0").replace(/0{1,4}$/, "");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/**
 * The report for `lp` LP of a pool, deposited as `deposited` lovelace of ADA at
 * `entry` (the pool's state just after the deposit), valued at `now`.
 */
export function positionReport(
  entry: { pool: Pool; at: string },
  now: { pool: Pool; at: string },
  lp: bigint,
  deposited: bigint,
  s: StrategySettings = DEFAULT_SETTINGS,
): PositionReport {
  if (entry.pool.poolId !== now.pool.poolId) throw new Error("entry and now are different pools");
  if (lp <= 0n) throw new Error("the LP held must be positive");
  const elapsedMs = Date.parse(now.at) - Date.parse(entry.at);
  if (elapsedMs < 0) throw new Error("the entry is after now");

  const valueAtEntry = positionValue(entry.pool, lp).valueA;
  const valueNow = positionValue(now.pool, lp).valueA;
  const g0 = growthIndex(entry.pool);
  const g1 = growthIndex(now.pool);
  const withoutFees = floorDiv(valueNow * g0, g1);
  const cashOutNow = quoteZapOut(now.pool, false, lp, { slippageBps: s.slippageBps, maxBatcherFee: s.maxBatcherFee, outputAda: s.outputAda }).expectedOut - orderCost(s);

  const entryCost = deposited + orderCost(s) - valueAtEntry;
  const feesEarned = valueNow - withoutFees;
  const priceEffect = withoutFees - valueAtEntry;
  const exitCost = valueNow - cashOutNow;
  const profit = cashOutNow - deposited - orderCost(s);

  // A few lovelace either way is the integer rounding in the growth index, not a fee.
  const feesPerDay = elapsedMs > 0 && feesEarned > FEE_DUST ? (feesEarned * DAY_MS) / BigInt(elapsedMs) : elapsedMs > 0 ? 0n : null;
  const breakEvenDays = feesPerDay !== null && feesPerDay > 0n ? Number(entryCost + exitCost) / Number(feesPerDay) : null;

  let verdict: string;
  if (profit > 0n && feesEarned < entryCost + exitCost) {
    verdict = `in profit (+${fmtAda(profit)} ADA) only because the token's price moved (${fmtAda(priceEffect)} ADA); fees (${fmtAda(feesEarned)}) haven't covered the costs (${fmtAda(entryCost + exitCost)}) yet`;
  } else if (profit > 0n) verdict = `making money: +${fmtAda(profit)} ADA if cashed out now`;
  else if (feesPerDay !== null && feesPerDay > 0n) {
    const days = Number(-profit) / Number(feesPerDay);
    verdict = `not yet: fees so far ${fmtAda(feesEarned)} ADA, costs ${fmtAda(entryCost + exitCost)} ADA; ≈ ${days.toFixed(2)} more days of fees at this rate to break even`;
  } else verdict = `not yet: no fees earned so far (is anyone trading in this pool?)`;

  const report = {
    poolId: now.pool.poolId,
    lp,
    entryAt: entry.at,
    nowAt: now.at,
    elapsedMs,
    deposited,
    valueAtEntry,
    valueNow,
    cashOutNow,
    entryCost,
    feesEarned,
    priceEffect,
    exitCost,
    profit,
    profitPct: Number(profit) / Number(deposited),
    feesPerDay,
    breakEvenDays,
    verdict,
  };
  return { ...report, summary: summarise(report) };
}

/** A gain as "+x", a loss as "-x". */
const signed = (x: bigint) => (x >= 0n ? "+" : "") + fmtAda(x);

function summarise(r: Omit<PositionReport, "summary">): Record<string, string> {
  return {
    "put in": fmtAda(r.deposited),
    "fees earned": signed(r.feesEarned),
    "price effect": signed(r.priceEffect),
    "cost to get in": signed(-r.entryCost),
    "cost to get out": signed(-r.exitCost),
    "cash-out value now": fmtAda(r.cashOutNow),
    profit: signed(r.profit) + ` (${(r.profitPct * 100).toFixed(4)}%)`,
    "fees per day": r.feesPerDay === null ? "n/a" : fmtAda(r.feesPerDay),
    "break-even": r.breakEvenDays === null ? "n/a" : `${r.breakEvenDays.toFixed(2)} days of fees`,
    verdict: r.verdict,
  };
}

// ---------------------------------------------------------------------------
// Backtest: what if we had followed Porcini's advice at `since`?
// ---------------------------------------------------------------------------

export type Backtest = {
  since: string;
  now: string | null;
  capital: bigint;
  unallocated: bigint;
  positions: PositionReport[];
  skipped: { poolId: string; reason: string }[];
  /** Sums over the positions; unallocated ADA counts as no gain, no loss. */
  totals: { deposited: bigint; feesEarned: bigint; priceEffect: bigint; costs: bigint; profit: bigint };
  verdict: string;
  summary: Record<string, string>;
};

/**
 * Rank and allocate `capital` lovelace using only what was known at `sinceMs`
 * (rows up to then, yields over `windowMs` before then), then score each
 * deposit against each pool's newest row.
 *
 * Our deposit isn't in the stored pools. Valuing `lp` against them is still
 * right: a position is worth lp × (value per LP), and a deposit at the pool's
 * ratio doesn't change the value per LP. What it ignores is that a deeper pool
 * gives slightly less fee per LP and slightly less price impact on the way out,
 * which at ≤ 2% of a pool is far below the numbers reported.
 *
 * It doesn't know a vault: every stored pool can be used, up to the strategy's own limit,
 * and the limit on entries doesn't apply. `fallWindowMs` is the window of the token stop.
 */
export function backtest(
  rowsByPool: Map<string, PoolRow[]>,
  capital: bigint,
  sinceMs: number,
  windowMs: number,
  s: StrategySettings = DEFAULT_SETTINGS,
  fallWindowMs?: number,
): Backtest {
  const at = (r: PoolRow) => Date.parse(r.takenAt);
  const newest = (rows: PoolRow[]) => rows.reduce((a, b) => (at(b) > at(a) ? b : a));
  const yields = [];
  const nowRow = new Map<string, PoolRow>();
  const entryRow = new Map<string, PoolRow>();
  const falls = new Map<string, Fall>();
  for (const [poolId, rows] of rowsByPool) {
    const before = rows.filter((r) => at(r) <= sinceMs);
    if (before.length === 0 || rows.length === 0) continue;
    entryRow.set(poolId, newest(before));
    nowRow.set(poolId, newest(rows));
    yields.push(poolYield(before, windowMs));
    if (s.maxFall !== null && fallWindowMs !== undefined) {
      const price = (r: PoolRow) => Number(r.reserveA) / Number(r.reserveB);
      const seen = before.filter((r) => at(r) >= sinceMs - fallWindowMs).sort((a, b) => at(a) - at(b));
      const fall = fallFrom(seen.map(price), price(newest(before)));
      if (fall) falls.set(poolId, fall);
    }
  }
  const alloc = allocate(capital, rankPools(yields, s, falls), s);
  const positions: PositionReport[] = [];
  for (const a of alloc.actions) {
    if (a.kind !== "deposit") continue;
    const e = entryRow.get(a.poolId)!;
    const n = nowRow.get(a.poolId)!;
    positions.push(positionReport({ pool: poolFromRow(e), at: e.takenAt }, { pool: poolFromRow(n), at: n.takenAt }, a.quote.expectedLp, a.quote.amountA, s));
  }
  const sum = (f: (p: PositionReport) => bigint) => positions.reduce((t, p) => t + f(p), 0n);
  const totals = {
    deposited: sum((p) => p.deposited),
    feesEarned: sum((p) => p.feesEarned),
    priceEffect: sum((p) => p.priceEffect),
    costs: sum((p) => p.entryCost + p.exitCost),
    profit: sum((p) => p.profit),
  };
  const nowAt = positions.length ? positions.map((p) => p.nowAt).sort().at(-1)! : [...nowRow.values()].map((r) => r.takenAt).sort().at(-1) ?? null;
  const verdict =
    positions.length === 0
      ? "Porcini would have kept everything as ADA: no pool was worth it then (see skipped)"
      : totals.profit > 0n
        ? `following Porcini made money: +${fmtAda(totals.profit)} ADA on ${fmtAda(totals.deposited)} ADA invested`
        : `not in profit yet: fees ${fmtAda(totals.feesEarned)} ADA vs costs ${fmtAda(totals.costs)} ADA (price effect ${fmtAda(totals.priceEffect)} ADA)`;
  return {
    since: new Date(sinceMs).toISOString(),
    now: nowAt,
    capital,
    unallocated: alloc.unallocated,
    positions,
    skipped: alloc.skipped,
    totals,
    verdict,
    summary: {
      capital: fmtAda(capital),
      invested: fmtAda(totals.deposited),
      "kept as ADA": fmtAda(alloc.unallocated),
      "fees earned": signed(totals.feesEarned),
      "price effect": signed(totals.priceEffect),
      costs: signed(-totals.costs),
      profit: signed(totals.profit),
      verdict,
    },
  };
}

/** `since` as a time: an ISO date, or a duration ago (`30m`, `2h`, `1d`). */
export function parseSince(raw: string, nowMs = Date.now()): number {
  const iso = Date.parse(raw);
  if (/^\d{4}-\d{2}-\d{2}/.test(raw) && !Number.isNaN(iso)) return iso;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)\s*$/i.exec(raw);
  if (!m) throw new Error(`since "${raw}" is neither an ISO time nor a duration ago like 30m, 2h, 1d`);
  const unit: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return nowMs - Math.round(Number(m[1]) * unit[m[2]!.toLowerCase()]!);
}
