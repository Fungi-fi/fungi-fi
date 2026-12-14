// HTTP API over the stored snapshots (node:http).
//
//   GET  /health                          config, connection, deployment, last/next run
//   GET  /pools                           pools in the latest successful snapshot
//   GET  /pools/:poolId                   one pool, latest state
//   GET  /pools/:poolId/history?limit=N   one pool over time, newest first
//   GET  /snapshots?limit=N               recent runs, including failed ones
//   POST /refresh                         run a poll now (or join the one running)
//
// Decisions (spec/porcini.md). Amounts are base units (lovelace) unless named `ada`:
//   GET  /pools/:poolId/quote/swap?direction=a-to-b|b-to-a&amountIn=&slippageBps=
//   GET  /pools/:poolId/quote/deposit?amountA=&amountB=&slippageBps=
//   GET  /pools/:poolId/quote/withdraw?lp=&slippageBps=
//   GET  /pools/:poolId/quote/zap-out?lp=&want=a|b&slippageBps=
// (`strategy` is conservative, balanced or aggressive, and balanced by default. `window` and
// `exitWindow` default to the strategy's pace: strategies.ts.)
//   GET  /pools/:poolId/yield?window=24h
//   GET  /strategies                             the three, with their settings and pace
//   GET  /strategies/rank?strategy=&window=24h
//   GET  /strategies/allocate?ada=&strategy=&window=24h
//   GET  /vaults                                 which vaults there are. Their ids are the strategies'
//   GET  /vaults/:id                             a vault as it is on chain now
//   GET  /vaults/:id/decision?window=24h&exitWindow=7d  what its manager should do now
//   GET  /vaults/:id/preview/deposit?amount=     shares for that much lovelace
//   GET  /vaults/:id/preview/withdraw?shares=    lovelace for those shares
//   GET  /vault, /vault/decision, …              the same, of the balanced vault
//   GET  /positions/report?poolId=&lp=&deposited=&since=   did a real position make money, and why
//   GET  /backtest?ada=&since=&strategy=&window=            what following Porcini's advice at `since` did
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { networkOf, readConnection, type Config } from "./config.js";
import { settingsFor } from "./decide.js";
import type { PoolRow, SnapshotRow, Store } from "./db.js";
import { deploymentPath, loadDeployment } from "./deployment.js";
import type { Poller } from "./poller.js";
import { poolFromRow, quoteDeposit, quoteSwap, quoteWithdraw, quoteZapOut, type Pool } from "./quote.js";
import { backtest, parseSince, positionReport } from "./scorecard.js";
import { errorMessage } from "./snapshot.js";
import { DEFAULT_STRATEGY, isStrategyId, STRATEGIES, STRATEGY_IDS, type StrategyId } from "./strategies.js";
import { allocate, rankPools } from "./strategy.js";
import { previewDeposit, previewWithdraw } from "./vault.js";
import { describeVault, fallsUpTo, makeAdvisor, type Advice, type AdviceOptions } from "./advisor.js";
import { loadVaultRecord, NoVault } from "./vault-state.js";
import { parseWindow, poolYield } from "./yield.js";

type Reply = { status: number; body: unknown };
type Handler = (params: string[], url: URL) => Reply | Promise<Reply>;
type Route = { method: "GET" | "POST"; pattern: RegExp; handler: Handler };

const ok = (body: unknown): Reply => ({ status: 200, body });
const notFound = (error: string): Reply => ({ status: 404, body: { error } });

/** A request the caller got wrong: answered 400. */
class BadRequest extends Error {}
/** Something the caller named that isn't there: answered 404. */
class NotFound extends Error {}

function limitParam(url: URL, fallback: number, max = 1000): number {
  const n = Number(url.searchParams.get("limit") ?? fallback);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

function bigParam(url: URL, name: string, fallback?: bigint): bigint {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") {
    if (fallback !== undefined) return fallback;
    throw new BadRequest(`missing ?${name}=`);
  }
  if (!/^\d+$/.test(raw)) throw new BadRequest(`?${name}= must be a whole number, got "${raw}"`);
  return BigInt(raw);
}

