// The vault's share and fee arithmetic (spec/porcini.md, "Vault accounting").
//
// A user owns shares of the whole vault. Deposits buy shares at the current
// share price; withdrawals take a pro-rata slice of everything the vault holds
// and pay for turning it into ADA themselves, so those who stay are never
// diluted. fungi-fi's performance fee is charged only on share-price gains
// above the high-water mark. Rounding always favours the vault.
import { floorDiv } from "./math.js";
import { positionValue, quoteZapOut, type Pool } from "./quote.js";
import { DEFAULT_SETTINGS, orderCost, type Action, type Position, type StrategySettings } from "./strategy.js";

/** Share prices are lovelace per share × PRICE_SCALE. */
export const PRICE_SCALE = 10n ** 18n;
/** The first deposit must be at least this, so a share-price inflation attack is uneconomic. */
export const MIN_FIRST_DEPOSIT = 10_000_000n;

export type VaultState = {
  totalShares: bigint;
  /** The share price on which the performance fee has been charged so far. */
  highWaterMark: bigint;
};

export type VaultFees = { performanceFeeBps: bigint; depositFeeBps: bigint; withdrawFeeBps: bigint };

/** Placeholders until the fee levels are agreed. */
export const DEFAULT_FEES: VaultFees = { performanceFeeBps: 1_000n, depositFeeBps: 0n, withdrawFeeBps: 0n };

export const EMPTY_VAULT: VaultState = { totalShares: 0n, highWaterMark: PRICE_SCALE };

const bps = (x: bigint, b: bigint) => floorDiv(x * b, 10_000n);

export const sharePrice = (state: VaultState, nav: bigint) => (state.totalShares === 0n ? PRICE_SCALE : floorDiv(nav * PRICE_SCALE, state.totalShares));

/** The vault's net asset value: idle lovelace plus every position at spot. */
export function vaultNav(cash: bigint, positions: Position[], pools: Map<string, Pool>): bigint {
  let nav = cash;
  for (const p of positions) {
    const pool = pools.get(p.poolId);
    if (!pool) throw new Error(`no state for pool ${p.poolId}: can't value the vault`);
    nav += positionValue(pool, p.lp).valueA;
  }
  return nav;
}

export type Accrual = {
  /** The performance fee, in lovelace of value. */
  fee: bigint;
  /** New shares minted to fungi-fi for it. */
  feeShares: bigint;
  state: VaultState;
};

/** Charge the performance fee on any rise above the high-water mark. */
export function accrue(state: VaultState, nav: bigint, fees: VaultFees = DEFAULT_FEES): Accrual {
  const price = sharePrice(state, nav);
  if (state.totalShares === 0n || price <= state.highWaterMark) return { fee: 0n, feeShares: 0n, state };
  const fee = floorDiv((price - state.highWaterMark) * state.totalShares * fees.performanceFeeBps, 10_000n * PRICE_SCALE);
  if (fee <= 0n || fee >= nav) return { fee: 0n, feeShares: 0n, state };
  // Mint shares worth `fee` after the mint: s / (S + s) = fee / nav.
  const feeShares = floorDiv(fee * state.totalShares, nav - fee);
  const totalShares = state.totalShares + feeShares;
  const after = floorDiv(nav * PRICE_SCALE, totalShares);
  return { fee, feeShares, state: { totalShares, highWaterMark: after > state.highWaterMark ? after : state.highWaterMark } };
}

export type DepositPreview = {
  accrual: Accrual;
  amount: bigint;
  depositFee: bigint;
  shares: bigint;
  /** The state after the accrual and the deposit (nav grows by amount − depositFee). */
  state: VaultState;
};

