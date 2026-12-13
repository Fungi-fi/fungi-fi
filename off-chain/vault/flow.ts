// Everything that the vault does, once, in order, with a check after each step. The
// devnet runs it (`just vault flow`), and so do the tests, on the emulator.
//
//   prices    publish the pools' spot prices
//   deposit   a user deposits, and the manager settles
//   zap-in    Ada → LP on Minswap
//   zap-out   a third of the LP → Ada
//   remove    another third → Ada and the token
//   swap      the token → Ada
//   cancel    send an order, and cancel it
//   withdraw  the user withdraws half of their shares, at the new price
//   close     the rest of the LP → Ada
import { Assets, type Client } from "@evolution-sdk/evolution";

import type { Value } from "../minswap/liquidity.js";
import { unitOf } from "../minswap/pool.js";
import type { DexAction } from "./plan.js";
import type { VaultSession } from "./session.js";

type Wallet = Client.SigningClient;

export const FLOW_STEPS = ["prices", "deposit", "zap-in", "zap-out", "remove", "swap", "cancel", "withdraw", "close"] as const;

const get = (v: Value, unit: string) => v[unit] ?? 0n;

export async function runFlow(
  s: VaultSession,
  p: {
    user: Wallet;
    batcher: Wallet;
    /** Index of the pool in the params. */
    pool: number;
    /** Lovelace that the user deposits, and that goes to the pool. */
    deposit: bigint;
    amount: bigint;
    log: (line: string) => void;
  },
) {
  const check = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`check failed: ${what}`);
    p.log(`  ok   ${what}`);
  };
  const begin = (step: (typeof FLOW_STEPS)[number]) => p.log(`\n=== ${step} ===`);
  const value = async () => (await s.state()).vault.value;

  const first = await s.state();
  const config = first.params.datum.pools[p.pool];
  if (!config) throw new Error(`there is no pool ${p.pool} in the params`);
  if (first.vault.datum.pending.length > 0) {
    throw new Error("the vault has orders in flight from before: `batch` or `cancel` them, and `collect`");
  }
  const [lp, token, share] = [unitOf(config.lpAsset), unitOf(config.assetB), unitOf(s.scripts.shares)];
  const userShares = async () => (await p.user.getWalletUtxos()).reduce((n, u) => n + Assets.getByUnit(u.assets, share), 0n);

  /** Send one order, have Minswap fill it, collect, and check what came back. */
  const trade = async (action: DexAction) => {
    const before = await value();
    const { plan } = await s.rebalance([action]);
    const order = plan.orders[0]!;
    check((await s.state()).vault.datum.pending.length === 1, "the order is in flight");
    await s.batch(p.batcher);
    const filled = await s.state();
    check((await s.dexOrders()).length === 0 && filled.returns.length > 0, "Minswap's batcher filled it, and paid the vault");
    await s.rebalance([]);
    const after = await s.state();
    check(after.vault.datum.pending.length === 0 && after.returns.length === 0, "the vault collected it");
    for (const [unit, min] of Object.entries(order.minReturn)) {
      // Ada also has the order's overhead, less the batcher's fee.
      const got = get(after.vault.value, unit) - get(before, unit) + (unit === "lovelace" ? get(order.value, unit) : 0n);
      const paid = action.type === "zap-in" ? 0n : min;
      check(unit === "lovelace" ? got >= paid : got >= min, `at least the minimum came back: ${got} ≥ ${min} ${unit === lp ? "LP" : unit === token ? "of the token" : "lovelace"}`);
    }
    return after;
  };

  begin("prices");
  await s.publishPrices();

  begin("deposit");
  const sharesBefore = await userShares();
  await s.placeOrder(p.user, { action: { type: "Deposit", lovelace: p.deposit }, fee: 1_000_000n, minOut: 1n });
  const settled = await s.settle();
  check(settled.fills.length >= 1, `settled at a NAV of ${settled.nav} lovelace`);
  const bought = (await userShares()) - sharesBefore;
  check(bought > 0n, `the user got ${bought} shares for ${p.deposit} lovelace`);

  begin("zap-in");
  const had = get(await value(), lp);
  const position = get((await trade({ type: "zap-in", pool: p.pool, amount: p.amount })).vault.value, lp) - had;

  begin("zap-out");
  await trade({ type: "zap-out", pool: p.pool, amount: position / 3n });

  begin("remove");
  const removed = await trade({ type: "remove", pool: p.pool, amount: position / 3n });
  const tokens = get(removed.vault.value, token);

  begin("swap");
  const swapped = await trade({ type: "swap", pool: p.pool, amount: tokens });
  check(get(swapped.vault.value, token) === 0n, "none of the token is left");

  begin("cancel");
  const beforeCancel = await value();
  await s.rebalance([{ type: "zap-in", pool: p.pool, amount: p.amount / 10n }]);
  await s.cancelDex();
  const { plan: refunded } = await s.rebalance([]);
  check(get(refunded.value, "lovelace") === get(beforeCancel, "lovelace"), "the whole order came back");

  begin("withdraw");
  await s.placeOrder(p.user, { action: { type: "Withdraw", shares: bought / 2n }, fee: 1_000_000n, minOut: 1n });
  const withdrawn = await s.settle();
  const paid = -withdrawn.fills.reduce((n, f) => n + (f.fill.lovelace < 0n ? f.fill.lovelace : 0n), 0n);
  check(paid > 0n, `${bought / 2n} shares paid ${paid} lovelace, at a NAV of ${withdrawn.nav}`);

  begin("close");
  await trade({ type: "zap-out", pool: p.pool, amount: position - 2n * (position / 3n) });
  const closed = await s.settle();
  check(closed.datum.pending.length === 0, `the vault's NAV is ${closed.datum.nav} lovelace for ${closed.datum.totalShares} shares`);
}
