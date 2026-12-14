// A pool's fee yield over a window, from Porcini's stored snapshots
// (spec/porcini.md, "Yield"). Pure: give it the pool's rows.
import type { PoolRow } from "./db.js";
import { annualise, growthIndex, YEAR_MS } from "./math.js";
import { poolFromRow, type Pool } from "./quote.js";

export const DEFAULT_WINDOW_MS = 24 * 3_600_000;

export type PoolYield = {
  poolId: string;
  from: string;
  to: string;
  elapsedMs: number;
  /** growthIndex(to) / growthIndex(from) − 1: LP fee yield over the window, after the protocol's cut. */
  growth: number;
  feeApy: number;
  /** Price of B in A at `to` over that at `from`, minus 1. */
  priceChange: number;
  /** 2√r/(1+r) − 1 for that price ratio r: an LP's value against just holding (≤ 0). */
  impermanentLoss: number;
  /** impermanentLoss scaled linearly to a year. Pessimistic on purpose: the price may come back. */
  ilApy: number;
  /**
   * growth + impermanentLoss, both scaled linearly to a year: above 0 exactly when LPs did
   * better over the window than holding. Not feeApy + ilApy: compounding only the fees would
   * hide any loss behind a busy hour.
   */
  netApy: number;
  /** 2 · reserveA at `to`: the pool's depth in A at spot. */
  tvlA: bigint;
  /** The pool at `to`. */
  latest: Pool;
};

export type YieldResult = { ok: true; yield: PoolYield } | { ok: false; poolId: string; reason: string; latest: Pool | null };

/** 2√r/(1+r) − 1. */
export const impermanentLoss = (r: number) => (2 * Math.sqrt(r)) / (1 + r) - 1;

/**
 * The yield of one pool over the `windowMs` ending at its newest row. `rows`
 * are that pool's states in any order.
 */
export function poolYield(rows: PoolRow[], windowMs = DEFAULT_WINDOW_MS): YieldResult {
  if (rows.length === 0) return { ok: false, poolId: "", reason: "no snapshots", latest: null };
  const sorted = [...rows].sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt));
  const newest = sorted[sorted.length - 1]!;
  const latest = poolFromRow(newest);
  const toMs = Date.parse(newest.takenAt);
  const oldest = sorted.find((r) => Date.parse(r.takenAt) >= toMs - windowMs)!;
  const elapsedMs = toMs - Date.parse(oldest.takenAt);
  if (elapsedMs <= 0) return { ok: false, poolId: newest.poolId, reason: "needs two snapshots in the window", latest };

  const first = poolFromRow(oldest);
  const g0 = growthIndex(first);
  const g1 = growthIndex(latest);
  const growth = Number(g1 - g0) / Number(g0);
  // price of B in A = reserveA / reserveB
  const r = (Number(latest.reserveA) / Number(latest.reserveB)) / (Number(first.reserveA) / Number(first.reserveB));
  const il = impermanentLoss(r);
  const feeApy = annualise(growth, BigInt(elapsedMs));
  const perYear = Number(YEAR_MS) / elapsedMs;
  return {
    ok: true,
    yield: {
      poolId: newest.poolId,
      from: oldest.takenAt,
      to: newest.takenAt,
      elapsedMs,
      growth,
      feeApy,
      priceChange: r - 1,
      impermanentLoss: il,
      ilApy: il * perYear,
      netApy: (growth + il) * perYear,
      tvlA: 2n * latest.reserveA,
      latest,
    },
  };
}

/** How far a pool's token is under its high, as fractions: 0.2 is 20% under. Never negative. */
export type Fall = {
  now: number;
  /** The same at the highest of the price now and those of the last two snapshots: what has lasted. */
  held: number;
};

/**
 * From a pool's stored prices (of B in A) over a window, oldest first, and its price now.
 * A high only counts if two snapshots in a row had it, so that an odd one doesn't make a
 * fall out of nothing. Null with fewer than two snapshots.
 */
export function fallFrom(prices: readonly number[], now: number): Fall | null {
  if (prices.length < 2) return null;
  let high = 0;
  for (let i = 1; i < prices.length; i++) high = Math.max(high, Math.min(prices[i - 1]!, prices[i]!));
  const under = (price: number) => Math.max(0, 1 - price / high);
  return { now: under(now), held: under(Math.max(now, prices.at(-1)!, prices.at(-2)!)) };
}

/** Parse a window like `24h`, `7d`, `30m` or plain milliseconds. */
export function parseWindow(raw: string | null, fallback = DEFAULT_WINDOW_MS): number {
  if (raw === null || raw.trim() === "") return fallback;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(raw);
  if (!m) throw new Error(`window "${raw}" is not a duration (use e.g. 30m, 24h, 7d)`);
  const unit: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  const ms = Math.round(Number(m[1]) * unit[(m[2] ?? "ms").toLowerCase()]!);
  if (ms <= 0) throw new Error(`window "${raw}" must be positive`);
  return ms;
}
