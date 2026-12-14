// What the vault's manager should do now (spec/porcini.md, "Decisions"). Pure: the
// vault, its pools and their yields in, one decision out. Whoever holds the manager's
// key carries it out; Porcini never does.
//
// The vault does one thing at a time: `settle` can't run while orders are in flight,
// and all of them are collected at once. So a decision is only the next step, and the
// one after it is worked out from what the chain says then.
import { ceilDiv, floorDiv } from "./math.js";
import { quoteDeposit, quoteZapOut, type DepositQuote, type OrderOptions, type Pool } from "./quote.js";
import { allocate, DEFAULT_SETTINGS, orderCost, rankPools, rebalance, type Ranked, type StrategySettings } from "./strategy.js";
import {
  allReturned,
  fairValue,
  minLpFloor,
  minZapOutFloor,
  MIN_VAULT_ADA,
  pricePools,
  readBook,
  toBps,
  valueVault,
  type PricedPool,
  type Valuation,
  type VaultState,
} from "./vault.js";
import { DEFAULT_STRATEGY, STRATEGIES, type StrategyId } from "./strategies.js";
import { DEFAULT_WINDOW_MS, type Fall, type YieldResult } from "./yield.js";

export type DecisionSettings = StrategySettings & {
  /**
   * Leaving a pool for its yield takes a longer look than entering one: over a day, one
   * move of the price outweighs any fee, and the position would be sold and bought back.
   */
  exitWindowMs: number;
  /** Part of the vault's `max_slippage` kept for the price to move before the order is filled. */
  fillMarginBps: bigint;
  /** A waiting order is cancelled after this. */
  stuckAfterMs: bigint;
  /** Only sell a position by choice once its fees have paid for the orders (config.ts, EARN_FIRST). */
  earnFirst: boolean;
};

/** The same for every strategy. */
const EXECUTION = { fillMarginBps: 20n, stuckAfterMs: 600_000n };

export const DEFAULT_DECISION_SETTINGS: DecisionSettings = { ...DEFAULT_SETTINGS, ...EXECUTION, exitWindowMs: 7 * DEFAULT_WINDOW_MS, earnFirst: false };

/** A strategy's settings, for how long Porcini looks before it acts (config.ts). */
export const settingsFor = (pace: Pick<DecisionSettings, "minHistoryMs" | "exitWindowMs" | "earnFirst">, id: StrategyId = DEFAULT_STRATEGY): DecisionSettings => ({
  ...STRATEGIES[id].settings,
  ...EXECUTION,
  minHistoryMs: pace.minHistoryMs,
  exitWindowMs: pace.exitWindowMs,
  earnFirst: pace.earnFirst,
});

/** One order for Minswap: `just vault send <type>`, with the pool's index in the params. */
export type Trade = {
  type: "zap-in" | "zap-out";
  pool: number;
  poolId: string;
  /** Lovelace for a zap-in, LP tokens for a zap-out. */
  amount: bigint;
  /** What it returns in this state of the pool: LP tokens, or lovelace. Whoever sends it quotes it again. */
  expected: bigint;
  reason: string;
};

export type Decision = {
  /**
   *   wait        orders are in flight
   *   collect     all of them are back
   *   cancel      they've waited for too long
   *   settle      fill users' orders, or show that the manager is there
   *   raise-cash  sell liquidity, to pay withdrawals
   *   send        move or invest
   *   hold        nothing
   */
  action: "wait" | "collect" | "cancel" | "settle" | "raise-cash" | "send" | "hold";
  reason: string;
  /** Pools whose price has to be published again before this can be done. */
  stalePrices: { pool: number; why: string }[];
  /** For `raise-cash` and `send`: all in one transaction, at most one for each pool. */
  trades: Trade[];
  /** What was considered and left, and why. */
  notes: string[];
};

export type DecisionInput = {
  vault: VaultState;
  /** Every Minswap pool as it is now, by its id. */
  pools: ReadonlyMap<string, Pool>;
  /** Yields to enter a pool on, and the ones over `exitWindowMs` to leave it on. */
  yields: readonly YieldResult[];
  exitYields: readonly YieldResult[];
  /** How far each pool's token is under its high over `exitWindowMs`, by pool id. For the token stop. */
  falls?: ReadonlyMap<string, Fall>;
  /** How often the vault entered each pool within the last year, by pool id. */
  entries?: ReadonlyMap<string, number>;
  /** Lovelace of fees that the vault's liquidity has earned in each pool, by pool id. For `earnFirst`. */
  earned?: ReadonlyMap<string, bigint>;
  /** POSIX ms. */
  now: bigint;
};

