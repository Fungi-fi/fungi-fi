// Porcini: polls the devnet's Minswap V2 pools, stores snapshots in SQLite,
// and serves them over HTTP. See README.md.
import { loadConfig, readConnection } from "./config.js";
import { Store } from "./db.js";
import { Poller } from "./poller.js";
import { startServer } from "./server.js";
import { makeSnapshotTask } from "./snapshot.js";

const config = loadConfig();
const store = new Store(config.dbPath);
const poller = new Poller(makeSnapshotTask({ config, store }), config.pollIntervalMs);
const server = await startServer({ config, store, poller });

console.log(`[porcini] listening on http://localhost:${config.port}`);
console.log(
  `[porcini] polling every ${config.pollIntervalMs / 1000}s; indexer ${readConnection(config).indexerUrl ?? "(not set yet)"}; db ${config.dbPath}`,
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
