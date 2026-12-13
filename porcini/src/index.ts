// Porcini: polls Minswap V2's pools, on the devnet or preprod, stores snapshots in SQLite,
// and serves them over HTTP. See README.md.
import { makeAdvisor } from "./advisor.js";
import { loadConfig, networkOf, readConnection } from "./config.js";
import { Store } from "./db.js";
import { Poller } from "./poller.js";
import { startServer } from "./server.js";
import { errorMessage, makeSnapshotTask } from "./snapshot.js";

const config = loadConfig();
const store = new Store(config.dbPath);
const advise = makeAdvisor({ config, store });
const snapshot = makeSnapshotTask({ config, store });

/** Say what the vault's manager should do, when it changes. */
let lastAdvice = "";
async function logAdvice() {
  let advice: string;
  try {
    const { action, reason } = (await advise()).decision;
    advice = `${action}: ${reason}`;
  } catch (e) {
    advice = errorMessage(e);
  }
  if (advice !== lastAdvice) console.log(`[porcini] vault: ${advice}`);
  lastAdvice = advice;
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
