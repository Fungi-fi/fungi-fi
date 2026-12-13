// Small tests of the whole system on the devnet (spec/vault.md, "Scenarios"): users and
// traders do something that the vault should react to, and this waits until it has.
//
// It only plays the others: the user, and through the simulator the traders and the
// batcher. The vault itself is moved by whoever runs the keeper, on Porcini's decisions.
import { unitOf } from "../minswap/pool.js";
import type { UserOrder } from "./data.js";
import { parseDecision, reasonsOf, type Decision } from "./keeper.js";
import type { VaultSession, Wallet } from "./session.js";
import { refOf } from "./txs.js";

export const SCENES = ["deposit", "invest", "withdraw", "runaway", "return"] as const;
export type Scene = (typeof SCENES)[number];

/** What the traders do on one of the vault's pools, until it's stopped. */
export type Market = { pool: number; ordersPerMinute: number; trend?: "up" | "down" };

export type ScenarioConfig = {
  session: VaultSession;
  user: Wallet;
  /** The user order's fee for the manager. */
  fee: bigint;
  /** The vault's pool where it happens. */
  pool: number;
  /** Which way the price runs away. */
  trend: "up" | "down";
  /** How many shares the user has. */
  shares: () => Promise<bigint>;
  /** Start trading. `stop` waits until the traders' orders are done; `problem` says if it ended by itself. */
  trade: (m: Market) => Promise<{ stop: () => Promise<void>; problem: () => string | undefined }>;
  /** Porcini's answer, as it came. */
  decision: () => Promise<unknown>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  stopped: () => boolean;
  everyMs: number;
  /** For each scene. */
  timeoutMs: number;
};

export type SceneResult = {
  scene: Scene;
  ok: boolean;
  /** What happened, or why it didn't. */
  what: string;
  /** Until Porcini first asked for it, and until it was done. */
  decidedMs?: number;
  doneMs: number;
};

const ADA = 1_000_000n;
/** With less, the trades don't pay for their orders. */
const ENOUGH = 10_000n * ADA;
const LEAST_DEPOSIT = 500n * ADA;
/** What the deposit scene puts into a vault of this NAV. */
export const depositFor = (nav: bigint) => (nav + LEAST_DEPOSIT < ENOUGH ? ENOUGH - nav : LEAST_DEPOSIT);

const ada = (x: bigint) => `${(Number(x) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} ADA`;

/** One sign of life for each of these. */
const PROGRESS_MS = 60_000;

type Seen = { price: number; cash: bigint; lp: bigint; totalShares: bigint; nav: bigint; flying: boolean; orders: string[] };
type Play = {
  say: string;
  /** What to expect while nothing seems to happen. */
  patience?: string;
  /** Placed before the traders start: they may share the user's wallet. */
  order?: Pick<UserOrder, "action">;
  market?: Market;
  /** Whether a decision is the reaction that this is about. */
  reacts: (d: Decision) => boolean;
  /** What happened, once it has. */
  done: (now: Seen, order: string | undefined) => string | undefined;
};

