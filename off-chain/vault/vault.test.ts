// The vault's transactions from end to end, on the emulator: the compiled scripts of the
// vault and of Minswap decide, and nothing goes to the network. Needs aiken, the project's
// blueprint and the Minswap checkout; skipped without them.
import { Assets } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { unitOf } from "../minswap/pool.js";
import type { Value } from "../minswap/liquidity.js";
import { makeWorld, TOKEN_A, TOKEN_B, worldParts, type World } from "./fixture.js";
import { runFlow } from "./flow.js";
import { DEFAULT_ORDER_OPTIONS } from "./plan.js";
import { buildAddPoolsTx, buildRebalanceTx, buildUpdateParamsTx } from "./txs.js";

const parts = worldParts();
const ADA = 1_000_000n;
const TIMEOUT = 120_000;

const lovelace = (v: Value) => v.lovelace ?? 0n;
const lpUnit = async (w: World, pool: number) => unitOf((await w.state()).params.datum.pools[pool]!.lpAsset);
const held = async (w: World, unit: string) => (await w.state()).vault.value[unit] ?? 0n;
const walletHas = async (wallet: World["user"], unit: string) =>
  (await wallet.getWalletUtxos()).reduce((s, u) => s + Assets.getByUnit(u.assets, unit), 0n);

/** Send, have Minswap fill, and collect. */
async function roundTrip(w: World, actions: Parameters<World["rebalance"]>[0]) {
  const sent = await w.rebalance(actions);
  await w.batch(w.batcher);
  return { sent, collected: await w.rebalance([]) };
}

/** Why a build failed: the SDK wraps the emulator's error. */
async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    const all: string[] = [];
    for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) all.push(x.message ?? "");
    return all.join("\n");
  }
  throw new Error("it should have been refused");
}

