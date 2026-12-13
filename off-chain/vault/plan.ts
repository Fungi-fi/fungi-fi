// Planning the vault's transactions (spec/vault.md): what each must contain for the
// vault's scripts to accept it, worked out the way they do. Pure: no wallet, no network.
//
// Each limit of the params is checked here too, so that a transaction that can't work
// is refused with the reason, rather than by a script that only says no.
import type { Asset, OrderStep } from "../minswap/data.js";
import {
  planDeposit,
  planSwap,
  planWithdraw,
  planZapOut,
  type PoolView,
  type Value,
} from "../minswap/liquidity.js";
import { unitOf } from "../minswap/pool.js";
import { addValues, subtractValue } from "../minswap/script-owner.js";
import type { ParamsDatum, PendingOrder, PoolConfig, Rational, UserOrder, VaultDatum } from "./data.js";
import {
  fairValue,
  isNearOracle,
  isWithin,
  minLpFloor,
  minRemovedFloor,
  minSwappedFloor,
  minZapOutFloor,
  realise,
  toLovelace,
  toShares,
  unrealisedFee,
} from "./math.js";

const get = (v: Value, unit: string) => v[unit] ?? 0n;
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const pct = (r: Rational) => `${Number((r.num * 10_000n) / r.den) / 100}%`;

/** A pool of the params, as read on chain, with its price. */
export type PricedPool = { index: number; config: PoolConfig; view: PoolView; price: Rational };

const label = (p: PricedPool) => `pool ${p.index} (${p.config.assetB.policyId.slice(0, 8)}…)`;

export function checkPrice(p: PricedPool, params: ParamsDatum) {
  if (!isNearOracle(p.view.datum, p.price, params.maxOracleDev)) {
    throw new Error(`${label(p)}: its price is more than ${pct(params.maxOracleDev)} away from the oracle's`);
  }
}

// ---------------------------------------------------------------------------
// Sending orders to Minswap
// ---------------------------------------------------------------------------

/**
 * What to do with a pool:
 *   zap-in   Ada → LP        amount in lovelace
 *   zap-out  LP → Ada        amount in LP
 *   remove   LP → both       amount in LP
 *   swap     token → Ada     amount in the token
 */
export type DexAction = { type: "zap-in" | "zap-out" | "remove" | "swap"; pool: number; amount: bigint };

export type OrderOptions = {
  /** Tolerance against the quote, in basis points. The vault's own limit applies on top. */
  slippageBps: bigint;
  maxBatcherFee: bigint;
  /** Ada that carries the result back. */
  outputAda: bigint;
  /** If it can't be filled, the batcher returns it, instead of leaving it there. */
  killable: boolean;
};

export const DEFAULT_ORDER_OPTIONS: OrderOptions = {
  slippageBps: 100n,
  maxBatcherFee: 2_000_000n,
  outputAda: 2_000_000n,
  killable: false,
};

export type PlannedOrder = {
  pool: PricedPool;
  action: DexAction;
  step: OrderStep;
  /** What the order's output holds: what is traded, and the overhead. */
  value: Value;
  minReturn: Value;
  /** Value of the pool's LP tokens that the vault holds (only checked to add liquidity). */
  position: bigint;
  /** What the pool would return now. */
  expected: Value;
};

/**
 * One order, with a minimum that both the vault and the slippage asked for accept.
 *
 * `held` is what the vault has left when the script gets to this order: it goes through
 * them in order, and measures the position with that.
 */
