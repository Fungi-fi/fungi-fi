// The keeper: carries out what Porcini decides for the vaults (spec/vault.md, "The
// keeper"), and asks before each transaction. They share the manager's wallet, so one
// keeper looks at them in turns: two would spend each other's UTxOs.
//
// Porcini only says what to do: `zap-in on pool 1, 300 ADA`. Everything else is worked
// out here, from the chain, by the same code as `just vault send` and the others. So
// what is asked about is the transaction itself, already built and evaluated.
import type { Value } from "../minswap/liquidity.js";
import type { Rational } from "./data.js";
import type { DexAction } from "./plan.js";
import type { Receipt, Review, Step, VaultSession } from "./session.js";
import { refOf } from "./txs.js";

// ---------------------------------------------------------------------------
// What Porcini says
// ---------------------------------------------------------------------------

const ACTIONS = ["wait", "collect", "cancel", "settle", "raise-cash", "send", "hold"] as const;

/** GET /vaults/:id/decision (spec/porcini.md). */
export type Decision = {
  /** The vault's UTxO that it was decided on. */
  vault: string;
  action: (typeof ACTIONS)[number];
  reason: string;
  stalePrices: { pool: number; why: string }[];
  trades: { type: "zap-in" | "zap-out"; pool: number; poolId: string; amount: bigint; reason: string }[];
  /** What was considered and left, and why. */
  notes: string[];
};

/** Reads a decision, and refuses anything else: it's about to become a transaction. */
export function parseDecision(x: unknown): Decision {
  const bad = (what: string): never => {
    throw new Error(`Porcini's answer isn't a decision: ${what}`);
  };
  const record = (v: unknown, what: string) => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : bad(what));
  const text = (v: unknown, what: string) => (typeof v === "string" ? v : bad(what));
  const index = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : bad("a pool's index"));
  const list = (v: unknown, what: string) => (Array.isArray(v) ? (v as unknown[]) : bad(what));

  const d = record(x, "not an object");
  const action = ACTIONS.find((a) => a === d.action) ?? bad(`unknown action ${JSON.stringify(d.action)}`);
  const trades = list(d.trades, "trades").map((t): Decision["trades"][number] => {
    const { type, pool, poolId, amount, reason } = record(t, "a trade");
    if (type !== "zap-in" && type !== "zap-out") return bad(`unknown trade ${JSON.stringify(type)}`);
    const n = text(amount, "an amount");
    if (!/^[1-9]\d*$/.test(n)) return bad(`the amount ${JSON.stringify(n)}`);
    return { type, pool: index(pool), poolId: text(poolId, "a pool's id"), amount: BigInt(n), reason: text(reason, "a trade's reason") };
  });
  const sends = action === "send" || action === "raise-cash";
  if (sends !== trades.length > 0) bad(`${action} with ${trades.length} trade(s)`);
  if (action === "raise-cash" && trades.some((t) => t.type !== "zap-out")) bad("raise-cash only sells");
  return {
    vault: text(d.vault, "the vault's UTxO"),
    action,
    reason: text(d.reason, "the reason"),
    stalePrices: list(d.stalePrices, "stalePrices").map((p) => {
      const { pool, why } = record(p, "a stale price");
      return { pool: index(pool), why: text(why, "a stale price") };
    }),
    trades,
    notes: list(d.notes ?? [], "notes").map((n) => text(n, "a note")),
  };
}

// ---------------------------------------------------------------------------
// What was approved
// ---------------------------------------------------------------------------

/** How much worse a figure can be than what was shown, in 1/1000: pools move while one reads. */
const TOLERANCE = 5n;
/** The same for the network's fee, in lovelace. */
const FEE_TOLERANCE = 200_000n;

const near = (a: bigint, b: bigint) => {
  const [diff, size] = [a > b ? a - b : b - a, a < 0n ? -a : a];
  return diff * 1_000n <= size * TOLERANCE;
};
const nearPrice = (a: Rational, b: Rational) => near(a.num * b.den, b.num * a.den);

const noLess = (shown: Value, now: Value) =>
  Object.entries(shown).every(([unit, q]) => (now[unit] ?? 0n) * 1_000n >= q * (1_000n - TOLERANCE));

type Shown = { step: Step; receipt: Receipt };