const span = (ms: number) => (ms < 2 * DEFAULT_WINDOW_MS ? `${Math.round(ms / 60_000)} min` : `${(ms / DEFAULT_WINDOW_MS).toFixed(1)} days`);
const ada = (x: bigint) => `${(Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/** The largest x in 0..hi with ok(x), for an `ok` that stays false once it is. */
function largest(hi: bigint, ok: (x: bigint) => boolean): bigint {
  if (hi <= 0n || ok(hi)) return max(hi, 0n);
  let lo = 0n;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (ok(mid)) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** A result with room for the price to move, against the least that the vault accepts. */
const passes = (expected: bigint, floor: bigint, s: DecisionSettings) => floorDiv(expected * (10_000n - s.fillMarginBps), 10_000n) >= floor;

/** The least to sell when it's only a part of a position, so that the order costs at most 1% of it. */
const leastPart = (s: DecisionSettings) => 100n * orderCost(s);

const orderOptions = (s: DecisionSettings): OrderOptions => ({ slippageBps: s.slippageBps, maxBatcherFee: s.maxBatcherFee, outputAda: s.outputAda });

/** The most LP tokens, up to `lp`, that can be zapped out in one order within `max_slippage`. */
export function largestZapOut(p: PricedPool, lp: bigint, v: VaultState, s: DecisionSettings): bigint {
  return largest(min(lp, p.pool.totalLiquidity - 1n), (x) => {
    try {
      return passes(quoteZapOut(p.pool, false, x, orderOptions(s)).expectedOut, minZapOutFloor(x, p.pool, p.price, v.params.maxSlippage), s);
    } catch {
      return true; // too small to return anything: more may work
    }
  });
}

export function decide(input: DecisionInput, s: DecisionSettings = DEFAULT_DECISION_SETTINGS): Decision {
  const { vault: v, now } = input;
  const { params, datum } = v;
  const notes: string[] = [];
  const priced = pricePools(v, input.pools, now);
  // The vault holds a trade's result against the oracle's price. What the pool moved since
  // comes off `max_slippage`, and can leave too little to get out of a pool that falls.
  const slip = params.maxSlippage;
  const fresh = pricePools(v, input.pools, now, { num: slip.num, den: slip.den * 4n });

  const result = (action: Decision["action"], reason: string, uses: Iterable<number> = [], trades: Trade[] = []): Decision => ({
    action,
    reason,
    stalePrices: [...new Set(uses)].sort((a, b) => a - b).flatMap((pool) => {
      const why = (trades.length > 0 ? fresh : priced).get(pool)?.stale;
      return why ? [{ pool, why }] : [];
    }),
    trades: [...trades].sort((a, b) => a.pool - b.pool),
    notes,
  });
  const held = params.pools.flatMap((p, i) => ((v.value[p.lpUnit] ?? 0n) > 0n || (v.value[p.token] ?? 0n) > 0n ? [i] : []));

  // ---------- 1. Orders in flight ----------

  const flying = datum.pending.length;
  if (flying > 0) {
    const waited = now - datum.lastActivity;
    if (allReturned(v)) {
      const back = params.pools.flatMap((p, i) => (v.returns.some((r) => (r.value[p.lpUnit] ?? 0n) > 0n || (r.value[p.token] ?? 0n) > 0n) ? [i] : []));
      return result("collect", `Minswap returned all ${flying} order(s)`, [...held, ...back]);
    }
    if (waited > s.stuckAfterMs) return result("cancel", `${flying} order(s) sent ${waited / 60_000n} min ago aren't all back`);
    return result("wait", `${flying} order(s) in flight for ${max(waited, 0n) / 1000n} s`);
  }
  if (v.returns.length > 0) notes.push(`${v.returns.length} output(s) at the vault's address complete no order: \`just vault collect --donations\` takes them in`);

  // ---------- 2. Users' orders ----------

  let worth: Valuation;
  try {
    worth = valueVault(v, priced);
  } catch (e) {
    return result("hold", `the vault can't be valued: ${(e as Error).message}`);
  }
  if (worth.nav <= 0n) return result("hold", "the vault is worth nothing");
  for (const h of worth.holdings) {
    if (h.kind === "token") notes.push(`the vault holds ${h.amount} of pool ${h.index}'s token, worth ${ada(h.value)}: Porcini doesn't swap it`);
  }
  const book = readBook(v, worth);
  for (const x of book.skipped) notes.push(`user order ${x.ref} can't be filled: ${x.why}`);
  const fill = () => result("settle", `${book.fillable.length} user order(s) to fill`, held);

  const idle = (reason: string) => {
    const quiet = now - datum.lastActivity;
    // After `escape_timeout` without the manager, anyone can act in their place
    if (quiet * 2n > params.escapeTimeout) return result("settle", `${reason}; the manager was last active ${quiet / 60_000n} min ago`, held);
    return result("hold", reason);
  };
  const listed = new Map([...fresh.values()].map((p) => [p.config.poolId, p]));
  const ofVault = (ys: readonly YieldResult[]) => ys.filter((y) => listed.has(y.ok ? y.yield.poolId : y.poolId));
  const leaveSettings: StrategySettings = { ...s, minHistoryMs: s.exitWindowMs / 2 };
  const toLeave = rankPools(ofVault(input.exitYields), leaveSettings, input.falls);
  const toEnter = agreeing(rankPools(ofVault(input.yields), s, input.falls), toLeave, leaveSettings.minHistoryMs);

  const canTrade = s.maxBatcherFee + s.outputAda <= params.maxDexFee;

  // An order takes ADA along. A vault that pays its last ADA out can't sell anything any
  // more, and whoever withdraws next is stuck: so it sells first, and settles after.
  const all = [...book.fillable, ...book.short];
  const positions = worth.holdings.filter((h) => h.kind === "lp").length;
  const floor = MIN_VAULT_ADA + BigInt(positions) * (s.maxBatcherFee + s.outputAda);
  const left = all.reduce((t, x) => t + x.lovelace, worth.cash);
  if (canTrade && positions > 0 && left < floor && all.some((x) => x.lovelace < 0n)) {
    const trades = raiseCash(v, worth, floor - left, listed, toEnter, s, notes);
    const owed = all.reduce((t, x) => t + max(-x.lovelace, 0n), 0n);
    if (trades.length > 0) return result("raise-cash", `withdrawals need ${ada(owed)}, and the vault has ${ada(worth.cash)}`, trades.map((t) => t.pool), trades);
  }
  if (book.fillable.length > 0) return fill();
  if (book.short.length > 0) return idle(`${book.short.length} withdrawal(s) can't be paid, and nothing can be sold now`);

  // ---------- 3. Trades ----------

  if (!canTrade) return idle(`an order's overhead is over the vault's max_dex_fee, ${ada(params.maxDexFee)}`);

  const refuse = refusal(v, listed, s, input.entries ?? new Map());
  const leaving = leave(v, worth, listed, toLeave, toEnter, refuse, s.earnFirst ? (input.earned ?? new Map()) : undefined, leaveSettings, s, notes);
  if (leaving.length > 0) return result("send", `${leaving.length} position(s) to leave`, leaving.map((t) => t.pool), leaving);

  const entering = invest(v, worth, listed, toEnter, refuse, s, notes);
  if (entering.length > 0) return result("send", `${ada(entering.reduce((t, x) => t + x.amount, 0n))} to invest`, entering.map((t) => t.pool), entering);

  return idle("no trade to make");
}

