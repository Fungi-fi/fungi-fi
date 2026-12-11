// HTTP API over the stored snapshots (node:http).
//
//   GET  /health                          config, connection, deployment, last/next run
//   GET  /pools                           pools in the latest successful snapshot
//   GET  /pools/:poolId                   one pool, latest state
//   GET  /pools/:poolId/history?limit=N   one pool over time, newest first
//   GET  /snapshots?limit=N               recent runs, including failed ones
//   POST /refresh                         run a poll now (or join the one running)
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { readConnection, type Config } from "./config.js";
import type { SnapshotRow, Store } from "./db.js";
import { deploymentPath, loadDeployment } from "./deployment.js";
import type { Poller } from "./poller.js";
import { errorMessage } from "./snapshot.js";

type Reply = { status: number; body: unknown };
type Handler = (params: string[], url: URL) => Reply | Promise<Reply>;
type Route = { method: "GET" | "POST"; pattern: RegExp; handler: Handler };

const ok = (body: unknown): Reply => ({ status: 200, body });
const notFound = (error: string): Reply => ({ status: 404, body: { error } });

function limitParam(url: URL, fallback: number, max = 1000): number {
  const n = Number(url.searchParams.get("limit") ?? fallback);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

export function makeRoutes(opts: { config: Config; store: Store; poller: Poller<SnapshotRow> }): Route[] {
  const { config, store, poller } = opts;
  return [
    {
      method: "GET",
      pattern: /^\/health$/,
      handler: () => {
        let deployment: unknown;
        try {
          const d = loadDeployment(config.projectDir);
          deployment = d
            ? { status: "found", path: d.path, lpPolicyId: d.lpPolicyId, poolNftUnit: d.poolNftUnit, poolAddresses: d.poolAddresses }
            : { status: "missing", path: deploymentPath(config.projectDir) };
        } catch (e) {
          deployment = { status: "invalid", error: errorMessage(e) };
        }
        return ok({
          pollIntervalMs: config.pollIntervalMs,
          connection: readConnection(config),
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
  ];
}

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
    return { status: 500, body: { error: errorMessage(e) } };
  }
}

export function startServer(opts: { config: Config; store: Store; poller: Poller<SnapshotRow> }): Promise<Server> {
  const routes = makeRoutes(opts);
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void dispatch(routes, req.method ?? "GET", req.url ?? "/").then(({ status, body }) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.config.port, () => resolve(server));
  });
}
