// Porcini: polls Minswap V2's pools, on the devnet or preprod, stores snapshots in SQLite,
// and serves them over HTTP. See README.md.
import { makeAdvisor } from "./advisor.js";
import { loadConfig, networkOf, readConnection } from "./config.js";
import { Store } from "./db.js";
import { Poller } from "./poller.js";
import { startServer } from "./server.js";
import { errorMessage, makeSnapshotTask } from "./snapshot.js";
import { DEFAULT_STRATEGY, STRATEGY_IDS, type StrategyId } from "./strategies.js";
import { loadVaultRecord } from "./vault-state.js";

const config = loadConfig();
const store = new Store(config.dbPath);
const advise = makeAdvisor({ config, store });
const snapshot = makeSnapshotTask({ config, store });

/** Say what each vault's manager should do, when it changes. Those that aren't set up have none. */
const lastAdvice = new Map<StrategyId, string>();
async function logAdvice() {
  for (const strategy of STRATEGY_IDS) {
    let advice: string;
    try {
      if (strategy !== DEFAULT_STRATEGY && !loadVaultRecord(config.projectDir, networkOf(config), strategy)) continue;
      const { action, reason } = (await advise({ strategy })).decision;
      advice = `${action}: ${reason}`;
    } catch (e) {
      advice = errorMessage(e);
    }
    if (advice !== lastAdvice.get(strategy)) console.log(`[porcini] ${strategy} vault: ${advice}`);
    lastAdvice.set(strategy, advice);
  }
}

const poller = new Poller(async () => {
  const row = await snapshot();
  if (row.status === "ok") await logAdvice();
  return row;
}, config.pollIntervalMs);
const server = await startServer({ config, store, poller, advise });

console.log(`[porcini] listening on http://${config.host}:${config.port}`);
console.log(
  `[porcini] polling every ${config.pollIntervalMs / 1000}s on ${networkOf(config)}; indexer ${readConnection(config).indexerUrl ?? "(not set yet)"}; db ${config.dbPath}`,
);
poller.start();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[porcini] ${signal}: stopping`);
  await poller.stop();
  await new Promise((r) => server.close(r));
  store.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