export function previewDeposit(state: VaultState, nav: bigint, amount: bigint, fees: VaultFees = DEFAULT_FEES): DepositPreview {
  if (amount <= 0n) throw new Error("the deposit must be positive");
  const accrual = accrue(state, nav, fees);
  const s = accrual.state;
  const depositFee = bps(amount, fees.depositFeeBps);
  const net = amount - depositFee;
  let shares: bigint;
  if (s.totalShares === 0n) {
    if (amount < MIN_FIRST_DEPOSIT) throw new Error(`the first deposit must be at least ${MIN_FIRST_DEPOSIT} lovelace`);
    shares = net;
  } else {
    if (nav <= 0n) throw new Error("the vault has shares but no value: refusing deposits");
    shares = floorDiv(net * s.totalShares, nav);
  }
  if (shares <= 0n) throw new Error(`a deposit of ${amount} lovelace buys no shares`);
  const totalShares = s.totalShares + shares;
  return {
    accrual,
    amount,
    depositFee,
    shares,
    state: { totalShares, highWaterMark: s.totalShares === 0n ? PRICE_SCALE : s.highWaterMark },
  };
}

export type WithdrawPreview = {
  accrual: Accrual;
  shares: bigint;
  cashPart: bigint;
  /** The withdrawer's slice of each position, zapped out to ADA. */
  slices: { poolId: string; lp: bigint; expectedOut: bigint; minimumReceive: bigint }[];
  actions: Action[];
  /** What the zap-out orders cost (batcher and network fees), borne by the withdrawer. */
  orderCosts: bigint;
  gross: bigint;
  minimumGross: bigint;
  withdrawFee: bigint;
  payout: bigint;
  minimumPayout: bigint;
  state: VaultState;
};

/**
 * Withdraw `shares`: the withdrawer gets their pro-rata slice of the cash and
 * of every position, the positions zapped out to ADA at their own cost.
 */
export function previewWithdraw(
  state: VaultState,
  vault: { cash: bigint; positions: Position[]; pools: Map<string, Pool> },
  shares: bigint,
  fees: VaultFees = DEFAULT_FEES,
  s: StrategySettings = DEFAULT_SETTINGS,
): WithdrawPreview {
  const nav = vaultNav(vault.cash, vault.positions, vault.pools);
  const accrual = accrue(state, nav, fees);
  const st = accrual.state;
  if (shares <= 0n || shares > st.totalShares) throw new Error(`shares must be in 1..${st.totalShares}`);
  const cashPart = floorDiv(vault.cash * shares, st.totalShares);
  const slices: WithdrawPreview["slices"] = [];
  const actions: Action[] = [];
  for (const p of vault.positions) {
    const lp = floorDiv(p.lp * shares, st.totalShares);
    if (lp <= 0n) continue;
    const pool = vault.pools.get(p.poolId)!;
    const zap = quoteZapOut(pool, false, lp, { slippageBps: s.slippageBps, maxBatcherFee: s.maxBatcherFee, outputAda: s.outputAda });
    slices.push({ poolId: p.poolId, lp, expectedOut: zap.expectedOut, minimumReceive: zap.minimumReceive });
    actions.push({ kind: "zap-out", poolId: p.poolId, lpUnit: pool.lpUnit, quote: zap });
  }
  const orderCosts = BigInt(actions.length) * orderCost(s);
  const gross = cashPart + slices.reduce((a, x) => a + x.expectedOut, 0n) - orderCosts;
  const minimumGross = cashPart + slices.reduce((a, x) => a + x.minimumReceive, 0n) - orderCosts;
  if (gross <= 0n) throw new Error(`withdrawing ${shares} shares returns nothing after ${orderCosts} lovelace of order costs`);
  const withdrawFee = bps(gross, fees.withdrawFeeBps);
  return {
    accrual,
    shares,
    cashPart,
    slices,
    actions,
    orderCosts,
    gross,
    minimumGross,
    withdrawFee,
    payout: gross - withdrawFee,
    minimumPayout: minimumGross - bps(minimumGross, fees.withdrawFeeBps),
    state: { totalShares: st.totalShares - shares, highWaterMark: st.highWaterMark },
  };
}