/**
 * Pools to enter, at the lower of their two yields. Otherwise the long view would sell what
 * the short one just bought, again and again.
 */
function agreeing(short: readonly Ranked[], long: readonly Ranked[], minHistoryMs: number): Ranked[] {
  const byId = new Map(long.map((r) => [r.poolId, r]));
  return short
    .map((r): Ranked => {
      const l = byId.get(r.poolId);
      if (r.netApy === null || !l?.yield || l.netApy === null || l.yield.elapsedMs < minHistoryMs || l.netApy >= r.netApy) return r;
      const reasons = r.netApy > 0 && l.netApy <= 0 ? [...r.reasons, `net APY ${(l.netApy * 100).toFixed(2)}% over ${span(l.yield.elapsedMs)}`] : r.reasons;
      return { ...r, netApy: l.netApy, reasons, eligible: reasons.length === 0 };
    })
    .sort((a, b) => Number(b.eligible) - Number(a.eligible) || (b.netApy ?? -Infinity) - (a.netApy ?? -Infinity));
}

/** Why the vault wouldn't take a deposit in a pool, or wouldn't let it out again. */
const refusal = (v: VaultState, listed: ReadonlyMap<string, PricedPool>, s: DecisionSettings, entries: ReadonlyMap<string, number>) => (pool: Pool, quote: DepositQuote): string | undefined => {
  const p = listed.get(pool.poolId)!;
  if (!p.config.active) return "it isn't active in the vault's params";
  const entered = entries.get(pool.poolId) ?? 0;
  // Adding to a position isn't another round trip
  if (s.maxEntriesPerYear !== null && entered >= s.maxEntriesPerYear && lpHeld(v, p) === 0n) return `the vault entered it ${entered} times within a year, and the limit is ${s.maxEntriesPerYear}`;
  if (!passes(quote.expectedLp, minLpFloor(quote.amountA, pool, p.price, v.params.maxSlippage), s)) return "the deposit would lose more than the vault's max_slippage";
  const out = largestZapOut(p, quote.expectedLp, v, s);
  if (out < quote.expectedLp && fairValue(out, pool, p.price) < leastPart(s)) return "the vault's max_slippage wouldn't let the position out again";
  return undefined;
};
type Refusal = ReturnType<typeof refusal>;