export async function runScenario(c: ScenarioConfig, scenes: readonly Scene[]): Promise<SceneResult[]> {
  const { session: s, pool } = c;

  const look = async (): Promise<Seen> => {
    const [{ vault, params }, orders, pools] = await Promise.all([s.state(), s.userOrders(), s.pools([pool])]);
    const { reserveA, reserveB } = pools.get(pool)!.view.datum;
    const config = params.datum.pools[pool];
    if (!config) throw new Error(`the vault has no pool ${pool}`);
    return {
      price: Number(reserveA) / Number(reserveB),
      cash: vault.value.lovelace ?? 0n,
      lp: vault.value[unitOf(config.lpAsset)] ?? 0n,
      totalShares: vault.datum.totalShares,
      nav: vault.datum.nav,
      flying: vault.datum.pending.length > 0,
      orders: orders.map((o) => refOf(o.utxo)),
    };
  };

  const calm: Market = { pool, ordersPerMinute: 20 };
  const trades = (type: "zap-in" | "zap-out") => (d: Decision) => d.trades.some((t) => t.type === type && t.pool === pool);
  const comesIn = (was: Seen, say: string): Play => ({
    say,
    market: calm,
    reacts: trades("zap-in"),
    done: (now) => (now.lp > was.lp && !now.flying ? `${now.lp - was.lp} LP tokens more` : undefined),
  });
  /** What to play, why it can't be, or that it has happened already. */
  const plan: Record<Scene, (was: Seen) => Promise<Play | string | { already: string }>> = {
    async deposit(was) {
      const lovelace = depositFor(was.nav);
      return {
        say: `a user deposits ${ada(lovelace)}: the vault should give them shares`,
        order: { action: { type: "Deposit", lovelace } },
        reacts: (d) => d.action === "settle",
        done: (now, order) => (now.orders.includes(order!) ? undefined : `${now.totalShares - was.totalShares} new shares`),
      };
    },
    async invest(was) {
      // It may be at its cap, and then rightly buys no more
      if (was.lp > 0n) return { already: `the vault was in the pool already, with ${was.lp} LP tokens` };
      return comesIn(was, `traders get busy on pool ${pool}, both ways: the vault should put ADA in`);
    },
    async withdraw(was) {
      const has = await c.shares();
      if (has === 0n) return "the user has no shares: run the deposit scene first";
      // A tenth more than the vault has in ADA, if the user has that much
      const wanted = (((was.cash * 11n) / 10n) * was.totalShares) / was.nav;
      const shares = wanted < has ? wanted : has;
      const worth = (shares * was.nav) / was.totalShares;
      const sells = worth > was.cash;
      return {
        say: `a user withdraws ${ada(worth)} of the vault's ${ada(was.nav)}, and it has ${ada(was.cash)}: it should ${sells ? "sell liquidity, and then pay" : "pay"}`,
        order: { action: { type: "Withdraw", shares } },
        market: calm,
        reacts: (d) => d.action === (sells ? "raise-cash" : "settle"),
        done: (now, order) => (now.orders.includes(order!) ? undefined : `paid${now.lp < was.lp ? `, after selling ${was.lp - now.lp} LP tokens` : ""}`),
      };
    },
    async runaway(was) {
      if (was.lp === 0n) return `the vault has nothing in pool ${pool}: run the invest scene first`;
      return {
        say: `the price of pool ${pool} runs away (${c.trend}): the vault should get out`,
        patience: "this takes 5 to 10 minutes: the price has to move by 1 or 2% before LPs lose more than the fees that they earn",
        market: { pool, ordersPerMinute: 40, trend: c.trend },
        reacts: trades("zap-out"),
        done: (now) => (now.lp * 2n <= was.lp && !now.flying ? `${was.lp - now.lp} of ${was.lp} LP tokens sold` : undefined),
      };
    },
    async return(was) {
      return {
        ...comesIn(was, `the price of pool ${pool} calms down: the vault should come back`),
        patience: "this takes 5 to 12 minutes: what the price did before has to leave Porcini's window first",
      };
    },
  };

  const play = async (scene: Scene): Promise<SceneResult> => {
    const was = await look();
    const start = c.now();
    const failed = (what: string): SceneResult => ({ scene, ok: false, what, decidedMs, doneMs: c.now() - start });
    let decidedMs: number | undefined;
    if (was.flying) return failed("the vault still has orders in flight: let the keeper collect them first");
    const p = await plan[scene](was);
    if (typeof p === "string") return failed(p);
    if ("already" in p) return { scene, ok: true, what: p.already, doneMs: 0 };

    c.log(`\n=== ${scene}: ${p.say}`);
    if (p.patience) c.log(p.patience);
    const order = p.order && `${(await s.placeOrder(c.user, { ...p.order, fee: c.fee, minOut: 1n })).txHash}#0`;
    const trading = p.market && (await c.trade(p.market));
    let said = "";
    let shown = start;
    let last: Decision | undefined;
    const say = (line: string, key = line) => {
      if (key !== said) c.log(`${new Date(c.now()).toISOString().slice(11, 19)} ${line}`);
      said = key;
    };
    try {
      for (;;) {
        // The decision first: what it asks for may be done when the vault is read
        try {
          last = parseDecision(await c.decision());
          if (p.reacts(last)) decidedMs ??= c.now() - start;
          const asks = !["hold", "wait"].includes(last.action);
          say(`Porcini: ${last.action}, ${last.reason}${asks ? "  -> answer the keeper" : ""}`, `${last.action} ${last.trades.map((t) => t.type + t.pool).join()}`);
        } catch (e) {
          say(reasonsOf(e).join(" because: "));
        }
        let what: string | undefined;
        try {
          const now = await look();
          what = p.done(now, order);
          if (what === undefined && c.now() - shown >= PROGRESS_MS) {
            shown = c.now();
            const moved = (now.price / was.price - 1) * 100;
            c.log(`         ${Math.round((shown - start) / 60_000)} min: the price moved ${moved >= 0 ? "+" : ""}${moved.toFixed(2)}%, Porcini says ${last?.action ?? "nothing"}`);
          }
        } catch (e) {
          // The chain can't be read: it may come back
          say(reasonsOf(e).join(" because: "));
        }
        if (what !== undefined) return { scene, ok: true, what, decidedMs, doneMs: c.now() - start };
        if (c.stopped()) return failed("stopped");
        const problem = trading?.problem();
        if (problem) return failed(`the traders stopped: ${problem}`);
        if (c.now() - start > c.timeoutMs) {
          return failed(`nothing after ${Math.round(c.timeoutMs / 60_000)} min. Porcini's last word was ${last ? [`${last.action}, ${last.reason}`, ...last.notes.filter((n) => n.startsWith(`pool ${pool}:`))].join("; ") : "nothing"}`);
        }
        await c.sleep(c.everyMs);
      }
    } finally {
      await trading?.stop();
    }
  };

  const results: SceneResult[] = [];
  for (const scene of scenes) {
    const r = await play(scene);
    results.push(r);
    c.log(`${r.ok ? "PASS" : "FAIL"} ${scene}: ${r.what}`);
    // The next ones start from where this one should have ended
    if (!r.ok) break;
  }
  return results;
}

/** The results, one line each. */
export function printResults(results: readonly SceneResult[], scenes: readonly Scene[]): string[] {
  const min = (ms: number | undefined) => (ms === undefined ? "-" : `${(ms / 60_000).toFixed(1)} min`).padStart(9);
  return [
    `${"".padEnd(6)}${"scene".padEnd(10)}${"decided".padStart(9)}${"done".padStart(9)}  what happened`,
    ...results.map((r) => `${(r.ok ? "PASS" : "FAIL").padEnd(6)}${r.scene.padEnd(10)}${min(r.decidedMs)}${min(r.ok ? r.doneMs : undefined)}  ${r.what}`),
    ...scenes.slice(results.length).map((x) => `${"-".padEnd(6)}${x.padEnd(10)}${min(undefined)}${min(undefined)}  not played`),
  ];
}
