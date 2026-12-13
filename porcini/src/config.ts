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

import { parseWindow } from "./yield.js";

/** Polls closer together than this would just hammer the indexer. */
export const MIN_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_YACI_ADMIN_URL = "http://localhost:10000";

export type Connection = {
  /** Blockfrost-compatible API of the devnet indexer, no trailing slash. Undefined: devnet not running. */
  indexerUrl?: string;
  /** Yaci DevKit admin API (genesis for slot config). */
  yaciAdminUrl: string;
};

/** How long Porcini looks before it acts. Real pools are judged on days; a test on the devnet can't wait for that. */
export type Pace = {
  /** A pool is entered on its yield over this… */
  windowMs: number;
  /** …once this much of it is known. */
  minHistoryMs: number;
  /** A position is left on its yield over this, once half of it is known. */
  exitWindowMs: number;
};

/** Settings by `PACE`. Each can be changed by itself. */
export const PACES = {
  normal: { POLL_INTERVAL: "5m", WINDOW: "24h", MIN_HISTORY: "1h", EXIT_WINDOW: "7d" },
  /** For tests with the trading simulator: minutes instead of days. Much too nervous for real pools. */
  fast: { POLL_INTERVAL: "1m", WINDOW: "5m", MIN_HISTORY: "3m", EXIT_WINDOW: "10m" },
} as const;

export type Config = {
  pollIntervalMs: number;
  pace: Pace;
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
  // `just dev` and `just report` are for the devnet, and set the second
  const named = blank(env.PACE) ?? blank(env.DEFAULT_PACE) ?? "normal";
  if (!Object.hasOwn(PACES, named)) throw new Error(`PACE "${named}" is unknown: use ${Object.keys(PACES).join(" or ")}`);
  const defaults = PACES[named as keyof typeof PACES];
  const duration = (name: "WINDOW" | "MIN_HISTORY" | "EXIT_WINDOW") => {
    try {
      return parseWindow(blank(env[name]) ?? defaults[name]);
    } catch (e) {
      throw new Error(`${name}: ${(e as Error).message}`);
    }
  };
  const pollIntervalMs = parseInterval(blank(env.POLL_INTERVAL) ?? defaults.POLL_INTERVAL);
  const pace = { windowMs: duration("WINDOW"), minHistoryMs: duration("MIN_HISTORY"), exitWindowMs: duration("EXIT_WINDOW") };
  // A yield goes back to the first snapshot in its window, up to one interval after it starts
  for (const [what, needs, window] of [["MIN_HISTORY", pace.minHistoryMs, pace.windowMs], ["half of EXIT_WINDOW", pace.exitWindowMs / 2, pace.exitWindowMs]] as const) {
    if (needs > window - pollIntervalMs) throw new Error(`with a poll every ${pollIntervalMs / 1000}s, a window of ${window / 1000}s never has the ${needs / 1000}s of history that ${what} asks for`);
  }
  return {
    pollIntervalMs,
    pace,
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
