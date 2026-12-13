// What the vault is worth and what it accepts, as its scripts compute it
// (spec/vault.md; spec/porcini.md, "The vault"). Pure, bigint only.
//
// Ported, not imported (AGENTS.md rule 5), from off-chain/vault/math.ts and plan.ts,
// which follow on-chain/lib/bonsai/v1/nav.ak and v2/fees.ak. vault.test.ts has
// vectors made with the off-chain code: keep them in step.
import { calculateSqrt, ceilDiv, floorDiv } from "./math.js";
import type { Pool, Value } from "./quote.js";

export type Rational = { num: bigint; den: bigint };

/** A pool that the vault may use. Its position in the params is its index. */
export type PoolConfig = {
  /** The LP token's unit, and its name: what Porcini calls the pool's id. */
  lpUnit: string;
  poolId: string;
  /** The unit of the asset that isn't ADA. */
  token: string;
  oracleFeed: string;
  maxWeight: Rational;
  active: boolean;
};

/** The part of the params that decisions depend on. */
export type VaultParams = {
  perfFee: Rational;
  pools: PoolConfig[];
  minBuffer: Rational;
  maxSlippage: Rational;
  maxOracleDev: Rational;
  maxDexFee: bigint;
  oracleMaxAge: bigint;
  escapeTimeout: bigint;
  paused: boolean;
};

export type PendingOrder = { sent: Value; minReturn: Value };

export type VaultDatum = {
  totalShares: bigint;
  nav: bigint;
  invested: bigint;
  cost: bigint;
  /** The Minswap orders in flight. */
  pending: PendingOrder[];
  /** The manager's latest transaction, POSIX ms. */
  lastActivity: bigint;
};

export type UserAction = { type: "deposit"; lovelace: bigint } | { type: "withdraw"; shares: bigint };
/** A user's order, waiting for `settle`. */
export type UserOrder = { ref: string; value: Value; action: UserAction; fee: bigint; minOut: bigint };

/** Lovelace per base unit of a pool's token, as its feed says, and when it was published. */
export type OraclePrice = Rational & { timestamp: bigint };

/** Everything that Porcini reads of the vault. */
export type VaultState = {
  ref: string;
  params: VaultParams;
  datum: VaultDatum;
  /** What the vault holds, without its own token. */
  value: Value;
  shareToken: string;
  /** What else is at the vault's address: what Minswap returned, or what someone gave. */
  returns: { ref: string; value: Value }[];
  orders: UserOrder[];
  /** By pool index. A feed that isn't there or can't be read has none. */
  prices: Map<number, OraclePrice>;
};

/** off-chain/vault/txs.ts MIN_VAULT_ADA: what `settle` leaves in the vault at least. */
export const MIN_VAULT_ADA = 5_000_000n;

const get = (v: Value, unit: string) => v[unit] ?? 0n;

// ---------------------------------------------------------------------------
// nav.ak and fees.ak
// ---------------------------------------------------------------------------

type Reserves = Pick<Pool, "reserveA" | "reserveB" | "totalLiquidity">;

/** The smallest x >= 0 with x² · unit >= square. */
function rootAbove(square: bigint, unit: bigint): bigint {
  const x = calculateSqrt(square / unit);
  return x * x * unit >= square ? x : x + 1n;
}

/** Fair value of `lp` LP tokens at the oracle's price, rounded down: 2·sqrt(ra·rb·p)·lp/L. */
export const fairValue = (lp: bigint, p: Reserves, price: Rational) =>
  calculateSqrt((4n * p.reserveA * p.reserveB * price.num * lp * lp) / (price.den * p.totalLiquidity * p.totalLiquidity));

/** The least `minimum_lp` that the vault accepts for a deposit of `lovelace`. */
export function minLpFloor(lovelace: bigint, p: Reserves, price: Rational, slippage: Rational): bigint {
  const kept = lovelace * p.totalLiquidity * (slippage.den - slippage.num);
  return rootAbove(kept * kept * price.den, slippage.den * slippage.den * 4n * p.reserveA * p.reserveB * price.num);
}

/** The least `minimum_receive` that the vault accepts to zap `lp` out to ADA. */
export function minZapOutFloor(lp: bigint, p: Reserves, price: Rational, slippage: Rational): bigint {
  const kept = lp * (slippage.den - slippage.num);
  const unit = slippage.den * p.totalLiquidity;
  return rootAbove(4n * p.reserveA * p.reserveB * price.num * kept * kept, unit * unit * price.den);
}

/** Whether the pool's spot price is close enough to the oracle's for the vault to use either. */
export function isNearOracle(p: Reserves, price: Rational, maxDeviation: Rational): boolean {
  const spot = p.reserveA * price.den;
  const oracle = p.reserveB * price.num;
  const deviation = spot > oracle ? spot - oracle : oracle - spot;
  return deviation * maxDeviation.den <= maxDeviation.num * oracle;
}

