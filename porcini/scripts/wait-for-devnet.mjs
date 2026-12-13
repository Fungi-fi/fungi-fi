// Wait until the devnet is up, so `just -f porcini/Justfile dev` can start
// Porcini after `just -f devnet/Justfile dev`, whichever was started first.
//
//   1. the shared ../.env has INDEXER_URL (the devnet's set-env.mjs writes it),
//      unless INDEXER_URL is set in the environment;
//   2. the indexer serves /blocks/latest and the Yaci admin API serves the tip;
//   3. the chain is moving: the node's tip has advanced past the first one seen
//      and the indexer has caught up to it (the readiness test of
//      devnet/scripts/devnet-test.sh — HTTP 200 alone is not readiness).
//
// No timeout by default; set DEVNET_WAIT_TIMEOUT (seconds) to give up, exit 1.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parse } from "dotenv";

const projectDir = resolve(process.env.FUNGI_FI_DIR?.trim() || "..");
const envPath = resolve(projectDir, ".env");
const timeoutS = Number(process.env.DEVNET_WAIT_TIMEOUT ?? 0);
const deadline = timeoutS > 0 ? Date.now() + timeoutS * 1000 : Infinity;
const POLL_MS = 3000;
const LOG_EVERY_MS = 15_000;

const blank = (s) => (s && s.trim() ? s.trim().replace(/\/+$/, "") : undefined);

function connection() {
  const shared = existsSync(envPath) ? parse(readFileSync(envPath)) : {};
  return {
    indexerUrl: blank(process.env.INDEXER_URL) ?? blank(shared.INDEXER_URL),
    adminUrl: blank(process.env.YACI_ADMIN_URL) ?? blank(shared.YACI_ADMIN_URL) ?? "http://localhost:10000",
  };
}

async function getJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

let firstTip;
let state = "starting";
let lastLog = 0;
const started = Date.now();

function log(msg, force = false) {
  if (force || Date.now() - lastLog >= LOG_EVERY_MS) {
    console.log(`[porcini] waiting for the devnet (${Math.round((Date.now() - started) / 1000)}s): ${msg}`);
    lastLog = Date.now();
  }
}

log(`watching ${envPath}`, true);
for (;;) {
  const { indexerUrl, adminUrl } = connection();
  if (!indexerUrl) {
    state = `INDEXER_URL not set in ${envPath}; start it with: just -f devnet/Justfile dev`;
  } else {
    try {
      const [block, admin] = await Promise.all([
        getJson(`${indexerUrl}/blocks/latest`),
        getJson(`${adminUrl}/local-cluster/api/admin/devnet/tip`),
      ]);
      const tip = admin.tips?.find((t) => t.nodeName === "node-1")?.blockNumber;
      if (Number.isInteger(tip) && Number.isInteger(block.height)) {
        firstTip ??= tip;
        if (tip > firstTip && block.height >= firstTip) {
          console.log(`[porcini] devnet is up (block ${block.height}); starting`);
          process.exit(0);
        }
        state = `chain at block ${tip}, waiting for it to move`;
      } else {
        state = "indexer and admin API answering, no tip yet";
      }
    } catch (e) {
      state = `devnet not answering yet (${e instanceof Error ? e.message : e})`;
    }
  }
  log(state);
  if (Date.now() > deadline) {
    console.error(`[porcini] gave up after ${timeoutS}s: ${state}`);
    process.exit(1);
  }
  await new Promise((r) => setTimeout(r, POLL_MS));
}