/** How many orders the vault's ADA can carry: each takes its overhead along. */
const affordable = (cash: bigint, s: DecisionSettings) => Number(max(cash - MIN_VAULT_ADA, 0n) / (s.maxBatcherFee + s.outputAda));

/** Each pool's `max_weight` in the vault's params. */
const weightOf = (listed: ReadonlyMap<string, PricedPool>) => (poolId: string) => toBps(listed.get(poolId)!.config.maxWeight);

const lpHeld = (v: VaultState, p: PricedPool) => v.value[p.config.lpUnit] ?? 0n;

function zapOut(p: PricedPool, lp: bigint, s: DecisionSettings, reason: string): Trade {
  return {
    type: "zap-out",
    pool: p.index,
    poolId: p.config.poolId,
    amount: lp,
    expected: quoteZapOut(p.pool, false, lp, orderOptions(s)).expectedOut,
    reason,
  };
}

/** Sell liquidity for `missing` lovelace, from the pools that earn least. */
function raiseCash(
  v: VaultState,
  worth: Valuation,
  missing: bigint,
  listed: ReadonlyMap<string, PricedPool>,
  ranked: readonly Ranked[],
  s: DecisionSettings,
  notes: string[],
): Trade[] {
  const trades: Trade[] = [];
  const orders = affordable(worth.cash, s);
  if (orders === 0) notes.push(`the vault's ${ada(worth.cash)} can't carry an order: it needs a deposit first, or a gift of ADA and \`collect --donations\``);
  // rankPools has the best first
  for (const r of [...ranked].reverse()) {
    const p = listed.get(r.poolId)!;
    const lp = lpHeld(v, p);
    if (lp <= 0n || missing <= 0n || trades.length >= orders) continue;
    const most = largestZapOut(p, lp, v, s);
    /** What an order brings at worst, less the batcher's fee. */
    const brings = (x: bigint) => {
      try {
        return quoteZapOut(p.pool, false, x, orderOptions(s)).minimumReceive - s.maxBatcherFee;
      } catch {
        return -s.maxBatcherFee;
      }
    };
    if (brings(most) <= 0n) {
      notes.push(`pool ${p.index}: none of the position can be sold within the vault's max_slippage`);
      continue;
    }
    const amount = brings(most) <= missing ? most : largest(most, (x) => brings(x) < missing) + 1n;
    trades.push(zapOut(p, amount, s, "to pay withdrawals"));
    missing -= brings(amount);
  }
  if (trades.length > 0 && missing > 0n) notes.push(`this leaves ${ada(missing)} to raise in another round`);
  return trades;
}