/** The fee on earnings that weren't realised yet, which `settle` keeps out of the NAV. Rounded up. */
export const unrealisedFee = (invested: bigint, cost: bigint, perfFee: Rational) =>
  invested > cost ? ceilDiv((invested - cost) * perfFee.num, perfFee.den) : 0n;

/** Shares for a deposit, and lovelace for a withdrawal, both rounded down. */
export const toShares = (lovelace: bigint, nav: bigint, totalShares: bigint) => floorDiv(lovelace * totalShares, nav);
export const toLovelace = (shares: bigint, nav: bigint, totalShares: bigint) => floorDiv(shares * nav, totalShares);

/** A fraction of the params in basis points, rounded down. */
export const toBps = (r: Rational) => floorDiv(r.num * 10_000n, r.den);

// ---------------------------------------------------------------------------
// Valuing the vault
// ---------------------------------------------------------------------------

/** A pool of the params as it is now, and the price to value it at. */
export type PricedPool = {
  index: number;
  config: PoolConfig;
  pool: Pool;
  price: Rational;
  /** Why the oracle's price can't be used now. `price` is then the pool's own. */
  stale?: string;
};

/**
 * The vault's pools with their prices. The oracle's is used if the vault would accept it.
 * Otherwise it has to be published again before the vault can do anything with the pool,
 * and what is worked out here assumes that it will agree with the pool. `maxGap` is how far
 * from the pool's it can be: by default, as far as the vault allows.
 */
export function pricePools(
  v: VaultState,
  pools: ReadonlyMap<string, Pool>,
  now: bigint,
  maxGap: Rational = v.params.maxOracleDev,
): Map<number, PricedPool> {
  const out = new Map<number, PricedPool>();
  for (const [index, config] of v.params.pools.entries()) {
    const pool = pools.get(config.poolId);
    if (!pool) continue;
    const oracle = v.prices.get(index);
    let stale: string | undefined;
    if (!oracle || oracle.num <= 0n || oracle.den <= 0n) stale = "it has no price feed";
    // A little before the limit, so that it's still good when a transaction arrives
    else if (now - oracle.timestamp > (v.params.oracleMaxAge * 9n) / 10n) stale = `its price is ${(now - oracle.timestamp) / 60_000n} min old`;
    else if (!isNearOracle(pool, oracle, v.params.maxOracleDev)) stale = "its price is too far from the oracle's";
    else if (!isNearOracle(pool, oracle, maxGap)) stale = "its price moved since, which a trade would lose on";
    out.set(index, { index, config, pool, price: stale || !oracle ? { num: pool.reserveA, den: pool.reserveB } : oracle, stale });
  }
  return out;
}

export type Holding = { index: number; kind: "lp" | "token"; amount: bigint; value: bigint };

export type Valuation = {
  cash: bigint;
  holdings: Holding[];
  invested: bigint;
  /** As the next `settle` would find it. */
  nav: bigint;
};

/** What the vault is worth. Throws if it holds something that can't be valued, as `settle` would fail. */
export function valueVault(v: VaultState, priced: ReadonlyMap<number, PricedPool>): Valuation {
  const holdings: Holding[] = [];
  for (const [unit, amount] of Object.entries(v.value)) {
    if (unit === "lovelace" || amount === 0n) continue;
    const index = v.params.pools.findIndex((c) => unit === c.lpUnit || unit === c.token);
    if (index < 0) throw new Error(`the vault holds ${unit}, which no pool in its params lists`);
    const p = priced.get(index);
    if (!p) throw new Error(`the vault holds ${unit}, and its pool ${v.params.pools[index]!.poolId} isn't on chain`);
    const kind = unit === p.config.lpUnit ? "lp" : "token";
    holdings.push({ index, kind, amount, value: kind === "lp" ? fairValue(amount, p.pool, p.price) : (amount * p.price.num) / p.price.den });
  }
  const cash = get(v.value, "lovelace");
  const invested = holdings.reduce((s, h) => s + h.value, 0n);
  return { cash, holdings, invested, nav: cash + invested - unrealisedFee(invested, v.datum.cost, v.params.perfFee) };
}

// ---------------------------------------------------------------------------
// Minswap's returns
// ---------------------------------------------------------------------------

const covers = (value: Value, required: Value, allowance: bigint) =>
  Object.entries(required).every(([unit, q]) => get(value, unit) + (unit === "lovelace" ? allowance : 0n) >= q);