export function planDexOrder(
  pool: PricedPool,
  action: DexAction,
  ctx: { params: ParamsDatum; nav: bigint; held: Value; options: OrderOptions },
): PlannedOrder {
  const { params, nav, held, options } = ctx;
  const { config, view, price } = pool;
  const { killable, maxBatcherFee, outputAda } = options;
  const { amount } = action;
  const name = `${action.type} on ${label(pool)}`;
  if (amount <= 0n) throw new Error(`${name}: the amount must be positive`);
  checkPrice(pool, params);
  if (maxBatcherFee + outputAda > params.maxDexFee) {
    throw new Error(`${name}: an overhead of ${maxBatcherFee + outputAda} lovelace is over the vault's limit, ${params.maxDexFee}`);
  }

  const { datum } = view;
  const lpUnit = unitOf(config.lpAsset);
  const tokenUnit = unitOf(config.assetB);
  const slippage = params.maxSlippage;
  const position = fairValue(get(held, lpUnit), datum, price);
  /** The vault refuses a lower minimum, and Minswap can't pay more than what is expected. */
  const atLeast = (floor: bigint, wanted: bigint, expected: bigint, what: string) => {
    if (expected < floor) {
      throw new Error(
        `${name}: it would return ${expected} ${what}, and the vault wants at least ${floor} ` +
          `(max_slippage ${pct(slippage)}, against the oracle). Send less, or wait for the price.`,
      );
    }
    return max(floor, wanted);
  };
  const opts = { slippageBps: options.slippageBps, maxBatcherFee, outputAda };
  const enough = (unit: string) => {
    if (get(held, unit) < amount) throw new Error(`${name}: the vault has ${get(held, unit)} of it, not ${amount}`);
  };
  const planned = (step: OrderStep, value: Value, minReturn: Value, expected: Value): PlannedOrder => ({
    pool,
    action,
    step,
    value,
    minReturn,
    position,
    expected,
  });

  switch (action.type) {
    case "zap-in": {
      if (!config.active) throw new Error(`${name}: the pool isn't active in the params`);
      if (!isWithin(position + amount, config.maxWeight, nav)) {
        throw new Error(`${name}: the position would be ${position + amount} lovelace, over ${pct(config.maxWeight)} of the NAV (${nav})`);
      }
      const p = planDeposit(view, amount, 0n, opts);
      const minimumLp = atLeast(minLpFloor(amount, datum, price, slippage), p.minimumLp, p.expectedLp, "LP");
      return planned(
        { type: "Deposit", amount: { type: "Specific", amountA: amount, amountB: 0n }, minimumLp, killable },
        p.orderValue,
        { [lpUnit]: minimumLp },
        { [lpUnit]: p.expectedLp },
      );
    }
    case "zap-out": {
      enough(lpUnit);
      const p = planZapOut(view, false, amount, opts);
      const minimumReceive = atLeast(minZapOutFloor(amount, datum, price, slippage), p.minimumReceive, p.expectedOut, "lovelace");
      return planned(
        { type: "ZapOut", aToB: false, amount: { type: "Specific", lp: amount }, minimumReceive, killable },
        p.orderValue,
        { lovelace: minimumReceive },
        { lovelace: p.expectedOut },
      );
    }
    case "remove": {
      enough(lpUnit);
      const p = planWithdraw(view, amount, opts);
      const floor = (reserve: bigint) => minRemovedFloor(amount, reserve, datum.totalLiquidity, slippage);
      const minimumA = atLeast(floor(datum.reserveA), p.minimumA, p.expectedA, "lovelace");
      const minimumB = atLeast(floor(datum.reserveB), p.minimumB, p.expectedB, "of the token");
      return planned(
        { type: "Withdraw", amount: { type: "Specific", lp: amount }, minimumA, minimumB, killable },
        p.orderValue,
        { lovelace: minimumA, [tokenUnit]: minimumB },
        { lovelace: p.expectedA, [tokenUnit]: p.expectedB },
      );
    }
    case "swap": {
      enough(tokenUnit);
      const p = planSwap(view, false, amount, opts);
      const minimumReceive = atLeast(minSwappedFloor(amount, price, slippage), p.minimumReceive, p.expectedOut, "lovelace");
      return planned(
        { type: "SwapExactIn", aToB: false, amount: { type: "Specific", amountIn: amount }, minimumReceive, killable },
        p.orderValue,
        { lovelace: minimumReceive },
        { lovelace: p.expectedOut },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Taking in what Minswap returned
// ---------------------------------------------------------------------------

const covers = (value: Value, required: Value, allowance: bigint) =>
  Object.entries(required).every(([unit, q]) => get(value, unit) + (unit === "lovelace" ? allowance : 0n) >= q);

/** Whether a return completes an order: filled, or given back less its fee. */
export const completes = (value: Value, order: PendingOrder, maxDexFee: bigint) =>
  covers(value, order.minReturn, 0n) || covers(value, order.sent, maxDexFee);

const onlyListed = (value: Value, pools: readonly PoolConfig[]) => {
  const listed = new Set(["lovelace", ...pools.flatMap((p) => [unitOf(p.lpAsset), unitOf(p.assetB)])]);
  return Object.keys(value).every((unit) => listed.has(unit));
};

/**
 * Which return completes which pending order: the index into `pending` for each of
 * `values`, or undefined for those that complete none. Every order needs one, since the
 * vault only collects when all of them are back. Undefined if that isn't the case yet.
 */
export function matchReturns(
  values: readonly Value[],
  pending: readonly PendingOrder[],
  params: Pick<ParamsDatum, "maxDexFee" | "pools">,
): (number | undefined)[] | undefined {
  const usable = values.map((v) => onlyListed(v, params.pools));
  const takenBy: (number | undefined)[] = pending.map(() => undefined);
  // Maximum matching by augmenting paths: one return can fit several orders, and the
  // first that fits may be the only one for another.
  const assign = (order: number, seen: Set<number>): boolean => {
    for (const [i, v] of values.entries()) {
      if (!usable[i] || seen.has(i) || !completes(v, pending[order]!, params.maxDexFee)) continue;
      seen.add(i);
      const other = takenBy.indexOf(i);
      if (other < 0 || assign(other, seen)) {
        takenBy[order] = i;
        return true;
      }
    }
    return false;
  };
  for (const order of pending.keys()) if (!assign(order, new Set())) return undefined;
  return values.map((_, i) => {
    const order = takenBy.indexOf(i);
    return order < 0 ? undefined : order;
  });
}

/**
 * The redeemer's `returns`: for each return in input order, the position of its order
 * among those that the previous ones left.
 */
export function returnPositions(orders: readonly (number | undefined)[]): number[] {
  const left = orders.filter((o) => o !== undefined).sort((a, b) => a - b);
  return orders.map((o) => {
    if (o === undefined) return -1;
    const at = left.indexOf(o);
    left.splice(at, 1);
    return at;
  });
}

// ---------------------------------------------------------------------------
// Rebalancing: collect, then send
// ---------------------------------------------------------------------------

export type RebalancePlan = {
  orders: PlannedOrder[];
  returns: number[];
  /** Paid to the treasury. */
  fee: bigint;
  value: Value;
  datum: VaultDatum;
};

/** The vault's value with everything that came back, and the Ada in it less what was sent. */
export function takeIn(value: Value, returned: readonly { value: Value }[], datum: Pick<VaultDatum, "pending">) {
  const collected = addValues(value, ...returned.map((r) => r.value));
  const sent = datum.pending.reduce((s, o) => s + get(o.sent, "lovelace"), 0n);
  return { collected, received: get(collected, "lovelace") - get(value, "lovelace") - sent };
}

/**
 * @param returned what comes back, in input order, with the pending order each completes
 * @param now the start of the validity range, or undefined when it isn't the manager
 */
export function planRebalance(p: {
  params: ParamsDatum;
  datum: VaultDatum;
  value: Value;
  returned: readonly { value: Value; order?: number }[];
  actions: readonly DexAction[];
  pools: ReadonlyMap<number, PricedPool>;
  options: OrderOptions;
  /** What the vault holds once everything is collected, to pay the fee on what was sold. */
  holdings?: readonly HoldingValue[];
  now?: bigint;
}): RebalancePlan {
  const { params, datum } = p;
  if (p.actions.length > 0 && p.now === undefined) throw new Error("only the manager can send orders");
  if (p.actions.length === 0 && p.returned.length === 0) throw new Error("nothing to do: no orders to send, and nothing to collect");
  if (p.returned.filter((r) => r.order !== undefined).length !== datum.pending.length) {
    throw new Error("every order in flight must be completed at once");
  }

  const { collected, received } = takeIn(p.value, p.returned, datum);
  const remaining = p.holdings?.reduce((s, h) => s + h.value, 0n);
  // Without prices, no fee is paid: the earnings stay in the cost, for a later sale.
  const { fee, cost } =
    remaining === undefined ? { fee: 0n, cost: datum.cost - received } : realise(remaining, datum.cost, received, params.perfFee);
  const invested = remaining ?? (received < datum.invested ? datum.invested - received : 0n);

  // The script wants at most one order for each pool, in the order of the params.
  const actions = [...p.actions].sort((x, y) => x.pool - y.pool);
  let held = subtractValue(collected, { lovelace: fee });
  const orders: PlannedOrder[] = [];
  for (const [i, action] of actions.entries()) {
    if (actions[i - 1]?.pool === action.pool) throw new Error(`pool ${action.pool}: only one order for each pool at a time`);
    const pool = p.pools.get(action.pool);
    if (!pool) throw new Error(`there is no pool ${action.pool} in the params`);
    const order = planDexOrder(pool, action, { params, nav: datum.nav, held, options: p.options });
    if (get(order.value, "lovelace") > get(held, "lovelace")) {
      throw new Error(`the vault has ${get(held, "lovelace")} lovelace left, and the order needs ${get(order.value, "lovelace")}`);
    }
    held = subtractValue(held, order.value);
    orders.push(order);
  }
  if (actions.some((a) => a.type === "zap-in")) {
    const { num, den } = params.minBuffer;
    if (get(held, "lovelace") * den < num * datum.nav) {
      throw new Error(`the vault must keep ${pct(params.minBuffer)} of its NAV (${datum.nav}) in Ada: ${get(held, "lovelace")} lovelace would remain`);
    }
  }
  return {
    orders,
    returns: returnPositions(p.returned.map((r) => r.order)),
    fee,
    value: held,
    datum: {
      ...datum,
      invested,
      cost,
      // Latest first
      pending: orders.map((o) => ({ sent: o.value, minReturn: o.minReturn })).reverse(),
      lastActivity: p.now ?? datum.lastActivity,
    },
  };
}

// ---------------------------------------------------------------------------
// Settling: value the vault, fill users' orders
// ---------------------------------------------------------------------------

export type HoldingValue = { asset: Asset; amount: bigint; pool: PricedPool; isLp: boolean; value: bigint };

/** Every asset of the vault but Ada and its token, in the order of the ledger's value. */
export function valueHoldings(
  value: Value,
  vaultToken: Asset,
  pools: ReadonlyMap<number, PricedPool>,
  params: ParamsDatum,
): HoldingValue[] {
  return Object.keys(value)
    .filter((unit) => unit !== "lovelace" && unit !== unitOf(vaultToken) && value[unit] !== 0n)
    .sort()
    .map((unit) => {
      const index = params.pools.findIndex((c) => unit === unitOf(c.lpAsset) || unit === unitOf(c.assetB));
      const pool = pools.get(index);
      if (index < 0) throw new Error(`the vault holds ${unit}, which no pool in the params lists`);
      if (!pool) throw new Error(`pool ${index} wasn't read`);
      checkPrice(pool, params);
      const amount = value[unit]!;
      const isLp = unit === unitOf(pool.config.lpAsset);
      return {
        asset: isLp ? pool.config.lpAsset : pool.config.assetB,
        amount,
        pool,
        isLp,
        value: isLp ? fairValue(amount, pool.view.datum, pool.price) : (amount * pool.price.num) / pool.price.den,
      };
    });
}

/** The pools needed to value the vault. */
export const poolsHeld = (value: Value, params: ParamsDatum) =>
  params.pools.flatMap((c, i) => (get(value, unitOf(c.lpAsset)) > 0n || get(value, unitOf(c.assetB)) > 0n ? [i] : []));

export type Fill = { order: UserOrder; payout: Value; lovelace: bigint; shares: bigint };

/** Why an order can't be filled at this price, or what it gets. */
export function planFill(
  order: UserOrder,
  value: Value,
  shareUnit: string,
  at: { nav: bigint; totalShares: bigint; paused: boolean },
): Fill | { skip: string } {
  const extra = Object.keys(value).filter((u) => u !== "lovelace" && u !== shareUnit && value[u] !== 0n);
  // Nothing on chain protects these: the payout only has to hold Ada and shares.
  if (extra.length > 0) return { skip: `it holds other tokens, which would be lost: ${extra.join(", ")}` };
  const rest = get(value, "lovelace") - order.fee;
  const { action } = order;
  if (action.type === "Deposit") {
    const shares = toShares(action.lovelace, at.nav, at.totalShares);
    if (at.paused) return { skip: "deposits are paused" };
    if (action.lovelace <= 0n) return { skip: "its amount isn't positive" };
    if (shares < order.minOut) return { skip: `it would get ${shares} shares, less than its minimum of ${order.minOut}` };
    if (rest < action.lovelace) return { skip: "it holds less than what it deposits" };
    return {
      order,
      payout: addValues({ lovelace: rest - action.lovelace }, { [shareUnit]: get(value, shareUnit) + shares }),
      lovelace: action.lovelace,
      shares,
    };
  }
  const out = toLovelace(action.shares, at.nav, at.totalShares);
  const left = get(value, shareUnit) - action.shares;
  if (action.shares <= 0n) return { skip: "its amount isn't positive" };
  if (out < order.minOut) return { skip: `it would get ${out} lovelace, less than its minimum of ${order.minOut}` };
  if (left < 0n) return { skip: "it holds fewer shares than it withdraws" };
  if (rest + out < 0n) return { skip: "it holds less than its fee" };
  return {
    order,
    payout: { lovelace: rest + out, ...(left > 0n ? { [shareUnit]: left } : {}) },
    lovelace: -out,
    shares: -action.shares,
  };
}

/** The NAV that `settle` computes: without the fee set aside on unrealised earnings. */
export function netAssetValue(value: Value, holdings: readonly HoldingValue[], datum: VaultDatum, params: ParamsDatum) {
  const invested = holdings.reduce((s, h) => s + h.value, 0n);
  return { invested, nav: get(value, "lovelace") + invested - unrealisedFee(invested, datum.cost, params.perfFee) };
}
