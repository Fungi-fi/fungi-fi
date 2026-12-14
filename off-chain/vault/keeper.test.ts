// The keeper on the emulator, with the compiled scripts of both protocols. Porcini is
// played by a function that says what the test wants.
import { describe, expect, it } from "vitest";

import { unitOf } from "../minswap/pool.js";
import { makeWorld, worldParts, type World } from "./fixture.js";
import { parseDecision, reasonsOf, runKeeper, type Answer } from "./keeper.js";
import type { Step } from "./session.js";
import { refOf } from "./txs.js";

const ADA = 1_000_000n;
const parts = worldParts();

const valid = {
  at: "now", vault: "ab#0", action: "send", reason: "r", notes: [], stalePrices: [{ pool: 0, why: "old" }],
  trades: [{ type: "zap-in", pool: 1, poolId: "ee", amount: "300", expected: "5", reason: "x" }],
};

describe("parseDecision", () => {
  it("reads what Porcini serves", () => {
    expect(parseDecision(JSON.parse(JSON.stringify(valid)))).toEqual({
      vault: "ab#0", action: "send", reason: "r", stalePrices: [{ pool: 0, why: "old" }],
      trades: [{ type: "zap-in", pool: 1, poolId: "ee", amount: 300n, reason: "x" }],
      notes: [],
    });
  });
  const trade = valid.trades[0]!;
  it.each([
    ["no object", null],
    ["an unknown action", { ...valid, action: "params" }],
    ["an unknown trade", { ...valid, trades: [{ ...trade, type: "swap" }] }],
    ["a negative amount", { ...valid, trades: [{ ...trade, amount: "-5" }] }],
    ["no amount", { ...valid, trades: [{ ...trade, amount: "0" }] }],
    ["a number that may have been rounded", { ...valid, trades: [{ ...trade, amount: 300 }] }],
    ["a fraction of a pool", { ...valid, trades: [{ ...trade, pool: 0.5 }] }],
    ["nothing to send", { ...valid, trades: [] }],
    ["trades without sending", { ...valid, action: "settle" }],
    ["raising cash by buying", { ...valid, action: "raise-cash" }],
    ["no reason", { ...valid, reason: undefined }],
  ])("refuses %s", (_, x) => {
    expect(() => parseDecision(x)).toThrow(/isn't a decision/);
  });
});

describe("reasonsOf", () => {
  it("says in a line that an input is gone, and leaves the rest as it is", () => {
    const ref = `${"0d".repeat(32)}#1`;
    const node = new Error(`non 2xx status code : {"message":"{\\"reason\\" : \\"Unknown transaction input (missing from UTxO set): ${ref}\\"}"}`);
    expect(reasonsOf(new Error("Script evaluation failed", { cause: node }))).toEqual([`${ref} was spent by someone else just before`]);
    expect(reasonsOf(new Error("a", { cause: new Error("b", { cause: new Error("a") }) }))).toEqual(["a", "b"]);
  });
});

describe.skipIf(!parts)("the keeper", () => {
  type Say = { action: string; reason?: string; trades?: { type: string; pool: number; amount: bigint; poolId?: string }[]; stalePrices?: number[]; vault?: string };

  /**
   * Runs it until Porcini has no more to say, or the keeper stops by itself. Each entry of
   * `script` is one answer; `answers` are the user's, one for each time that they're asked.
   */
  async function play(w: World, script: (Say | (() => Say))[], answers: (Answer | (() => Promise<Answer>))[], failFirst = 0) {
    const asked: Step[] = [];
    const lines: string[] = [];
    const before = w.receipts.length;
    let [said, clock, failures] = [0, 0, failFirst];
    const loop = { sleep: async (ms: number) => void (clock += ms), stopped: () => said >= script.length };
    await runKeeper([{
      ...loop,
      open: (review) =>
        w.open({
          review,
          submit: async (...a) => {
            if (failures-- > 0) throw new Error("the node refused it", { cause: new Error("an input is gone") });
            return w.submit(...a);
          },
        }),
      decision: async () => {
        const next = script[said++]!;
        const d = typeof next === "function" ? next() : next;
        const { params, vault } = await w.state();
        return {
          vault: d.vault ?? refOf(vault.utxo),
          action: d.action,
          reason: d.reason ?? "because",
          stalePrices: (d.stalePrices ?? []).map((pool) => ({ pool, why: "it's old" })),
          trades: (d.trades ?? []).map((t) => ({ poolId: params.datum.pools[t.pool]!.lpAsset.tokenName, reason: "x", ...t, amount: String(t.amount) })),
        };
      },
      ask: async (step) => {
        const a = answers[asked.length];
        asked.push(step);
        if (a === undefined) throw new Error(`asked too often: ${step.type}`);
        return typeof a === "function" ? a() : a;
      },
      log: (l) => lines.push(l),
      now: () => clock,
    }], { ...loop, everyMs: 15_000 });
    return { asked, log: lines.join("\n"), sent: w.receipts.slice(before).map((r) => r.label), said };
  }
  const zapIn = (amount = 200n * ADA) => ({ action: "send", trades: [{ type: "zap-in", pool: 0, amount }] });
  const end: Say = { action: "hold" };

  it("sends what was agreed to, and goes on to the next step", async () => {
    const w = await makeWorld(parts!);
    await w.placeOrder(w.user, { action: { type: "Deposit", lovelace: 500n * ADA }, fee: ADA, minOut: 1n });
    const a = await play(w, [{ action: "settle", reason: "1 user order(s) to fill" }, zapIn(), end], ["yes", "yes"]);
    expect(a.sent).toEqual(["settle: 1 order(s)", "rebalance: zap-in"]);
    expect(a.asked).toMatchObject([
      { type: "settle", nav: 1_000n * ADA, fills: [{ lovelace: 500n * ADA }] },
      { type: "rebalance", collected: 0, fee: 0n, orders: [{ action: { type: "zap-in", pool: 0, amount: 200n * ADA } }] },
    ]);

    await w.batch(w.batcher);
    const b = await play(w, [{ action: "collect" }, end], ["yes"]);
    expect(b.sent).toEqual(["rebalance: collect"]);
    const lp = (await w.state()).vault.value[unitOf((await w.state()).params.datum.pools[0]!.lpAsset)]!;
    const c = await play(w, [{ action: "raise-cash", trades: [{ type: "zap-out", pool: 0, amount: lp / 2n }] }, { action: "cancel" }, end], ["yes", "yes"]);
    expect(c.sent).toEqual(["rebalance: zap-out", "cancel Minswap orders"]);
  }, 60_000);

  it("sends nothing without a yes, and doesn't ask again right away", async () => {
    const w = await makeWorld(parts!);
    const no = await play(w, [zapIn(), zapIn(), zapIn(100n * ADA), end], ["no"]);
    expect(no.sent).toEqual([]);
    expect(no.asked).toHaveLength(1);
    // After 5 minutes, at 15 s each
    expect((await play(w, [...Array<Say>(22).fill(zapIn()), end], ["no", "no"])).asked).toHaveLength(2);
    // Or for something else
    expect((await play(w, [zapIn(), { action: "settle", reason: "x; the manager was last active 8 min ago" }, end], ["no", "no"])).asked).toHaveLength(2);

    const quit = await play(w, [zapIn(), zapIn(), end], ["quit"]);
    expect(quit).toMatchObject({ sent: [], said: 1 });
    expect((await w.state()).vault.datum.pending).toEqual([]);
  }, 60_000);

  it("doesn't pay for a settle that fills nothing, unless it's to show that the manager is there", async () => {
    const w = await makeWorld(parts!);
    const gone: Say = { action: "settle", reason: "1 user order(s) to fill" };
    const a = await play(w, [gone, gone, end], []);
    expect(a).toMatchObject({ asked: [], sent: [] });
    expect(a.log).toMatch(/no user order that can be filled/);
    const b = await play(w, [{ action: "settle", reason: "x; the manager was last active 8 min ago" }, end], ["yes"]);
    expect(b.sent).toEqual(["settle: 0 order(s)"]);
  }, 60_000);

  it("publishes the prices first, once", async () => {
    const w = await makeWorld(parts!);
    w.chain.advance(70n * 60_000n); // too old for the vault
    const a = await play(w, [{ ...zapIn(), stalePrices: [0] }, zapIn(), end], ["yes", "yes"]);
    expect(a.sent).toEqual(["publish prices", "rebalance: zap-in"]);
    expect(a.asked[0]).toMatchObject({ type: "prices" });
    await w.batch(w.batcher);
    // Collecting does without, and leaves the fee for later
    const b = await play(w, [{ action: "collect", stalePrices: [0] }, { action: "collect", stalePrices: [0] }, end], ["no", "yes"]);
    expect(b.sent).toEqual(["rebalance: collect"]);
    const c = await play(w, [{ action: "settle", stalePrices: [0] }, { action: "settle", stalePrices: [0] }, { action: "settle", stalePrices: [0] }, end], ["yes"]);
    expect(c.sent).toEqual(["publish prices"]);
    expect(c.log).toMatch(/still can't use them/);
  }, 60_000);

  it("sends it if the pool moved a little meanwhile, and asks again if it moved a lot", async () => {
    const w = await makeWorld(parts!);
    const buy = (lovelace: bigint) => async (): Promise<Answer> => (await w.movePrice(0, lovelace), "yes");
    const little = await play(w, [zapIn(50n * ADA), end], [buy(50n * ADA)]);
    expect(little.sent).toEqual(["rebalance: zap-in"]);
    await w.batch(w.batcher);
    await w.rebalance([]);
    const lp = (await w.state()).vault.value[unitOf((await w.state()).params.datum.pools[0]!.lpAsset)]!;
    const out = { action: "send", trades: [{ type: "zap-out", pool: 0, amount: lp }] };
    // Someone sells: the same LP tokens are worth 0.8% less ADA
    const lot = await play(w, [out, end], [buy(-400n * ADA), "no"]);
    expect(lot.asked).toHaveLength(2);
    expect(lot.log).toMatch(/another transaction/);
    expect(lot.sent).toEqual([]);
  }, 60_000);

  it("looks again if the price left the oracle's meanwhile", async () => {
    const w = await makeWorld(parts!);
    const a = await play(w, [zapIn(), { ...zapIn(), stalePrices: [0] }, zapIn(), end], [async () => (await w.movePrice(0, 2_000n * ADA), "yes"), "yes", "yes"]);
    expect(a.asked.map((s) => s.type)).toEqual(["rebalance", "prices", "rebalance"]);
    expect(a.sent).toEqual(["publish prices", "rebalance: zap-in"]);
    expect(a.log).toMatch(/wasn't sent: .*more than 2% away/);
  }, 60_000);

  it("looks again if the vault changed meanwhile", async () => {
    const w = await makeWorld(parts!);
    const a = await play(w, [zapIn(), end], [async () => (await w.settle(), "yes")]);
    expect(a.sent).toEqual(["settle: 0 order(s)"]); // the other one, not the keeper's
    expect(a.log).toMatch(/looking again/);
  }, 60_000);

  it("tries an approved transaction again, without another question, but not forever", async () => {
    const w = await makeWorld(parts!);
    const a = await play(w, [zapIn(), end], ["yes"], 9);
    expect(a.sent).toEqual(["rebalance: zap-in"]);
    expect(a.log.match(/It failed/g)).toHaveLength(1); // said once
    expect(a.log).toMatch(/the node refused it\n {2}because: an input is gone/);
    const b = await play(w, [{ action: "cancel" }, { action: "cancel" }, end], ["yes"], 10);
    expect(b.sent).toEqual([]);
    expect(b.asked).toHaveLength(1);
  }, 60_000);

  it("looks at several vaults in turns, also when one of them can't be read or decided on", async () => {
    const worlds = [await makeWorld(parts!), await makeWorld(parts!), await makeWorld(parts!)];
    const turns: string[] = [];
    const lines: string[] = [];
    const loop = { sleep: async () => void turns.push("sleep"), stopped: () => turns.length >= 10 };
    await runKeeper(worlds.map((w, i) => ({
      ...loop,
      open: (review) => w.open({ review }),
      decision: async () => {
        turns.push(`vault ${i}`);
        if (i === 1) throw new Error("Porcini can't decide");
        // The first has something to do at once: the others still have their turn after it
        const action = i === 0 && turns.length === 1 ? "settle" : "hold";
        return { vault: refOf((await w.state()).vault.utxo), action, reason: "because", stalePrices: [], trades: [], notes: [] };
      },
      ask: async () => "yes" as const,
      log: (l) => lines.push(`${i}: ${l}`),
      now: () => 0,
    })), { ...loop, everyMs: 15_000 });
    expect(turns).toEqual(["vault 0", "vault 1", "sleep", "vault 2", "sleep", "vault 0", "sleep", "vault 1", "sleep", "vault 2"]);
    expect(worlds.map((w) => w.receipts.filter((r) => r.label.startsWith("settle")).length)).toEqual([1, 0, 0]);
    expect(lines.filter((l) => l.startsWith("1: "))).toEqual(["1: Porcini can't decide"]);
  }, 60_000);

  it("does nothing for another vault, or for what can't be built", async () => {
    const w = await makeWorld(parts!);
    expect(await play(w, [{ ...zapIn(), vault: `${"00".repeat(32)}#0` }, end], [])).toMatchObject({ asked: [], sent: [] });
    const other = { action: "send", trades: [{ type: "zap-in", pool: 0, amount: ADA, poolId: "ee".repeat(32) }] };
    expect((await play(w, [other, end], [])).log).toMatch(/isn't the vault's/);
    // Over max_weight: the planner says so, and nobody is asked
    const much = await play(w, [zapIn(900n * ADA), zapIn(900n * ADA), end], []);
    expect(much.log.match(/Trying again/g)).toHaveLength(1);
    expect(much.log).toMatch(/over 50% of the NAV/);
    expect((await play(w, [{ action: "nonsense" }, end], [])).log).toMatch(/isn't a decision/);
  }, 60_000);
});