/** Whether every order in flight is back, filled or refunded: `rebalance` only collects all of them at once. */
export function allReturned(v: Pick<VaultState, "datum" | "returns" | "params">): boolean {
  const listed = new Set(["lovelace", ...v.params.pools.flatMap((p) => [p.lpUnit, p.token])]);
  const usable = v.returns.map((r) => r.value).filter((x) => Object.keys(x).every((unit) => listed.has(unit)));
  const takenBy = new Map<number, number>();
  // Maximum matching: one return can fit several orders, and be the only one for another.
  const assign = (order: number, seen: Set<number>): boolean => {
    const { sent, minReturn } = v.datum.pending[order]!;
    for (const [i, value] of usable.entries()) {
      if (seen.has(i) || !(covers(value, minReturn, 0n) || covers(value, sent, v.params.maxDexFee))) continue;
      seen.add(i);
      const other = takenBy.get(i);
      if (other === undefined || assign(other, seen)) {
        takenBy.set(i, order);
        return true;
      }
    }
    return false;
  };
  return v.datum.pending.every((_, order) => assign(order, new Set()));
}

// ---------------------------------------------------------------------------
// Users' orders
// ---------------------------------------------------------------------------

export type OrderBook = {
  /** What the next `settle` would fill, and what each brings to the vault (negative for a withdrawal). */
  fillable: { order: UserOrder; lovelace: bigint }[];
  /** Withdrawals that the vault doesn't have the ADA for (negative too). */
  short: { order: UserOrder; lovelace: bigint }[];
  /** Orders that can't be filled as things are, and why. */
  skipped: { ref: string; why: string }[];
  /** The vault's ADA once the fillable ones are filled. */
  cashAfter: bigint;
};

/** What an order is worth to the vault (negative for a withdrawal), or why it can't be filled. */
function quoteOrder(o: UserOrder, shareToken: string, at: { nav: bigint; totalShares: bigint; paused: boolean }): bigint | string {
  if (Object.keys(o.value).some((u) => u !== "lovelace" && u !== shareToken && o.value[u] !== 0n)) return "it holds other tokens, which would be lost";
  const rest = get(o.value, "lovelace") - o.fee;
  if (o.action.type === "deposit") {
    const { lovelace } = o.action;
    if (at.paused) return "deposits are paused";
    if (lovelace <= 0n) return "its amount isn't positive";
    if (toShares(lovelace, at.nav, at.totalShares) < o.minOut) return "it would get fewer shares than its minimum";
    return rest < lovelace ? "it holds less than what it deposits" : lovelace;
  }
  const { shares } = o.action;
  const out = toLovelace(shares, at.nav, at.totalShares);
  if (shares <= 0n) return "its amount isn't positive";
  if (out < o.minOut) return "it would get less ADA than its minimum";
  if (get(o.value, shareToken) < shares) return "it holds fewer shares than it withdraws";
  return rest + out < 0n ? "it holds less than its fee" : -out;
}

/** What `settle` would do with the users' orders, in the order that it takes them (that of the inputs). */
export function readBook(v: VaultState, { cash, nav }: Valuation): OrderBook {
  const at = { nav, totalShares: v.datum.totalShares, paused: v.params.paused };
  const book: OrderBook = { fillable: [], short: [], skipped: [], cashAfter: cash };
  for (const order of [...v.orders].sort(byRef)) {
    const lovelace = quoteOrder(order, v.shareToken, at);
    if (typeof lovelace === "string") book.skipped.push({ ref: order.ref, why: lovelace });
    else if (book.cashAfter + lovelace < MIN_VAULT_ADA) book.short.push({ order, lovelace });
    else {
      book.fillable.push({ order, lovelace });
      book.cashAfter += lovelace;
    }
  }
  return book;
}

/** The ledger's order: by transaction id, then index. */
function byRef(x: { ref: string }, y: { ref: string }): number {
  const [a, b] = [x.ref.split("#"), y.ref.split("#")];
  return a[0] !== b[0] ? (a[0]! < b[0]! ? -1 : 1) : Number(a[1]) - Number(b[1]);
}

// ---------------------------------------------------------------------------
// Previews, for users
// ---------------------------------------------------------------------------

/** Shares that a deposit buys at this NAV. The order's own fee comes on top. */
export function previewDeposit(v: VaultState, { nav }: Valuation, lovelace: bigint) {
  if (lovelace <= 0n) throw new Error("the deposit must be positive");
  const shares = toShares(lovelace, nav, v.datum.totalShares);
  if (shares <= 0n) throw new Error(`a deposit of ${lovelace} lovelace buys no shares`);
  return { lovelace, shares, nav, totalShares: v.datum.totalShares, paused: v.params.paused };
}

/** ADA that shares are worth at this NAV, and whether the vault has it without selling liquidity. */
export function previewWithdraw(v: VaultState, { nav, cash }: Valuation, shares: bigint) {
  if (shares <= 0n || shares > v.datum.totalShares) throw new Error(`shares must be in 1..${v.datum.totalShares}`);
  const lovelace = toLovelace(shares, nav, v.datum.totalShares);
  return { shares, lovelace, nav, totalShares: v.datum.totalShares, needsSale: cash - lovelace < MIN_VAULT_ADA };
}