function windowParam(url: URL, fallback: number, name = "window"): number {
  try {
    return parseWindow(url.searchParams.get(name), fallback);
  } catch (e) {
    throw new BadRequest(errorMessage(e));
  }
}

function strategyParam(url: URL): StrategyId {
  const raw = url.searchParams.get("strategy") || DEFAULT_STRATEGY;
  if (!isStrategyId(raw)) throw new BadRequest(`unknown strategy "${raw}": use ${STRATEGY_IDS.join(", ")}`);
  return raw;
}

/** The vault that a path names, or the balanced one for `/vault…`. */
function vaultId(raw: string | undefined): StrategyId {
  if (raw === undefined) return DEFAULT_STRATEGY;
  if (!isStrategyId(raw)) throw new NotFound(`there is no vault "${raw}": they are ${STRATEGY_IDS.join(", ")}`);
  return raw;
}
/** `/vaults/:id` and what is under it, and the same under `/vault`. */
const ofVault = (rest = "") => new RegExp(`^/(?:vault|vaults/([a-z0-9-]+))${rest}$`);

function sinceParam(url: URL): number {
  const raw = url.searchParams.get("since");
  if (!raw) throw new BadRequest("missing ?since= (an ISO time, or a duration ago like 30m, 2h)");
  try {
    return parseSince(raw);
  } catch (e) {
    throw new BadRequest(errorMessage(e));
  }
}

/** A real position's entry: the first snapshot at or after `since` (the deposit is in the pool by then). */
export const entryRow = (history: PoolRow[], sinceMs: number) =>
  history.filter((r) => Date.parse(r.takenAt) >= sinceMs).sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt))[0];

/** Run a quote: its refusals ("too small", "whole pool"…) are the caller's to fix. */
function quoting<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    throw new BadRequest(errorMessage(e));
  }
}

/** Rows per pool read for a yield: two weeks of 5-minute polls, with room to spare. */
const HISTORY_ROWS = 5000;

type ServerDeps = {
  config: Config;
  store: Store;
  poller: Poller<SnapshotRow>;
  /** Overridable for tests. */
  advise?: (o?: AdviceOptions) => Promise<Advice>;
};