describe.skipIf(!parts)("the vault on Minswap", () => {
  it("adds liquidity, and turns it back into Ada with each kind of order", async () => {
    const w = await makeWorld(parts!);
    const lp = await lpUnit(w, 0);

    const zapIn = await roundTrip(w, [{ type: "zap-in", pool: 0, amount: 300n * ADA }]);
    const got = await held(w, lp);
    expect(got).toBe(zapIn.sent.plan.orders[0]!.expected[lp]);
    // 300 Ada, and Minswap's fee of 2: the other 2 came back with the LP tokens.
    expect(zapIn.collected.plan.datum).toMatchObject({ invested: 302n * ADA, cost: 302n * ADA, pending: [] });
    expect(lovelace((await w.state()).vault.value)).toBe(698n * ADA);

    const zapOut = await roundTrip(w, [{ type: "zap-out", pool: 0, amount: got / 3n }]);
    expect(zapOut.collected.plan.fee).toBe(0n); // sold below its cost
    expect(await held(w, lp)).toBe(got - got / 3n);

    const remove = await roundTrip(w, [{ type: "remove", pool: 0, amount: got / 3n }]);
    const token = await held(w, unitOf(TOKEN_A));
    expect(token).toBe(remove.sent.plan.orders[0]!.expected[unitOf(TOKEN_A)]);

    const before = lovelace((await w.state()).vault.value);
    const swap = await roundTrip(w, [{ type: "swap", pool: 0, amount: token }]);
    expect(await held(w, unitOf(TOKEN_A))).toBe(0n);
    expect(lovelace((await w.state()).vault.value)).toBe(before + lovelace(swap.sent.plan.orders[0]!.expected) - 2n * ADA);
  }, TIMEOUT);

  it("sends to several pools at once, and collects and sends in one transaction", async () => {
    const w = await makeWorld(parts!);
    // Given in the wrong order: the script wants that of the params.
    const first = await w.rebalance([
      { type: "zap-in", pool: 1, amount: 50n * ADA },
      { type: "zap-in", pool: 0, amount: 200n * ADA },
    ]);
    expect(first.plan.orders.map((o) => o.pool.index)).toEqual([0, 1]);
    expect(first.plan.datum.pending).toHaveLength(2);

    expect(await refusal(w.rebalance([]))).toMatch(/not all of them are back/);
    await w.batch(w.batcher);

    const second = await w.rebalance([{ type: "zap-out", pool: 0, amount: 1_000_000n }]);
    expect(second.collected).toBe(2);
    expect(second.plan.datum.pending).toHaveLength(1);
    await w.batch(w.batcher);
    await w.rebalance([]);
    expect((await w.state()).returns).toHaveLength(0);

    for (const t of w.receipts) expect(t.size).toBeLessThan(16_384);
  }, TIMEOUT);

  describe("performance fee", () => {
    /** A vault with liquidity, of which the token then gets 20% more expensive. */
    const withProfit = async () => {
      const w = await makeWorld(parts!, { params: { maxOracleDev: { num: 1n, den: 1n } } });
      await roundTrip(w, [{ type: "zap-in", pool: 0, amount: 300n * ADA }]);
      const before = (await w.state()).vault;
      await w.movePrice(0, 5_000n * ADA);
      await w.publishPrices();
      return { w, lp: await lpUnit(w, 0), before };
    };
    it("is 10% of what was really earned, once everything is sold", async () => {
      const { w, lp, before } = await withProfit();
      const { collected } = await roundTrip(w, [{ type: "zap-out", pool: 0, amount: await held(w, lp) }]);
      // 1,000 Ada at first, and nothing but Ada now
      const earned = lovelace(collected.plan.value) + collected.plan.fee - 1_000n * ADA;
      expect(earned).toBeGreaterThan(0n);
      expect(collected.plan.fee).toBe(earned / 10n);
      expect(collected.plan.datum).toMatchObject({ invested: 0n, cost: 0n });
      expect(before.datum.cost).toBe(302n * ADA);
      expect((await w.settle()).nav).toBe(1_000n * ADA + earned - earned / 10n);
    }, TIMEOUT);

    it("is the same in two sales, also if the first one couldn't pay it", async () => {
      const fees: bigint[] = [];
      for (const late of [false, true]) {
        const { w, lp } = await withProfit();
        const half = (await held(w, lp)) / 2n;
        await w.rebalance([{ type: "zap-out", pool: 0, amount: half }]);
        await w.batch(w.batcher);
        if (late) w.chain.advance(3_700_000n); // the prices are too old by now
        const first = await w.rebalance([]);
        if (late) {
          expect(first.feeLeft).toMatch(/Publish it again/);
          expect(first.plan.fee).toBe(0n);
          await w.publishPrices();
        } else {
          expect(first.plan.fee).toBeGreaterThan(0n);
        }
        const { collected } = await roundTrip(w, [{ type: "zap-out", pool: 0, amount: await held(w, lp) }]);
        fees.push(first.plan.fee + collected.plan.fee);
      }
      expect(Number(fees[0]! - fees[1]!)).toBeLessThanOrEqual(1);
      expect(Number(fees[0]! - fees[1]!)).toBeGreaterThanOrEqual(-1);
    }, TIMEOUT);

    it("isn't paid on a gain that is gone", async () => {
      const w = await makeWorld(parts!, { params: { maxOracleDev: { num: 1n, den: 1n } } });
      const lp = await lpUnit(w, 0);
      await roundTrip(w, [{ type: "zap-in", pool: 0, amount: 300n * ADA }]);
      // The oracle says that the token is worth 20% more, when the vault is settled...
      await w.publishPrices({ num: 6n, den: 5n });
      const marked = await w.settle();
      expect(marked.datum.invested).toBeGreaterThan(marked.datum.cost);
      // ... but no longer when it sells.
      await w.publishPrices();
      const { collected } = await roundTrip(w, [{ type: "zap-out", pool: 0, amount: (await held(w, lp)) / 2n }]);
      expect(collected.plan.fee).toBe(0n);
      expect(collected.feeLeft).toBeUndefined();
    }, TIMEOUT);

    it("never keeps anyone from recovering the orders", async () => {
      const { w, lp } = await withProfit();
      await w.rebalance([{ type: "zap-out", pool: 0, amount: await held(w, lp) }]);
      await w.batch(w.batcher);
      w.chain.advance(8_000_000n); // neither the manager nor the oracle are there
      const { plan } = await w.rebalance([], { as: w.other });
      expect(plan.fee).toBe(0n);
      // All of the earnings are still due a fee
      expect(plan.datum.cost).toBeLessThan(0n);
    }, TIMEOUT);
  });

  it("cancels orders on Minswap, and collects the refund", async () => {
    const w = await makeWorld(parts!);
    const before = (await w.state()).vault.value;
    await w.rebalance([
      { type: "zap-in", pool: 0, amount: 100n * ADA },
      { type: "zap-in", pool: 1, amount: 100n * ADA },
    ]);
    await w.cancelDex();
    expect(await w.dexOrders()).toHaveLength(0);
    const { plan } = await w.rebalance([]);
    // Nothing was lost: the manager paid the fees of the transactions.
    expect(plan.value).toEqual(before);
    expect(plan.datum).toMatchObject({ invested: 0n, cost: 0n, pending: [] });
  }, TIMEOUT);

  it("collects an order that the batcher killed", async () => {
    const w = await makeWorld(parts!);
    await w.rebalance([{ type: "zap-in", pool: 0, amount: 100n * ADA }], { options: { killable: true, slippageBps: 0n } });
    // Someone buys the token first, so the same Ada is worth fewer LP tokens.
    await w.movePrice(0, 5_000n * ADA);
    await w.batch(w.batcher);
    const { plan } = await w.rebalance([]);
    // Everything came back but the batcher's fee, which counts as a loss.
    expect(lovelace(plan.value)).toBe(998n * ADA);
    expect(plan.datum).toMatchObject({ invested: 2n * ADA, cost: 2n * ADA, pending: [] });
  }, TIMEOUT);

  it("lets anyone recover the orders once the manager is gone, and not before", async () => {
    const w = await makeWorld(parts!);
    await w.rebalance([{ type: "zap-in", pool: 0, amount: 100n * ADA }]);
    expect(await refusal(w.cancelDex(w.other))).toMatch(/active too recently/);
    w.chain.advance(8_000_000n);
    await w.cancelDex(w.other);
    const { plan } = await w.rebalance([], { as: w.other });
    expect(plan.datum.pending).toEqual([]);
    expect(lovelace(plan.value)).toBe(1_000n * ADA);
    expect(await refusal(w.rebalance([{ type: "zap-in", pool: 0, amount: ADA }], { as: w.other }))).toMatch(/only the manager/);
  }, TIMEOUT);

  it("takes in donations only when asked to", async () => {
    const w = await makeWorld(parts!);
    w.chain.seed({ address: w.scripts.addresses.vault, assets: Assets.fromLovelace(7n * ADA) });
    expect(await refusal(w.rebalance([]))).toMatch(/nothing to do/);
    const { plan } = await w.rebalance([], { donations: true });
    // Nothing was paid for it, so all of it counts as earnings
    expect(plan.fee).toBe((7n * ADA) / 10n);
    expect(lovelace(plan.value)).toBe(1_007n * ADA - plan.fee);
  }, TIMEOUT);

  it("fills deposits and withdrawals at the value of its liquidity", async () => {
    const w = await makeWorld(parts!);
    const shareUnit = unitOf(w.scripts.shares);
    await roundTrip(w, [{ type: "zap-in", pool: 0, amount: 300n * ADA }]);

    await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 500n * ADA }, fee: ADA, minOut: 1n });
    await w.placeOrder(w.other, { action: { type: "Deposit", lovelace: 100n * ADA }, fee: ADA, minOut: 200n * ADA });
    const first = await w.settle();
    expect(first.fills).toHaveLength(1);
    expect(first.skipped).toMatchObject([{ why: expect.stringMatching(/less than its minimum/) }]);
    // The vault lost fees and price impact on its liquidity, so a share costs less than 1.
    const shares = await walletHas(w.user, shareUnit);
    expect(shares).toBeGreaterThan(500n * ADA);
    expect(first.datum.totalShares).toBe(1_000n * ADA + shares);

    // The other user takes their order back.
    await w.cancelOrders(w.other);
    expect(await w.userOrders()).toHaveLength(0);

    // Deposits and withdrawals in the same transaction.
    await w.placeOrder(w.user, { action: { type: "Withdraw", shares: shares / 2n }, fee: ADA, minOut: 1n });
    await w.placeOrder(w.other, { action: { type: "Deposit", lovelace: 50n * ADA }, fee: ADA, minOut: 1n });
    const second = await w.settle();
    expect(second.fills).toHaveLength(2);
    expect(await walletHas(w.user, shareUnit)).toBe(shares - shares / 2n);
    expect(await walletHas(w.other, shareUnit)).toBeGreaterThan(0n);
  }, TIMEOUT);

  // The scripts find everything by its position, which depends on transaction ids.
  it("works wherever the params, the vault and the manager's token are sorted", async () => {
    const w = await makeWorld(parts!);
    type Place = [params: "first" | "last", vault: "first" | "last", manager: "first" | "last"];
    const place = async (...[params, vault, manager]: Place) => {
      const s = await w.state();
      w.chain.relocate(s.params.utxo, params);
      w.chain.relocate(s.vault.utxo, vault);
      w.chain.relocate(await w.managerToken(), manager);
    };
    const places: Place[] = [["first", "last", "first"], ["last", "first", "last"], ["first", "first", "last"]];
    for (const at of places) {
      await place(...at);
      await w.rebalance([{ type: "zap-in", pool: 0, amount: 20n * ADA }]);
      await w.batch(w.batcher);
      await place(...at);
      await w.rebalance([]);
      await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 50n * ADA }, fee: ADA, minOut: 1n });
      await place(...at);
      expect((await w.settle()).fills).toHaveLength(1);
    }
    w.chain.advance(8_000_000n);
    await place("first", "last", "first");
    await w.exit(w.user, 10n * ADA);
  }, TIMEOUT);

  it("settles only with nothing in flight", async () => {
    const w = await makeWorld(parts!);
    await w.rebalance([{ type: "zap-in", pool: 0, amount: 100n * ADA }]);
    expect(await refusal(w.settle())).toMatch(/in flight/);
  }, TIMEOUT);

  it("gives users their part of everything once the manager is gone", async () => {
    const w = await makeWorld(parts!);
    const shareUnit = unitOf(w.scripts.shares);
    await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 1_000n * ADA }, fee: ADA, minOut: 1n });
    await w.settle();
    const shares = await walletHas(w.user, shareUnit);
    expect(shares).toBe(1_000n * ADA);
    await roundTrip(w, [{ type: "zap-in", pool: 0, amount: 300n * ADA }]);
    await roundTrip(w, [{ type: "remove", pool: 0, amount: (await held(w, await lpUnit(w, 0))) / 2n }]);

    expect(await refusal(w.exit(w.user, shares))).toMatch(/the manager is active/);
    w.chain.advance(8_000_000n);
    const before = (await w.state()).vault.value;
    await w.exit(w.user, shares / 2n);
    const { taken } = await w.exit(w.user, shares - shares / 2n); // now in one UTxO with the rest
    expect(await walletHas(w.user, shareUnit)).toBe(0n);
    const after = (await w.state()).vault.value;
    // Half of the shares, so half of each of Ada, LP tokens and the other asset.
    for (const unit of ["lovelace", await lpUnit(w, 0), unitOf(TOKEN_A)]) {
      expect(taken[unit]).toBeGreaterThan(0n);
      expect(Number(after[unit]) / Number(before[unit])).toBeCloseTo(0.5, 6);
    }
  }, TIMEOUT);

  it("lets only the admin change the params", async () => {
    const w = await makeWorld(parts!);
    const ctx = await w.ctx(w.manager);
    const next = { ...ctx.state.params.datum, paused: true };
    expect(await refusal(buildUpdateParamsTx(ctx, await w.managerToken(), next))).toMatch(/a script failed/);
    await w.updateParams({ paused: true });
    expect((await w.state()).params.datum.paused).toBe(true);
  }, TIMEOUT);

  it("lists more pools, and trades on them next to the ones it had", async () => {
    const w = await makeWorld(parts!, { listed: 1 });
    // One has funds and an order in flight meanwhile
    await w.rebalance([{ type: "zap-in", pool: 0, amount: 200n * ADA }]);
    const [old] = (await w.state()).params.datum.pools;
    const vault = (await w.state()).vault;

    const receipt = await w.addPools([TOKEN_B]);
    expect(receipt.size).toBeLessThan(16_384);
    const { params, vault: after } = await w.state();
    expect(after).toEqual(vault);
    expect(params.datum.pools).toHaveLength(2);
    expect(params.datum.pools[0]).toEqual(old);
    expect(params.datum.pools[1]).toMatchObject({ assetB: TOKEN_B, maxWeight: old!.maxWeight, active: true });
    // Another policy than the setup's, whose tokens are unique as well
    expect(params.datum.pools[1]!.oracleFeed.policyId).not.toBe(old!.oracleFeed.policyId);
    const live = (await w.pools()).get(1)!;
    expect(live.price).toEqual({ num: live.view.datum.reserveA, den: live.view.datum.reserveB });

    await w.batch(w.batcher);
    await w.rebalance([{ type: "zap-in", pool: 1, amount: 100n * ADA }]);
    await w.batch(w.batcher);
    await w.rebalance([]);
    for (const pool of [0, 1]) expect(await held(w, await lpUnit(w, pool))).toBeGreaterThan(0n);

    // Its price gets old, and is published with the others; then `settle` values both
    w.chain.advance(70n * 60_000n);
    expect(await refusal(w.settle())).toMatch(/price is/);
    await w.publishPrices();
    await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 100n * ADA }, fee: ADA, minOut: 1n });
    const { nav } = await w.settle();
    expect(nav).toBeGreaterThan(985n * ADA);
    expect(nav).toBeLessThan(1_000n * ADA);
    await w.rebalance([{ type: "zap-out", pool: 1, amount: await held(w, await lpUnit(w, 1)) }]);
    await w.batch(w.batcher);
    await w.rebalance([]);
    expect(await held(w, await lpUnit(w, 1))).toBe(0n);
  }, TIMEOUT);

  it("isn't stopped by a pool that trades the LP tokens of its own", async () => {
    const w = await makeWorld(parts!, { listed: 1 });
    // Anyone can make one, as someone did on preprod with those of ADA/MIN
    w.addPool({ token: (await w.state()).params.datum.pools[0]!.lpAsset, ada: 5n * ADA, amount: 15_000n, fee: 30n });
    expect((await w.pools()).get(0)!.view.datum.assetB).toEqual(TOKEN_A);
    const sent = await w.rebalance([{ type: "zap-in", pool: 0, amount: 100n * ADA }]);
    expect(sent.plan.orders).toHaveLength(1);
  }, TIMEOUT);

  it("refuses pools that it can't list, and anyone but the admin", async () => {
    const w = await makeWorld(parts!, { listed: 1 });
    expect(await refusal(w.addPools([TOKEN_A]))).toMatch(/already/);
    expect(await refusal(w.addPools([TOKEN_B, TOKEN_B]))).toMatch(/named twice/);
    expect(await refusal(w.addPools([{ policyId: "c3".repeat(28), tokenName: "" }]))).toMatch(/has no pool/);
    expect(await refusal(w.addPools(Array(10).fill(TOKEN_B)))).toMatch(/can't have more than 10/);
    expect(await refusal(w.addPools([]))).toMatch(/no pool to add/);
    // With a UTxO of their own in place of the admin's token
    const theirs = (await w.other.getWalletUtxos())[0]!;
    const config = (await w.state()).params.datum.pools[0]!;
    expect(
      await refusal(buildAddPoolsTx(await w.ctx(w.other), theirs, [{ price: { num: 1n, den: 1n }, listed: (oracleFeed) => ({ ...config, oracleFeed }) }])),
    ).toMatch(/script|evaluat/i);
    expect((await w.state()).params.datum.pools).toHaveLength(1);
  }, TIMEOUT);

  it("says why an order can't be sent, before a script does", async () => {
    const w = await makeWorld(parts!, { params: { minBuffer: { num: 3n, den: 5n } } });
    const zapIn = (amount: bigint, pool = 0) => refusal(w.rebalance([{ type: "zap-in", pool, amount }]));
    expect(await zapIn(501n * ADA)).toMatch(/over 50% of the NAV/);
    expect(await zapIn(450n * ADA)).toMatch(/must keep 60% of its NAV/);
    expect(await zapIn(450n * ADA, 1)).toMatch(/max_slippage 1%/);
    expect(await zapIn(ADA, 2)).toMatch(/no pool 2/);
    expect(await refusal(w.rebalance([{ type: "zap-out", pool: 0, amount: 1n }]))).toMatch(/the vault has 0 of it/);
    expect(await refusal(w.rebalance([{ type: "zap-in", pool: 0, amount: ADA }], { options: { maxBatcherFee: 3_000_000n } }))).toMatch(
      /over the vault's limit/,
    );

    await w.movePrice(0, 2_000n * ADA);
    expect(await zapIn(100n * ADA)).toMatch(/away from the oracle's/);
    await w.publishPrices();
    w.chain.advance(3_700_000n);
    expect(await zapIn(100n * ADA)).toMatch(/Publish it again/);
  }, TIMEOUT);

  it("runs the scripts: without the manager's token they refuse", async () => {
    const w = await makeWorld(parts!);
    const p = { actions: [{ type: "zap-in" as const, pool: 0, amount: 10n * ADA }], pools: await w.pools(), options: DEFAULT_ORDER_OPTIONS };
    expect(await refusal(buildRebalanceTx(await w.ctx(w.manager), { ...p, manager: await w.adminToken() }))).toMatch(/a script failed/);
  }, TIMEOUT);

  it("goes through the whole flow of the devnet", async () => {
    const w = await makeWorld(parts!);
    const lines: string[] = [];
    await runFlow(w, { user: w.user, batcher: w.batcher, pool: 0, deposit: 500n * ADA, amount: 300n * ADA, log: (l) => lines.push(l) });
    expect(lines.filter((l) => l.startsWith("  ok"))).not.toHaveLength(0);
  }, TIMEOUT);
});