/** Whether a transaction that was built again is still as good as the one that was approved. */
export function isAsGood(approved: Shown, now: Shown): boolean {
  const [a, b] = [approved.step, now.step];
  if (now.receipt.fee > approved.receipt.fee + FEE_TOLERANCE) return false;
  if (a.type === "rebalance" && b.type === "rebalance") {
    return (
      b.fee <= a.fee + a.fee / 200n &&
      a.orders.length === b.orders.length &&
      a.orders.every((x, i) => {
        const y = b.orders[i]!;
        return (
          x.action.type === y.action.type &&
          x.action.pool === y.action.pool &&
          x.action.amount === y.action.amount &&
          // Both: the vault's own limit can hold the minimum up while what is expected falls
          noLess(x.minReturn, y.minReturn) &&
          noLess(x.expected, y.expected)
        );
      })
    );
  }
  if (a.type === "settle" && b.type === "settle") return near(a.nav, b.nav);
  if (a.type === "prices" && b.type === "prices") return a.feeds.every((f, i) => nearPrice(f.after, b.feeds[i]!.after));
  return a.type === b.type;
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

export type Answer = "yes" | "no" | "quit";

class Declined extends Error {
  constructor(readonly answer: "no" | "quit") {
    super("declined");
  }
}
/** Not an error: the approved transaction has to be built again, as it's older than the answer. */
class Approved extends Error {}
/** The vault, or a user's order, isn't what it was: Porcini has to decide again. */
class Outdated extends Error {}
/** Porcini saw a user's order that can't be filled, or was already. */
class NothingToFill extends Error {}

/**
 * An error with its causes, each once. The devnet's node answers with pages of JSON: the
 * usual one, for an input that someone else spent first, is said in a line.
 */
export function reasonsOf(e: unknown): string[] {
  const reasons: string[] = [];
  for (let x = e as { message?: string; cause?: unknown } | undefined; x?.message; x = x.cause as typeof x) {
    if (!reasons.includes(x.message)) reasons.push(x.message);
  }
  const gone = /Unknown transaction input[^:]*: ([0-9a-f]{64}#\d+)/.exec(reasons.join("\n"));
  if (gone) return [`${gone[1]} was spent by someone else just before`];
  return reasons;
}

export type KeeperConfig = {
  /** The vault, with every transaction of the manager going through `review` first. */
  open: (review: Review) => Promise<VaultSession>;
  /** Porcini's answer, as it came. */
  decision: () => Promise<unknown>;
  /** Show the transaction and wait for the answer. */
  ask: (step: Step, receipt: Receipt) => Promise<Answer>;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  stopped: () => boolean;
};

/** A transaction that was turned down isn't asked about again for this long. */
const SNOOZE_MS = 300_000;
/** One that keeps failing is left for this long. */
const FAILED_MS = 30_000;
/**
 * Every trade replaces the pool that the vault's transactions refer to, so on a busy pool many
 * are too late. An approved one can be sent again: all of them spend the same.
 */
const SENDS = 10;
/** One that can't even be built more likely has a reason. */
const BUILDS = 3;

/**
 * Follow Porcini for these vaults until it's stopped, with `everyMs` between two looks. A
 * vault that has more to do is next again without waiting, after the others had their turn.
 */
export async function runKeeper(vaults: readonly KeeperConfig[], o: Pick<KeeperConfig, "sleep" | "stopped"> & { everyMs: number }): Promise<void> {
  const looks: Look[] = [];
  for (const k of vaults) looks.push(await keep(k));
  for (let i = 0; !o.stopped(); i = (i + 1) % looks.length) {
    const more = await looks[i]!();
    if (more === "quit") return;
    if (!more && !o.stopped()) await o.sleep(o.everyMs);
  }
}

/** One look at a vault, and what follows from it. True if there may be more to do right away. */
type Look = () => Promise<boolean | "quit">;

async function keep(k: KeeperConfig): Promise<Look> {
  let approved: Shown | undefined;
  /** It's on its way, so what fails from there on is the sending. */
  let sending = false;
  /** The `settle` is for users' orders, not to show that the manager is there. */
  let forOrders = false;
  const s = await k.open(async (step, receipt) => {
    const shown = { step, receipt };
    // It would only cost the fee. An indexer can list an order for a while after it was filled.
    if (forOrders && step.type === "settle" && step.fills.length === 0) throw new NothingToFill();
    // It has to spend the same as the approved one: if that went through after all, this one can't.
    if (approved && approved.step.on.join() !== step.on.join()) throw new Outdated();
    if (approved && isAsGood(approved, shown)) {
      sending = true;
      return;
    }
    if (approved) k.log("The pool moved since you answered, so it's another transaction:");
    approved = undefined;
    const answer = await k.ask(step, receipt);
    if (answer !== "yes") throw new Declined(answer);
    approved = shown;
    throw new Approved();
  });

  /** Ask about a transaction, and send it. Once approved, it's tried again if someone else used the pool first. */
  const carryOut = async (run: () => Promise<unknown>): Promise<"done" | "no" | "quit" | "failed"> => {
    approved = undefined;
    let said = "";
    for (let [sends, builds] = [0, 0]; ; ) {
      if (k.stopped()) return "quit";
      sending = false;
      try {
        await run();
        return "done";
      } catch (e) {
        if (e instanceof Approved) continue;
        if (e instanceof Declined) return e.answer;
        if (e instanceof NothingToFill) {
          k.log("There's no user order that can be filled now, so nothing was sent.");
          return "failed";
        }
        if (e instanceof Outdated) {
          k.log("The vault changed since you answered: looking again.");
          return "done";
        }
        const why = reasonsOf(e).join("\n  because: ");
        if (sending) [sends, builds] = [sends + 1, 0];
        else builds++;
        if (approved && builds >= BUILDS) {
          k.log(`It can't be built any more, so it wasn't sent: ${why}\nLooking again.`);
          return "done";
        }
        const last = sends >= SENDS || builds >= BUILDS;
        // The same reason again may name another UTxO
        const gist = why.replace(/[0-9a-f]{16,}(#\d+)?/g, "…");
        if (gist !== said || last) k.log(`It failed: ${why}`);
        if (last) return "failed";
        if (gist !== said) k.log(`Trying again, as someone else may have used the pool first${approved ? ": you don't have to answer again" : ""}.`);
        said = gist;
        await k.sleep(1_000);
      }
    }
  };

  const snoozed = new Map<string, number>();
  const isSnoozed = (key: string) => (snoozed.get(key) ?? 0) > k.now();
  let said = "";
  /** Say something once, until there's something else to say. */
  const say = (line: string, key = line) => {
    if (key !== said) k.log(line);
    said = key;
  };
  let published: string | undefined;

  const look: Look = async () => {
    let d: Decision;
    try {
      d = parseDecision(await k.decision());
    } catch (e) {
      say(reasonsOf(e).join("\n  because: "));
      return false;
    }
    const { vault, params } = await s.state();
    // One of the two indexers' answers is older
    if (refOf(vault.utxo) !== d.vault) return false;
    for (const t of d.trades) {
      if (params.datum.pools[t.pool]?.lpAsset.tokenName !== t.poolId) {
        say(`Porcini's pool ${t.pool} isn't the vault's: nothing is done. Are both on the same vault?`);
        return false;
      }
    }

    if (d.action === "hold" || d.action === "wait") {
      say(`${d.action}: ${d.reason}`, d.action === "wait" ? `wait ${d.vault}` : undefined);
      return false;
    }

    const stale = d.stalePrices.map((p) => p.pool).join();
    const pricesKey = `prices ${stale} ${d.vault}`;
    // Anything but collecting needs the prices. Without them, its fee is left for later.
    if (stale !== "" && !(d.action === "collect" && isSnoozed(pricesKey))) {
      if (isSnoozed(pricesKey)) return false;
      if (published === pricesKey) {
        say(`The prices were published, and Porcini still can't use them: ${d.stalePrices.map((p) => `pool ${p.pool}, ${p.why}`).join("; ")}`);
        // The pool may have moved again already
        snoozed.set(pricesKey, k.now() + FAILED_MS);
        published = undefined;
        return false;
      }
      said = "";
      k.log(`\n${d.action}: ${d.reason}`);
      k.log(`First, the prices: ${d.stalePrices.map((p) => `pool ${p.pool}, ${p.why}`).join("; ")}`);
      forOrders = false;
      const result = await carryOut(() => s.publishPrices());
      if (result === "quit") return "quit";
      if (result !== "done") snoozed.set(pricesKey, k.now() + (result === "no" ? SNOOZE_MS : FAILED_MS));
      if (result === "no") k.log("Left. It's asked again in 5 minutes, or when something changes.");
      published = result === "done" ? pricesKey : undefined;
      return result === "done" || (result === "no" && d.action === "collect");
    }

    const what = d.trades.map((t) => `${t.type} ${t.pool}`).join();
    // More users waiting is worth asking again
    const orders = d.action === "settle" ? /^\d+ user/.exec(d.reason)?.[0] : undefined;
    const key = `${d.action} ${what} ${d.vault} ${orders ?? ""}`;
    if (isSnoozed(key)) return false;
    said = "";
    k.log(`\n${d.action}: ${d.reason}`);
    for (const t of d.trades) k.log(`  pool ${t.pool}: ${t.reason}`);
    const trades = d.trades.map(({ type, pool, amount }): DexAction => ({ type, pool, amount }));
    const run = {
      collect: () => s.rebalance([]),
      cancel: () => s.cancelDex(),
      settle: () => s.settle(),
      "raise-cash": () => s.rebalance(trades),
      send: () => s.rebalance(trades),
    }[d.action];
    forOrders = orders !== undefined;
    const result = await carryOut(run);
    if (result === "quit") return "quit";
    if (result === "done") return true;
    snoozed.set(key, k.now() + (result === "no" ? SNOOZE_MS : FAILED_MS));
    k.log(result === "no" ? "Left. It's asked again in 5 minutes, or when something changes." : "It's tried again in 30 seconds.");
    return false;
  };

  return async () => {
    try {
      return await look();
    } catch (e) {
      // The chain can't be read: it may come back
      say(reasonsOf(e).join("\n  because: "));
      return false;
    }
  };
}
