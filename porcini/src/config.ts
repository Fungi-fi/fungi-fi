// Configuration, read from the environment.
//
// Settings come from the environment and porcini/.env (which never overrides
// the environment). The chain connection comes from the project's shared
// ../.env — the seam the devnet's `just dev` writes INDEXER_URL /
// YACI_ADMIN_URL into — unless INDEXER_URL / YACI_ADMIN_URL are set explicitly.
//
// The shared .env is re-read on every poll (see
// readConnection), so Porcini started before the devnet picks it up once the
// devnet publishes it, and drops it when `just -f devnet/Justfile clean` blanks it.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { config as loadDotenv, parse as parseDotenv } from "dotenv";

/** Polls closer together than this would just hammer the indexer. */
export const MIN_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_POLL_INTERVAL = "5m";
export const DEFAULT_YACI_ADMIN_URL = "http://localhost:10000";

export type Connection = {
  /** Blockfrost-compatible API of the devnet indexer, no trailing slash. Undefined: devnet not running. */
  indexerUrl?: string;
  /** Yaci DevKit admin API (genesis for slot config). */
  yaciAdminUrl: string;
};

export type Config = {
  pollIntervalMs: number;
  port: number;
  /** The address to listen on. The keeper acts on what is served, and nothing here asks who is there. */
  host: string;
  /** The fungi-fi project root. */
  projectDir: string;
  dbPath: string;
  /** Connection as given explicitly in the environment; these win over the shared .env. */
  explicit: { indexerUrl?: string; yaciAdminUrl?: string };
};

const UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

/**
 * Parse a poll interval: a bare number is milliseconds; otherwise a number
 * with a unit suffix, `ms`, `s`, `m` or `h` (e.g. `30s`, `5m`, `1.5h`).
 */
export function parseInterval(raw: string): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(raw);
  if (!m) throw new Error(`POLL_INTERVAL "${raw}" is not a duration (use e.g. 300000, 30s, 5m, 1h)`);
  const ms = Math.round(Number(m[1]) * UNIT_MS[(m[2] ?? "ms").toLowerCase()]!);
  if (ms < MIN_POLL_INTERVAL_MS) {
    throw new Error(`POLL_INTERVAL "${raw}" is below the minimum of ${MIN_POLL_INTERVAL_MS / 1000}s`);
  }
  return ms;
}

const blank = (s: string | undefined) => (s?.trim() ? s.trim() : undefined);
// A trailing slash would make the Blockfrost provider request `…//addresses`,
// which Yaci 404s and the provider silently maps to "no UTxOs".
const noSlash = (s: string | undefined) => s?.replace(/\/+$/, "");

/** Load configuration. Pass an env object to read only that (tests); omit it to use process.env plus the .env files. */
export function loadConfig(env?: Record<string, string | undefined>): Config {
  if (env) return build(env);
  // porcini/.env goes into process.env; the shared ../.env does not, because
  // readConnection re-reads it on every poll.
  if (existsSync(".env")) loadDotenv({ path: ".env", override: false, quiet: true });
  return build(process.env);
}

function build(env: Record<string, string | undefined>): Config {
  const port = Number(blank(env.PORT) ?? 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`PORT "${env.PORT}" is not a valid port`);
  return {
    pollIntervalMs: parseInterval(blank(env.POLL_INTERVAL) ?? DEFAULT_POLL_INTERVAL),
    port,
    host: blank(env.LISTEN_HOST) ?? "127.0.0.1",
    projectDir: resolve(blank(env.FUNGI_FI_DIR) ?? ".."),
    dbPath: blank(env.DB_PATH) ?? "./porcini.sqlite",
    explicit: { indexerUrl: noSlash(blank(env.INDEXER_URL)), yaciAdminUrl: noSlash(blank(env.YACI_ADMIN_URL)) },
  };
}

/** The shared .env's path. */
export const sharedEnvPath = (config: Pick<Config, "projectDir">) => resolve(config.projectDir, ".env");

/** The chain connection right now: explicit env, else the shared .env as it is on disk. */
export function readConnection(config: Pick<Config, "projectDir" | "explicit">): Connection {
  const path = sharedEnvPath(config);
  const shared = existsSync(path) ? parseDotenv(readFileSync(path)) : {};
  return {
    indexerUrl: config.explicit.indexerUrl ?? noSlash(blank(shared.INDEXER_URL)),
    yaciAdminUrl: config.explicit.yaciAdminUrl ?? noSlash(blank(shared.YACI_ADMIN_URL)) ?? DEFAULT_YACI_ADMIN_URL,
  };
}
