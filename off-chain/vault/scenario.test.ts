// The scenes on the emulator, with the compiled scripts of both protocols. Here the test
// plays Porcini, the keeper and the traders: what is tested is that each scene asks for the
// right thing, and knows when it happened.
import { describe, expect, it } from "vitest";

import { unitOf } from "../minswap/pool.js";
import { Assets } from "@evolution-sdk/evolution";
import { makeWorld, worldParts, type World } from "./fixture.js";
import { depositFor, printResults, runScenario, SCENES, type Market, type Scene } from "./scenario.js";

const ADA = 1_000_000n;
const parts = worldParts();

describe("depositFor", () => {
  it("makes a small vault worth trading with, and adds a little to any other", () => {
    expect(depositFor(1_000n * ADA)).toBe(9_000n * ADA);
    expect(depositFor(9_800n * ADA)).toBe(500n * ADA);
    expect(depositFor(50_000n * ADA)).toBe(500n * ADA);
  });
});

describe.skipIf(!parts)("the scenes", () => {
  /** Plays them. `react` is the vault's side, called each time that the scenario waits. */
  async function play(w: World, scenes: readonly Scene[], react: (w: World, market: Market | undefined) => Promise<string>, over: object = {}) {
    const lines: string[] = [];
    const markets: (Market | undefined)[] = [];
    let market: Market | undefined;
    let action = "hold";
    const results = await runScenario(
      {
        session: w,
        user: w.user,
        fee: ADA,
        pool: 0,
        trend: "down",
        shares: async () => (await w.user.getWalletUtxos()).reduce((t, u) => t + Assets.getByUnit(u.assets, unitOf(w.scripts.shares)), 0n),
        trade: async (m) => {
          market = m;
          markets.push(m);
          return { stop: async () => void (market = undefined), problem: () => undefined };
        },
        decision: async () => ({
          vault: "x#0", action, reason: "because", stalePrices: [], notes: ["pool 0: not for new ADA, too quiet", "pool 1: whatever"],
          trades: action === "raise-cash" ? [{ type: "zap-out", pool: 0, poolId: "ee", amount: "5", reason: "x" }] : [],
        }),
        log: (l) => lines.push(l),
        sleep: async (ms) => {
          w.chain.advance(BigInt(ms));
          action = await react(w, market);
        },
        now: () => Number(w.chain.now),
        stopped: () => false,
        everyMs: 5_000,
        timeoutMs: 60_000,
        ...over,
      },
      scenes,
    );
    expect(market).toBeUndefined(); // the traders are always stopped
    return { results, markets, log: lines.join("\n") };
  }
  const lpOf = async (w: World) => {
    const { params, vault } = await w.state();
    return vault.value[unitOf(params.datum.pools[0]!.lpAsset)] ?? 0n;
  };
  const trade = async (w: World, type: "zap-in" | "zap-out", amount: bigint) => {
    await w.rebalance([{ type, pool: 0, amount }]);
    await w.batch(w.batcher);
    await w.rebalance([]);
  };

  it("pass one after the other when the vault reacts", async () => {
    const w = await makeWorld(parts!, { pools: [{ token: { policyId: "a1".repeat(28), tokenName: "" }, ada: 5_000_000n * ADA, amount: 15_000_000n * ADA, fee: 30n, feeSharing: 1666n }] });
    let sold = false;
    const { results, markets, log } = await play(w, SCENES, async (_, market) => {
      const orders = await w.userOrders();
      if (orders[0]?.order.action.type === "Withdraw" && !sold) {
        sold = true;
        await trade(w, "zap-out", (await lpOf(w)) / 2n);
        return "raise-cash";
      }
      if (orders.length > 0) return (await w.settle(), "settle");
      if (market?.trend) await trade(w, "zap-out", await lpOf(w));
      else if (market) await trade(w, "zap-in", ((await w.state()).vault.datum.nav * 3n) / 10n);
      return "hold";
    });
    expect(results.map((r) => [r.scene, r.ok])).toEqual(SCENES.map((s) => [s, true]));
    expect(markets).toMatchObject([{ ordersPerMinute: 20 }, { ordersPerMinute: 20 }, { trend: "down" }, { ordersPerMinute: 20 }]);
    expect(log).toMatch(/it should sell liquidity, and then pay/);
    expect(results[2]!.what).toMatch(/paid, after selling/);
    expect(printResults(results, SCENES).join("\n")).toMatch(/PASS +return/);
  }, 120_000);

  it("say what is missing, and stop there", async () => {
    const w = await makeWorld(parts!);
    const { results } = await play(w, ["invest", "runaway"], async () => "hold");
    expect(results).toMatchObject([{ scene: "invest", ok: false, what: expect.stringMatching(/nothing after 1 min\. .*hold, because; pool 0: not for new ADA, too quiet$/) }]);
    expect(printResults(results, ["invest", "runaway"]).at(-1)).toMatch(/runaway .*not played/);
    expect((await play(w, ["runaway"], async () => "hold")).results[0]!.what).toMatch(/run the invest scene first/);
    expect((await play(w, ["withdraw"], async () => "hold")).results[0]!.what).toMatch(/no shares/);
    await trade(w, "zap-in", 100n * ADA);
    expect(await play(w, ["invest"], async () => "hold")).toMatchObject({ markets: [], results: [{ ok: true, what: expect.stringMatching(/already/) }] });
    expect((await play(w, ["return"], async () => "hold", { timeoutMs: 130_000 })).log).toMatch(/2 min: the price moved \+0\.00%, Porcini says hold/);
    const broken = { trade: async () => ({ stop: async () => {}, problem: () => "out of ADA" }) };
    expect((await play(w, ["return"], async () => "hold", broken)).results[0]!.what).toMatch(/the traders stopped: out of ADA/);
  }, 60_000);
});