export function makeRoutes(opts: ServerDeps): Route[] {
  const { config, store, poller } = opts;
  const advise = opts.advise ?? makeAdvisor({ config, store });
  const settings = (id: StrategyId) => settingsFor(config.paces[id], id);

  const latestPool = (raw: string): { row: PoolRow; pool: Pool } => {
    const id = raw.toLowerCase();
    const row = store.latestPools().pools.find((p) => p.poolId === id || p.lpUnit === id);
    if (!row) throw new NotFound(`pool ${id} is not in the latest snapshot`);
    return { row, pool: poolFromRow(row) };
  };
  const slippage = (url: URL) => ({ slippageBps: bigParam(url, "slippageBps", 100n) });
  const rank = (url: URL) => {
    const id = strategyParam(url);
    const windowMs = windowParam(url, config.paces[id].windowMs);
    const { pools } = store.latestPools();
    const yields = pools.map((p) => poolYield(store.poolHistory(p.poolId, HISTORY_ROWS), windowMs));
    const s = settings(id);
    return rankPools(yields, s, s.maxFall === null ? undefined : fallsUpTo(store, pools, s.exitWindowMs));
  };

  const valued = async (id: StrategyId) => {
    const { vault, worth, problem } = await advise({ strategy: id });
    if (!worth) throw new Error(problem);
    return { vault, worth };
  };

  return [
    {
      method: "GET",
      pattern: /^\/health$/,
      handler: () => {
        const connection = readConnection(config);
        let deployment: unknown;
        try {
          const d = loadDeployment(config.projectDir, networkOf(config));
          deployment = d
            ? { status: "found", path: d.path, lpPolicyId: d.lpPolicyId, poolNftUnit: d.poolNftUnit, poolAddresses: d.poolAddresses }
            : { status: "missing", path: deploymentPath(config.projectDir, networkOf(config)) };
        } catch (e) {
          deployment = { status: "invalid", error: errorMessage(e) };
        }
        return ok({
          pollIntervalMs: config.pollIntervalMs,
          paces: config.paces,
          minPoolLovelace: config.minPoolLovelace,
          network: networkOf(config),
          // Without the key
          connection: { indexerUrl: connection.indexerUrl, yaciAdminUrl: connection.yaciAdminUrl },
          deployment,
          polling: poller.running,
          lastRun: store.latestSnapshot(),
          lastSuccessfulRun: store.latestSnapshot("ok"),
          nextRunAt: poller.nextRunAt?.toISOString() ?? null,
        });
      },
    },
    {
      method: "GET",
      pattern: /^\/pools$/,
      handler: () => ok(store.latestPools()),
    },
    {
      method: "GET",
      pattern: /^\/pools\/([0-9a-fA-F]+)$/,
      handler: ([raw]) => {
        const id = raw!.toLowerCase();
        const pool = store.latestPools().pools.find((p) => p.poolId === id || p.lpUnit === id);
        return pool ? ok(pool) : notFound(`pool ${id} is not in the latest snapshot`);
      },
    },
    {
      method: "GET",
      pattern: /^\/pools\/([0-9a-fA-F]+)\/history$/,
      handler: ([id], url) => {
        const history = store.poolHistory(id!, limitParam(url, 100));
        return history.length ? ok(history) : notFound(`no history for pool ${id}`);
      },
    },
    {
      method: "GET",
      pattern: /^\/snapshots$/,
      handler: (_, url) => ok(store.snapshots(limitParam(url, 50))),
    },
    {
      method: "POST",
      pattern: /^\/refresh$/,
      handler: async () => ok(await poller.trigger()),
    },
    {
      method: "GET",
      pattern: /^\/pools\/([0-9a-fA-F]+)\/quote\/(swap|deposit|withdraw|zap-out)$/,
      handler: ([id, kind], url) => {
        const { pool } = latestPool(id!);
        const o = slippage(url);
        switch (kind) {
          case "swap": {
            const dir = url.searchParams.get("direction") ?? "a-to-b";
            if (dir !== "a-to-b" && dir !== "b-to-a") throw new BadRequest(`?direction= must be a-to-b or b-to-a`);
            const amountIn = bigParam(url, "amountIn");
            return ok(quoting(() => quoteSwap(pool, dir === "a-to-b", amountIn, o)));
          }
          case "deposit": {
            const [a, b] = [bigParam(url, "amountA", 0n), bigParam(url, "amountB", 0n)];
            return ok(quoting(() => quoteDeposit(pool, a, b, o)));
          }
          case "withdraw": {
            const lp = bigParam(url, "lp");
            return ok(quoting(() => quoteWithdraw(pool, lp, o)));
          }
          default: {
            const want = url.searchParams.get("want") ?? "a";
            if (want !== "a" && want !== "b") throw new BadRequest(`?want= must be a or b`);
            const lp = bigParam(url, "lp");
            return ok(quoting(() => quoteZapOut(pool, want === "b", lp, o)));
          }
        }
      },
    },
    {
      method: "GET",
      pattern: /^\/pools\/([0-9a-fA-F]+)\/yield$/,
      handler: ([raw], url) => {
        const { row } = latestPool(raw!);
        const r = poolYield(store.poolHistory(row.poolId, HISTORY_ROWS), windowParam(url, config.paces[strategyParam(url)].windowMs));
        return ok(r.ok ? r.yield : { poolId: row.poolId, yield: null, reason: r.reason });
      },
    },
    {
      method: "GET",
      pattern: /^\/strategies$/,
      handler: () => ok(STRATEGY_IDS.map((id) => ({ id, label: STRATEGIES[id].label, pace: config.paces[id], settings: settings(id) }))),
    },
    {
      method: "GET",
      pattern: /^\/strategies\/rank$/,
      handler: (_, url) => ok(rank(url)),
    },
    {
      method: "GET",
      pattern: /^\/strategies\/allocate$/,
      handler: (_, url) => ok(allocate(bigParam(url, "ada") * 1_000_000n, rank(url), settings(strategyParam(url)))),
    },
    {
      method: "GET",
      pattern: /^\/vaults$/,
      handler: () =>
        ok(STRATEGY_IDS.map((id) => ({ id, label: STRATEGIES[id].label, network: networkOf(config), onRecord: loadVaultRecord(config.projectDir, networkOf(config), id) !== undefined }))),
    },
    {
      method: "GET",
      pattern: ofVault("/preview/deposit"),
      handler: async ([id], url) => {
        const amount = bigParam(url, "amount");
        const { vault, worth } = await valued(vaultId(id));
        return ok(quoting(() => previewDeposit(vault, worth, amount)));
      },
    },
    {
      method: "GET",
      pattern: ofVault("/preview/withdraw"),
      handler: async ([id], url) => {
        const shares = bigParam(url, "shares");
        const { vault, worth } = await valued(vaultId(id));
        return ok(quoting(() => previewWithdraw(vault, worth, shares)));
      },
    },
    {
      method: "GET",
      pattern: ofVault(),
      handler: async ([id]) => ok(describeVault(await advise({ strategy: vaultId(id) }))),
    },
    {
      method: "GET",
      pattern: ofVault("/decision"),
      handler: async ([raw], url) => {
        const id = vaultId(raw);
        const { at, network, strategy, decision, vault } = await advise({
          strategy: id,
          windowMs: windowParam(url, config.paces[id].windowMs),
          exitWindowMs: windowParam(url, config.paces[id].exitWindowMs, "exitWindow"),
        });
        // `vault` is the UTxO that this was decided on: once it's spent, ask again
        return ok({ at, network, strategy, vault: vault.ref, ...decision });
      },
    },
    {
      method: "GET",
      pattern: /^\/positions\/report$/,
      handler: (_, url) => {
        const poolId = url.searchParams.get("poolId");
        if (!poolId) throw new BadRequest("missing ?poolId=");
        const { row } = latestPool(poolId);
        const [lp, deposited] = [bigParam(url, "lp"), bigParam(url, "deposited")];
        const since = sinceParam(url);
        const history = store.poolHistory(row.poolId, HISTORY_ROWS);
        const entry = entryRow(history, since);
        if (!entry) throw new BadRequest(`no snapshot of pool ${row.poolId} at or after ${new Date(since).toISOString()}`);
        return ok(quoting(() => positionReport({ pool: poolFromRow(entry), at: entry.takenAt }, { pool: poolFromRow(row), at: row.takenAt }, lp, deposited)));
      },
    },
    {
      method: "GET",
      pattern: /^\/backtest$/,
      handler: (_, url) => {
        const rows = new Map(store.latestPools().pools.map((p) => [p.poolId, store.poolHistory(p.poolId, HISTORY_ROWS)]));
        const id = strategyParam(url);
        const s = settings(id);
        return ok(backtest(rows, bigParam(url, "ada") * 1_000_000n, sinceParam(url), windowParam(url, config.paces[id].windowMs), s, s.exitWindowMs));
      },
    },
  ];
}

/** JSON with bigints as strings, as the rest of the API serves them. */
export const toJson = (body: unknown) => JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** Find and run the route for a request. Exported for tests. */
export async function dispatch(routes: Route[], method: string, rawUrl: string): Promise<Reply> {
  const url = new URL(rawUrl, "http://localhost");
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const matching = routes.filter((r) => r.pattern.test(path));
  if (matching.length === 0) return notFound("not found");
  const route = matching.find((r) => r.method === method);
  if (!route) return { status: 405, body: { error: `method ${method} not allowed` } };
  try {
    return await route.handler(route.pattern.exec(path)!.slice(1), url);
  } catch (e) {
    if (e instanceof BadRequest) return { status: 400, body: { error: e.message } };
    if (e instanceof NotFound || e instanceof NoVault) return notFound(e.message);
    return { status: 500, body: { error: errorMessage(e) } };
  }
}

export function startServer(opts: ServerDeps): Promise<Server> {
  const routes = makeRoutes(opts);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void dispatch(routes, req.method ?? "GET", req.url ?? "/").then(({ status, body }) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(toJson(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.config.port, opts.config.host, () => resolve(server));
  });
}
