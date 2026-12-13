import { describe, expect, it } from "vitest";

import { positionValue, type Pool } from "./quote.js";
import { roundTrip } from "./strategy.js";
import { bigPool } from "./test-fixtures.js";
import { accrue, EMPTY_VAULT, MIN_FIRST_DEPOSIT, previewDeposit, previewWithdraw, PRICE_SCALE, sharePrice, vaultNav, type VaultState } from "./vault.js";

const ADA = 1_000_000n;
const FEES = { performanceFeeBps: 1_000n, depositFeeBps: 0n, withdrawFeeBps: 0n };

describe("deposits", () => {
  it("the first deposit sets 1 share per lovelace and must be at least 10 ADA", () => {
    const d = previewDeposit(EMPTY_VAULT, 0n, 100n * ADA, FEES);
    expect(d.shares).toBe(100n * ADA);
    expect(d.state).toEqual({ totalShares: 100n * ADA, highWaterMark: PRICE_SCALE });
    expect(() => previewDeposit(EMPTY_VAULT, 0n, MIN_FIRST_DEPOSIT - 1n, FEES)).toThrow(/at least/);
  });

  it("later deposits buy at the share price and never lower it", () => {
    const s: VaultState = { totalShares: 100n * ADA, highWaterMark: PRICE_SCALE };
    const nav = 100n * ADA; // no profit: no fee
    const d = previewDeposit(s, nav, 50n * ADA, FEES);
    expect(d.accrual.fee).toBe(0n);
    expect(d.shares).toBe(50n * ADA);
    expect(sharePrice(d.state, nav + 50n * ADA)).toBeGreaterThanOrEqual(sharePrice(s, nav));
  });

  it("a deposit fee comes off the deposit", () => {
    const s: VaultState = { totalShares: 100n * ADA, highWaterMark: PRICE_SCALE };
    const d = previewDeposit(s, 100n * ADA, 100n * ADA, { ...FEES, depositFeeBps: 50n });
    expect(d.depositFee).toBe(500_000n);
    expect(d.shares).toBe(99_500_000n);
  });
});

describe("the performance fee", () => {
  const s: VaultState = { totalShares: 100n * ADA, highWaterMark: PRICE_SCALE };

  it("is 10% of the gain above the high-water mark, paid in new shares", () => {
    const a = accrue(s, 110n * ADA, FEES); // +10 ADA
    expect(a.fee).toBe(1n * ADA);
    // fungi-fi's new shares are worth exactly the fee (to rounding, in the holders' favour)
    const feeValue = (a.feeShares * 110n * ADA) / a.state.totalShares;
    expect(feeValue).toBeLessThanOrEqual(1n * ADA);
    expect(1n * ADA - feeValue).toBeLessThan(2n);
    // holders keep 9 of the 10 ADA gained
    expect((s.totalShares * 110n * ADA) / a.state.totalShares).toBeGreaterThanOrEqual(109n * ADA - 1n);
    expect(a.state.highWaterMark).toBe(sharePrice(a.state, 110n * ADA));
  });

  it("is nothing after a loss, nothing on the recovery, and only on new highs", () => {
    const high = accrue(s, 110n * ADA, FEES).state;
    const navAtHigh = (high.highWaterMark * high.totalShares) / PRICE_SCALE;
    expect(accrue(high, 90n * ADA, FEES).fee).toBe(0n); // loss
    expect(accrue(high, navAtHigh, FEES).fee).toBe(0n); // back to the high
    const again = accrue(high, navAtHigh + 10n * ADA, FEES);
    expect(again.fee).toBeGreaterThan(990_000n);
    expect(again.fee).toBeLessThanOrEqual(1n * ADA); // 10% of the 10 ADA above the high only
  });

  it("is nothing on an empty vault", () => {
    expect(accrue(EMPTY_VAULT, 0n, FEES).fee).toBe(0n);
  });
});

describe("withdrawals", () => {
  const pool = bigPool("01");
  const lp = roundTrip(pool, 30_000n * ADA).quote.expectedLp;
  const pools = new Map<string, Pool>([[pool.poolId, pool]]);
  const vault = { cash: 10_000n * ADA, positions: [{ poolId: pool.poolId, lp }], pools };
  const nav = vaultNav(vault.cash, vault.positions, pools);
  const state: VaultState = { totalShares: nav, highWaterMark: PRICE_SCALE }; // 1 lovelace a share: no fee due

  it("take a pro-rata slice of cash and LP, zapped to ADA at the withdrawer's cost", () => {
    const shares = state.totalShares / 4n;
    const w = previewWithdraw(state, vault, shares, FEES);
    expect(w.accrual.fee).toBe(0n);
    expect(w.cashPart).toBe((vault.cash * shares) / state.totalShares); // ≈ 2 500 ADA, floored
    expect(2_500n * ADA - w.cashPart).toBeLessThan(2n);
    expect(w.slices[0]!.lp).toBe((lp * shares) / state.totalShares);
    expect(w.actions.map((a) => a.kind)).toEqual(["zap-out"]);
    // less than a quarter of the NAV: the zap-out's swap fee and the order cost
    expect(w.payout).toBeLessThan(nav / 4n);
    expect(w.payout).toBeGreaterThan(nav / 4n - 30n * ADA);
    expect(w.minimumPayout).toBeLessThan(w.payout);
  });

  it("leave those who stay with no less cash or LP per share", () => {
    const shares = state.totalShares / 3n;
    const w = previewWithdraw(state, vault, shares, FEES);
    const cashLeft = vault.cash - w.cashPart;
    const lpLeft = lp - w.slices[0]!.lp;
    const sharesLeft = w.state.totalShares;
    // cross-multiplied: left / sharesLeft ≥ before / totalShares
    expect(cashLeft * state.totalShares).toBeGreaterThanOrEqual(vault.cash * sharesLeft);
    expect(lpLeft * state.totalShares).toBeGreaterThanOrEqual(lp * sharesLeft);
    expect(vaultNav(cashLeft, [{ poolId: pool.poolId, lp: lpLeft }], pools) * state.totalShares).toBeGreaterThanOrEqual(nav * sharesLeft);
  });

  it("can take everything, and refuses more than exists", () => {
    const all = previewWithdraw(state, vault, state.totalShares, FEES);
    expect(all.state.totalShares).toBe(0n);
    expect(all.slices[0]!.lp).toBe(lp);
    expect(() => previewWithdraw(state, vault, state.totalShares + 1n, FEES)).toThrow();
  });

  it("a withdrawal fee comes off the payout", () => {
    const w = previewWithdraw(state, vault, state.totalShares / 4n, { ...FEES, withdrawFeeBps: 10n });
    expect(w.withdrawFee).toBe(w.gross / 1000n);
    expect(w.payout).toBe(w.gross - w.withdrawFee);
  });

  it("NAV is cash plus positions at spot", () => {
    expect(nav).toBe(10_000n * ADA + positionValue(pool, lp).valueA);
  });
});
