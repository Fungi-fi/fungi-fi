// Where a vault's ADA should earn fees, and when it should move
// (spec/porcini.md, "Strategy"). Pure functions: yields and positions in,
// actions out. Every rule errs towards doing nothing: a move has to pay for
// itself `safetyFactor` times over within `horizonDays`.
import { DEFAULT_MAX_BATCHER_FEE, DEFAULT_OUTPUT_ADA, floorDiv } from "./math.js";
import {
  positionValue,
  quoteDeposit,
  quoteZapOut,
  type DepositQuote,
  type OrderOptions,
  type Pool,
  type SwapQuote,
  type WithdrawQuote,
  type ZapOutQuote,
} from "./quote.js";
import type { Fall, PoolYield, YieldResult } from "./yield.js";

const ADA = 1_000_000n;
const inAda = (x: bigint) => `${(Number(x) / 1e6).toFixed(2)} ADA`;

export type StrategySettings = {
  minTvlLovelace: bigint;
  minHistoryMs: number;
  maxPoolShareBps: bigint;
  maxVaultShareBps: bigint;
  cashReserveBps: bigint;
  horizonDays: number;
  safetyFactor: number;
  txFeeLovelace: bigint;
  slippageBps: bigint;
  maxBatcherFee: bigint;
  outputAda: bigint;
  /** How many times impermanent loss counts in a pool's net APY. */
  ilWeight: number;
  /** The token stop: leave a pool when its token is this far under its high, as a fraction. Null: never. */
  maxFall: number | null;
  /** How often a pool can be entered within a year. Null: as often as it pays. */
  maxEntriesPerYear: number | null;
};

/** Those of the Balanced strategy. The others are in strategies.ts. */
export const DEFAULT_SETTINGS: StrategySettings = {
  minTvlLovelace: 20_000n * ADA,
  minHistoryMs: 3_600_000,
  maxPoolShareBps: 100n,
  maxVaultShareBps: 3_000n,
  cashReserveBps: 500n,
  horizonDays: 30,
  safetyFactor: 2,
  txFeeLovelace: 400_000n,
  slippageBps: 100n,
  maxBatcherFee: DEFAULT_MAX_BATCHER_FEE,
  outputAda: DEFAULT_OUTPUT_ADA,
  ilWeight: 1,
  maxFall: null,
  maxEntriesPerYear: null,
};

export type Action =
  | { kind: "swap"; poolId: string; lpUnit: string; quote: SwapQuote; after?: number }
  | { kind: "deposit"; poolId: string; lpUnit: string; quote: DepositQuote; after?: number }
  | { kind: "withdraw"; poolId: string; lpUnit: string; quote: WithdrawQuote; after?: number }
  | { kind: "zap-out"; poolId: string; lpUnit: string; quote: ZapOutQuote; after?: number };

const orderOpts = (s: StrategySettings): OrderOptions => ({ slippageBps: s.slippageBps, maxBatcherFee: s.maxBatcherFee, outputAda: s.outputAda });

/** What one order costs the vault: the batcher fee and the network fee. Its output ADA comes back. */
export const orderCost = (s: StrategySettings) => s.maxBatcherFee + s.txFeeLovelace;

/** What placing one order ties up while it waits: everything it locks besides the traded amount, plus the network fee. */
const orderOverhead = (s: StrategySettings) => s.maxBatcherFee + s.outputAda + s.txFeeLovelace;

/** `amount` × apy over the horizon, in lovelace. */
const income = (amount: bigint, apy: number, s: StrategySettings) => BigInt(Math.floor(Number(amount) * apy * (s.horizonDays / 365)));

const worthIt = (gain: bigint, cost: bigint, s: StrategySettings) => Number(gain) >= s.safetyFactor * Number(cost);

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

export type Ranked = {
  poolId: string;
  eligible: boolean;
  /** Ineligible for a reason no yield can fix: not an ADA pool, or too shallow. */
  structural: boolean;
  /** Its token fell too far: a position is sold, whatever the yield says. */
  stopped: boolean;
  reasons: string[];
  /** The yield's, with impermanent loss counted `ilWeight` times. */
  netApy: number | null;
  pool: Pool | null;
  yield: PoolYield | null;
};

