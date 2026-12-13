import "server-only";

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { NetworkName } from "./network";

/**
 * Where the chain is, through fungi-fi's `.env` seam (AGENTS.md rule 3).
 *
 * The project root's `.env` is re-read on every call, because the devnet's `just dev`
 * rewrites it. A variable already set in the real environment wins over the file.
 *
 *   INDEXER_URL set     → the local devnet (Yaci DevKit), via its Blockfrost-compatible API
 *   INDEXER_URL blank   → a public network: CARDANO_NETWORK (preprod by default), through
 *                         Blockfrost (BLOCKFROST_PROJECT_ID) or else the public Koios API
 */
export interface Connection {
  network: NetworkName;
  /** The project root: where `.env`, `blueprint/` and `off-chain/` are. */
  projectDir: string;
  yaci?: { indexerUrl: string; adminUrl: string };
}

/** fungi-fi's root. `next dev` runs in frontend/, so it's the parent unless FUNGI_FI_DIR says otherwise. */
export const projectDir = () => resolve(/*turbopackIgnore: true*/ process.cwd(), process.env.FUNGI_FI_DIR ?? "..");

/** KEY=VALUE lines; comments, blank lines and surrounding quotes are handled, nothing else. */
function parseDotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    out[m[1]!] = value;
  }
  return out;
}

/** A variable from the real environment, else from fungi-fi's `.env`. */
export function sharedEnv(): (key: string) => string {
  const path = resolve(/*turbopackIgnore: true*/ projectDir(), ".env");
  const file = existsSync(path) ? parseDotenv(readFileSync(path, "utf-8")) : {};
  return (key) => (process.env[key] ?? file[key] ?? "").trim();
}

const PUBLIC: readonly NetworkName[] = ["preprod", "preview", "mainnet"];

export function connection(): Connection {
  const env = sharedEnv();
  const indexerUrl = env("INDEXER_URL");
  if (indexerUrl) {
    return {
      network: "devnet",
      projectDir: projectDir(),
      yaci: {
        // The Blockfrost provider joins paths as `${baseUrl}/…`: a trailing slash would 404.
        indexerUrl: indexerUrl.replace(/\/+$/, ""),
        adminUrl: (env("YACI_ADMIN_URL") || "http://localhost:10000").replace(/\/+$/, ""),
      },
    };
  }
  // NEXT_PUBLIC_CARDANO_NETWORK is the draft's variable; CARDANO_NETWORK is fungi-fi's.
  const wanted = (env("NEXT_PUBLIC_CARDANO_NETWORK") || env("CARDANO_NETWORK") || "preprod").toLowerCase();
  const network = (PUBLIC as readonly string[]).includes(wanted) ? (wanted as NetworkName) : "preprod";
  return { network, projectDir: projectDir() };
}