/** Positions to leave, a part at a time if all of it would lose more than the vault accepts. */
function leave(
  v: VaultState,
  worth: Valuation,
  listed: ReadonlyMap<string, PricedPool>,
  toLeave: readonly Ranked[],
  toEnter: readonly Ranked[],
  refuse: Refusal,
  earned: ReadonlyMap<string, bigint> | undefined,
  leaveSettings: StrategySettings,
  s: DecisionSettings,
  notes: string[],
): Trade[] {
  // Only where the long view is known too: `toEnter` goes by a day's yield until then.
  const known = new Set(toLeave.filter((r) => r.eligible).map((r) => r.poolId));
  const targets = toEnter.filter((r) => known.has(r.poolId) && listed.get(r.poolId)!.config.active);
  const positions = [...listed.values()].flatMap((p) => (lpHeld(v, p) > 0n ? [{ poolId: p.config.poolId, lp: lpHeld(v, p) }] : []));
  const { actions, decisions } = rebalance(positions, [...toLeave], leaveSettings, worth.cash, { targets, weightBps: weightOf(listed), refuse, earned });
  const wanted = new Map(actions.flatMap((a) => (a.kind === "zap-out" ? [[a.poolId, a.quote.lp] as const] : [])));
  const orders = affordable(worth.cash, s);
  const trades: Trade[] = [];
  for (const d of decisions) {
    const p = listed.get(d.poolId)!;
    const target = d.target && listed.get(d.target);
    const why = target ? `to move to pool ${target.index}: ${d.reason}` : d.reason;
    if (d.decision === "hold") {
      notes.push(`pool ${p.index}: hold, ${why}`);
      continue;
    }
    const lp = wanted.get(d.poolId)!;
    const most = largestZapOut(p, lp, v, s);
    const value = fairValue(most, p.pool, p.price);
    if (most < lp && value < leastPart(s)) notes.push(`pool ${p.index}: would leave (${why}), but the vault's max_slippage only lets ${ada(value)} out`);
    else if (trades.length >= orders) notes.push(`pool ${p.index}: would leave (${why}), but the vault's ${ada(worth.cash)} can't carry another order`);
    else trades.push(zapOut(p, most, s, most < lp ? `part of the position, ${why}` : why));
  }
  return trades;
}

/** Deposits for the ADA over the reserve. */
function invest(
  v: VaultState,
  worth: Valuation,
  listed: ReadonlyMap<string, PricedPool>,
  ranked: readonly Ranked[],
  refuse: Refusal,
  s: DecisionSettings,
  notes: string[],
): Trade[] {
  const { params, datum } = v;
  // The vault measures its limits with the NAV of the latest `settle`: keep to both.
  const reserveOf = (part: { num: bigint; den: bigint }) => ceilDiv(max(worth.nav, datum.nav) * part.num, part.den);
  const reserve = max(MIN_VAULT_ADA, max(reserveOf(params.minBuffer), reserveOf({ num: s.cashReserveBps, den: 10_000n })));
  const existing = new Map<string, bigint>();
  for (const h of worth.holdings) if (h.kind === "lp") existing.set(v.params.pools[h.index]!.poolId, h.value);
  const a = allocate(worth.cash, [...ranked], s, {
    existing,
    vaultNav: min(worth.nav, datum.nav),
    reserve,
    weightBps: weightOf(listed),
    refuse,
  });
  for (const r of ranked) if (!r.eligible) notes.push(`pool ${listed.get(r.poolId)!.index}: not for new ADA, ${r.reasons.join("; ")}`);
  for (const x of a.skipped) notes.push(`pool ${listed.get(x.poolId)!.index}: no deposit, ${x.reason}`);
  return a.placed.map((x) => {
    const p = listed.get(x.poolId)!;
    return {
      type: "zap-in",
      pool: p.index,
      poolId: x.poolId,
      amount: x.size,
      expected: quoteDeposit(p.pool, x.size, 0n, orderOptions(s)).expectedLp,
      reason: `${(x.netApy * 100).toFixed(2)}% net APY: ${ada(x.expectedIncome)} over ${s.horizonDays} days, for ${ada(x.cost)} to get in and out`,
    };
  });
}