/** `falls`: how far each pool's token is under its high, by pool id, for strategies with a token stop. */
export function rankPools(results: YieldResult[], s: StrategySettings = DEFAULT_SETTINGS, falls: ReadonlyMap<string, Fall> = new Map()): Ranked[] {
  const ranked = results.map((r): Ranked => {
    const pool = r.ok ? r.yield.latest : r.latest;
    const poolId = r.ok ? r.yield.poolId : r.poolId;
    const reasons: string[] = [];
    let structural = false;
    if (pool && pool.assetA !== "lovelace") {
      reasons.push("not an ADA pool");
      structural = true;
    }
    if (pool && 2n * pool.reserveA < 2n * s.minTvlLovelace) {
      reasons.push(`too shallow: ${pool.reserveA / ADA} ADA a side, needs ${s.minTvlLovelace / ADA}`);
      structural = true;
    }
    const netApy = r.ok ? r.yield.netApy + (s.ilWeight - 1) * r.yield.ilApy : null;
    const fall = falls.get(poolId);
    let stopped = false;
    if (s.maxFall !== null && fall && fall.now >= s.maxFall) {
      // One odd snapshot keeps new ADA out, but it doesn't sell
      stopped = fall.held >= s.maxFall;
      reasons.push(`its token is ${(fall.now * 100).toFixed(1)}% under its high, and the limit is ${s.maxFall * 100}%`);
    }
    if (!r.ok) reasons.push(`yield unknown: ${r.reason}`);
    else if (r.yield.elapsedMs < s.minHistoryMs) reasons.push(`history too short: ${Math.round(r.yield.elapsedMs / 60_000)} min, needs ${Math.round(s.minHistoryMs / 60_000)}`);
    else if (netApy! <= 0) reasons.push(`net APY ${(netApy! * 100).toFixed(2)}% ≤ 0: impermanent loss outweighs fees`);
    return { poolId, eligible: reasons.length === 0, structural, stopped, reasons, netApy, pool, yield: r.ok ? r.yield : null };
  });
  return ranked.sort((a, b) => Number(b.eligible) - Number(a.eligible) || (b.netApy ?? -Infinity) - (a.netApy ?? -Infinity));
}

// ---------------------------------------------------------------------------
// Getting in and out of one pool
// ---------------------------------------------------------------------------

export type RoundTrip = {
  quote: DepositQuote;
  /** The LP at the pool's current spot price. */
  lpValue: bigint;
  /** orderCost + what the deposit's internal swap loses (size − lpValue). */
  entryCost: bigint;
  /** orderCost + what zapping the LP back to ADA loses (lpValue − zap-out). */
  exitCost: bigint;
};

/** A one-sided ADA deposit of `size` into `pool`, and what getting back out would cost. */
export function roundTrip(pool: Pool, size: bigint, s: StrategySettings = DEFAULT_SETTINGS): RoundTrip {
  const quote = quoteDeposit(pool, size, 0n, orderOpts(s));
  const lpValue = positionValue(pool, quote.expectedLp).valueA;
  const zap = quoteZapOut(pool, false, quote.expectedLp, orderOpts(s));
  return {
    quote,
    lpValue,
    entryCost: orderCost(s) + (size - lpValue),
    exitCost: orderCost(s) + (lpValue - zap.expectedOut),
  };
}

const poolCap = (pool: Pool, s: StrategySettings) => floorDiv(2n * pool.reserveA * s.maxPoolShareBps, 10_000n);

/** The most of the vault in one pool: the strategy's limit, or the pool's own if that's lower. */
function shareCap(poolId: string, s: StrategySettings, weightBps?: (poolId: string) => bigint): bigint {
  const own = weightBps?.(poolId) ?? s.maxVaultShareBps;
  return own < s.maxVaultShareBps ? own : s.maxVaultShareBps;
}

// ---------------------------------------------------------------------------
// Allocation of new capital
// ---------------------------------------------------------------------------

export type Placement = { poolId: string; size: bigint; netApy: number; expectedIncome: bigint; cost: bigint };

export type Allocation = {
  actions: Action[];
  placed: Placement[];
  /** Lovelace left as ADA: the cash reserve plus whatever found no pool worth it. */
  unallocated: bigint;
  skipped: { poolId: string; reason: string }[];
};

export type AllocateOptions = {
  /** Lovelace the vault already holds per pool: counts toward both caps. */
  existing?: Map<string, bigint>;
  /** What the per-vault cap is a part of. Defaults to `capital` (a vault holding nothing else). */
  vaultNav?: bigint;
  /** Lovelace to keep. Defaults to `cashReserveBps` of `capital`. */
  reserve?: bigint;
  /** A pool's own cap, if it's under `maxVaultShareBps`. */
  weightBps?: (poolId: string) => bigint;
  /** Why this deposit can't be made, if it can't: the next pool then gets the ADA. */
  refuse?: (pool: Pool, quote: DepositQuote) => string | undefined;
};

/** Spread `capital` lovelace over the eligible pools, best first, as one-sided ADA deposits. */
export function allocate(
  capital: bigint,
  ranked: Ranked[],
  s: StrategySettings = DEFAULT_SETTINGS,
  opts: AllocateOptions = {},
): Allocation {
  const nav = opts.vaultNav ?? capital;
  const existing = opts.existing ?? new Map<string, bigint>();
  const out: Allocation = { actions: [], placed: [], unallocated: capital, skipped: [] };
  let remaining = capital - (opts.reserve ?? floorDiv(capital * s.cashReserveBps, 10_000n));
  for (const r of ranked) {
    if (!r.eligible || !r.pool || r.netApy === null) continue;
    const held = existing.get(r.poolId) ?? 0n;
    const vaultRoom = floorDiv(nav * shareCap(r.poolId, s, opts.weightBps), 10_000n) - held;
    const poolRoom = poolCap(r.pool, s) - held;
    const size = [remaining - orderOverhead(s), vaultRoom, poolRoom].reduce((a, b) => (a < b ? a : b));
    if (size <= 0n) {
      out.skipped.push({ poolId: r.poolId, reason: remaining - orderOverhead(s) <= 0n ? "no capital left" : "at its cap" });
      continue;
    }
    let trip: RoundTrip;
    try {
      trip = roundTrip(r.pool, size, s);
    } catch (e) {
      out.skipped.push({ poolId: r.poolId, reason: (e as Error).message });
      continue;
    }
    const cost = trip.entryCost + trip.exitCost;
    const gain = income(size, r.netApy, s);
    if (!worthIt(gain, cost, s)) {
      out.skipped.push({ poolId: r.poolId, reason: `not worth it: ${gain} expected over ${s.horizonDays} days vs ${cost} to get in and out (needs ${s.safetyFactor}×)` });
      continue;
    }
    const refused = opts.refuse?.(r.pool, trip.quote);
    if (refused !== undefined) {
      out.skipped.push({ poolId: r.poolId, reason: refused });
      continue;
    }
    out.actions.push({ kind: "deposit", poolId: r.poolId, lpUnit: r.pool.lpUnit, quote: trip.quote });
    out.placed.push({ poolId: r.poolId, size, netApy: r.netApy, expectedIncome: gain, cost });
    remaining -= size + orderOverhead(s);
    out.unallocated -= size + orderOverhead(s);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rebalancing what the vault holds
// ---------------------------------------------------------------------------

export type Position = { poolId: string; lp: bigint };

export type Decision = { poolId: string; decision: "hold" | "exit" | "move"; target?: string; reason: string };

export type Rebalance = { actions: Action[]; decisions: Decision[] };

export type RebalanceOptions = {
  /** Pools to move to, if they're judged on something else than `ranked`, which judges the positions. */
  targets?: Ranked[];
  weightBps?: AllocateOptions["weightBps"];
  refuse?: AllocateOptions["refuse"];
  /**
   * Lovelace of fees that each position has earned, by pool id. If it's there, a position is
   * only sold by choice once that pays for the orders: see `unpaid`.
   */
  earned?: ReadonlyMap<string, bigint>;
};

/**
 * For each position: hold, exit to ADA, or move to a better pool. `cash` is the
 * vault's idle lovelace (for the per-pool vault cap).
 */
export function rebalance(
  positions: Position[],
  ranked: Ranked[],
  s: StrategySettings = DEFAULT_SETTINGS,
  cash = 0n,
  { targets = ranked, weightBps, refuse, earned }: RebalanceOptions = {},
): Rebalance {
  const byId = new Map(ranked.map((r) => [r.poolId, r]));
  const out: Rebalance = { actions: [], decisions: [] };

  // Current value per pool, for the caps.
  const held = new Map<string, bigint>();
  for (const p of positions) {
    const pool = byId.get(p.poolId)?.pool;
    if (pool && p.lp > 0n) held.set(p.poolId, (held.get(p.poolId) ?? 0n) + positionValue(pool, p.lp).valueA);
  }
  const nav = cash + [...held.values()].reduce((a, b) => a + b, 0n);

  /** Why a position has to wait: its fees don't pay for that many orders yet. */
  const unpaid = (poolId: string, orders: bigint): string | undefined => {
    const has = earned?.get(poolId) ?? 0n;
    const needs = orders * orderCost(s);
    return earned && has < needs ? `its fees so far (${inAda(has)}) don't pay for the ${orders === 1n ? "order" : `${orders} orders`} yet (${inAda(needs)})` : undefined;
  };

  for (const p of positions) {
    const r = byId.get(p.poolId);
    if (!r?.pool) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: "pool not in the latest snapshot: can't quote it" });
      continue;
    }
    if (p.lp <= 0n) continue;
    const value = positionValue(r.pool, p.lp).valueA;
    const zap = quoteZapOut(r.pool, false, p.lp, orderOpts(s));
    const exitCost = orderCost(s) + (value - zap.expectedOut);
    const exit = (reason: string) => {
      out.actions.push({ kind: "zap-out", poolId: p.poolId, lpUnit: r.pool!.lpUnit, quote: zap });
      out.decisions.push({ poolId: p.poolId, decision: "exit", reason });
      held.set(p.poolId, (held.get(p.poolId) ?? 0n) - value);
    };

    if (r.structural || r.stopped) {
      exit(r.reasons.join("; "));
      continue;
    }
    if (r.netApy === null || !r.yield || r.yield.elapsedMs < s.minHistoryMs) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: "its yield isn't known well enough to act on" });
      continue;
    }
    const loss = r.netApy <= 0 ? income(value, -r.netApy, s) : 0n;
    if (r.netApy <= 0 && worthIt(loss, exitCost, s)) {
      const wait = unpaid(p.poolId, 1n);
      if (wait) {
        out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `net APY ${(r.netApy * 100).toFixed(2)}%, but ${wait}` });
        continue;
      }
      exit(`net APY ${(r.netApy * 100).toFixed(2)}%: expected loss ${loss} over ${s.horizonDays} days beats the exit cost ${exitCost}`);
      continue;
    }

    // The best eligible pool to move to, if moving clearly pays.
    const best = targets.find((x) => x.eligible && x.pool && x.poolId !== p.poolId && x.netApy !== null);
    if (!best || best.netApy! <= r.netApy) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: r.netApy <= 0 ? `net APY ≤ 0, but exiting (${exitCost}) costs more than staying` : "no better pool" });
      continue;
    }
    const already = held.get(best.poolId) ?? 0n;
    const room = [poolCap(best.pool!, s) - already, floorDiv(nav * shareCap(best.poolId, s, weightBps), 10_000n) - already].reduce((a, b) => (a < b ? a : b));
    if (room <= 0n) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `better pool ${best.poolId} is at its cap` });
      continue;
    }
    // Only sell what fits there: the rest would have nowhere better to go.
    const lp = room < value ? floorDiv(p.lp * room, value) : p.lp;
    let trip: RoundTrip;
    let part: ZapOutQuote;
    let moved: bigint;
    try {
      part = lp < p.lp ? quoteZapOut(r.pool, false, lp, orderOpts(s)) : zap;
      moved = positionValue(r.pool, lp).valueA;
      const received = part.minimumReceive - orderOverhead(s);
      if (received <= 0n) throw new Error("too little of the position fits there");
      trip = roundTrip(best.pool!, received < room ? received : room, s);
    } catch (e) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `can't quote ${best.poolId}: ${(e as Error).message}` });
      continue;
    }
    const gain = income(moved, best.netApy! - r.netApy, s);
    const cost = orderCost(s) + (moved - part.expectedOut) + trip.entryCost;
    if (!worthIt(gain, cost, s)) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `moving to ${best.poolId} gains ${gain} over ${s.horizonDays} days, costs ${cost}: not ${s.safetyFactor}× worth it` });
      continue;
    }
    // `allocate` places what was sold, with its own rules. If it wouldn't, this would end up as ADA,
    // or back where it came from.
    const wontEnter = worthIt(income(trip.quote.amountA, best.netApy!, s), trip.entryCost + trip.exitCost, s)
      ? refuse?.(best.pool!, trip.quote)
      : "it wouldn't pay for getting in and out";
    if (wontEnter !== undefined) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `can't move to ${best.poolId}: ${wontEnter}` });
      continue;
    }
    const wait = unpaid(p.poolId, 2n);
    if (wait) {
      out.decisions.push({ poolId: p.poolId, decision: "hold", reason: `moving to ${best.poolId} would pay, but ${wait}` });
      continue;
    }
    const zapIndex = out.actions.length;
    out.actions.push({ kind: "zap-out", poolId: p.poolId, lpUnit: r.pool.lpUnit, quote: part });
    out.actions.push({ kind: "deposit", poolId: best.poolId, lpUnit: best.pool!.lpUnit, quote: trip.quote, after: zapIndex });
    out.decisions.push({ poolId: p.poolId, decision: "move", target: best.poolId, reason: `gains ${gain} over ${s.horizonDays} days for ${cost}` });
    held.set(p.poolId, (held.get(p.poolId) ?? 0n) - moved);
    held.set(best.poolId, already + trip.lpValue);
  }
  return out;
}
