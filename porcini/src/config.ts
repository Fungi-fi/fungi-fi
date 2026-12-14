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
//
// With INDEXER_URL blank and CARDANO_NETWORK=preprod when it starts, Porcini is on preprod
// until it stops, through blockfrost.io (BLOCKFROST_PROJECT_ID) or Demeter
// (DEMETER_API_KEY). Keys are never read from the shared .env: it's committed.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { config as loadDotenv, parse as parseDotenv } from "dotenv";

import { STRATEGIES, STRATEGY_IDS, type StrategyId } from "./strategies.js";
import { parseWindow } from "./yield.js";

/** Polls closer together than this would just hammer the indexer. */
export const MIN_POLL_INTERVAL_MS = 10_000;
export const DEFAULT_YACI_ADMIN_URL = "http://localhost:10000";

export type Connection = {
  /** Blockfrost-compatible API of the devnet indexer, no trailing slash. Undefined: devnet not running. */
  indexerUrl?: string;
  /** Yaci DevKit admin API (genesis for slot config). */
  yaciAdminUrl: string;
  /** Set on preprod: the key of its API. A secret. */
  projectId?: string;
};

export type Network = "devnet" | "preprod";
/** The connection to preprod. Without a key there is none yet, and runs are skipped. */
export type Preprod = { indexerUrl: string; projectId: string } | { missing: string };

/** How long Porcini looks before it acts. Real pools are judged on days; a test on the devnet can't wait for that. */
export type Pace = {
  /** A pool is entered on its yield over this… */
  windowMs: number;
  /** …once this much of it is known. */
  minHistoryMs: number;
  /** A position is left on its yield over this, once half of it is known. */
  exitWindowMs: number;
  /** A position is only left by choice once its fees have paid for the orders. */
  earnFirst: boolean;
};

/** The time between polls by `PACE`. The rest of a pace is each strategy's own (strategies.ts). */
const POLL_INTERVALS = { normal: "5m", fast: "1m" } as const;
type PaceName = keyof typeof POLL_INTERVALS;
/** At the fast pace, minutes of noise would otherwise move a position back and forth. */
const EARN_FIRST = { normal: false, fast: true } as const;

export type Config = {
  pollIntervalMs: number;
  /** By strategy. WINDOW, MIN_HISTORY, EXIT_WINDOW and EARN_FIRST change those of all three. */
  paces: Record<StrategyId, Pace>;
  port: number;
  /** The address to listen on. The keeper acts on what is served, and nothing here asks who is there. */
  host: string;
  /** The fungi-fi project root. */
  projectDir: string;
  dbPath: string;
  /** Connection as given explicitly in the environment; these win over the shared .env. */
  explicit: { indexerUrl?: string; yaciAdminUrl?: string };
  /** Porcini is on preprod, and not on the devnet. */
  preprod?: Preprod;
  /** Only ADA pools with this much lovelace a side are stored. 0: every pool. */
  minPoolLovelace: bigint;
};
export const networkOf = (config: Pick<Config, "preprod">): Network => (config.preprod ? "preprod" : "devnet");

/**
 * Preprod has some 500 pools, and nearly all are too small to use. This is half of what the
 * strategy asks for (strategy.ts, `minTvlLovelace`), so that a pool has a history by then.
 */
const PREPROD_MIN_POOL_ADA = "10000";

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

/** Preprod, if that's where this starts: no devnet is named, and CARDANO_NETWORK says so. */
function preprodOf(env: Record<string, string | undefined>, projectDir: string): Preprod | undefined {
  const shared = readShared(projectDir);
  // INDEXER_URL= in the environment means no devnet, whatever the shared .env has
  if (blank(env.INDEXER_URL ?? shared.INDEXER_URL)) return undefined;
  if (blank(env.CARDANO_NETWORK ?? shared.CARDANO_NETWORK) !== "preprod") return undefined;
  const blockfrost = blank(env.BLOCKFROST_PROJECT_ID);
  if (blockfrost) {
    if (!blockfrost.startsWith("preprod")) return { missing: "BLOCKFROST_PROJECT_ID is for another network than preprod" };
    return { indexerUrl: "https://cardano-preprod.blockfrost.io/api/v0", projectId: blockfrost };
  }
  const demeter = blank(env.DEMETER_API_KEY);
  if (demeter) return { indexerUrl: "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0", projectId: demeter };
  return { missing: "preprod needs BLOCKFROST_PROJECT_ID or DEMETER_API_KEY, in the environment or porcini/.env" };
}

function build(env: Record<string, string | undefined>): Config {
  const port = Number(blank(env.PORT) ?? 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`PORT "${env.PORT}" is not a valid port`);
  const projectDir = resolve(blank(env.FUNGI_FI_DIR) ?? "..");
  const preprod = preprodOf(env, projectDir);
  // `just dev` and `just report` set the second, for the devnet
  const named = blank(env.PACE) ?? (preprod ? undefined : blank(env.DEFAULT_PACE)) ?? "normal";
  if (!Object.hasOwn(POLL_INTERVALS, named)) throw new Error(`PACE "${named}" is unknown: use ${Object.keys(POLL_INTERVALS).join(" or ")}`);
  const pollIntervalMs = parseInterval(blank(env.POLL_INTERVAL) ?? POLL_INTERVALS[named as PaceName]);
  const earn = blank(env.EARN_FIRST);
  if (earn !== undefined && earn !== "true" && earn !== "false") throw new Error(`EARN_FIRST "${earn}" is neither true nor false`);
  const earnFirst = earn === undefined ? EARN_FIRST[named as PaceName] : earn === "true";
  const paceOf = (id: StrategyId): Pace => {
    const defaults = STRATEGIES[id].pace[named as PaceName];
    const duration = (name: keyof typeof defaults) => {
      try {
        return parseWindow(blank(env[name]) ?? defaults[name]);
      } catch (e) {
        throw new Error(`${name}: ${(e as Error).message}`);
      }
    };
    const pace = { windowMs: duration("WINDOW"), minHistoryMs: duration("MIN_HISTORY"), exitWindowMs: duration("EXIT_WINDOW"), earnFirst };
    // A yield goes back to the first snapshot in its window, up to one interval after it starts
    for (const [what, needs, window] of [["MIN_HISTORY", pace.minHistoryMs, pace.windowMs], ["half of EXIT_WINDOW", pace.exitWindowMs / 2, pace.exitWindowMs]] as const) {
      if (needs > window - pollIntervalMs) throw new Error(`with a poll every ${pollIntervalMs / 1000}s, a window of ${window / 1000}s never has the ${needs / 1000}s of history that ${what} asks for (the ${id} strategy)`);
    }
    return pace;
  };
  const paces = Object.fromEntries(STRATEGY_IDS.map((id) => [id, paceOf(id)])) as Config["paces"];
  const minPool = blank(env.MIN_POOL_ADA) ?? (preprod ? PREPROD_MIN_POOL_ADA : "0");
  if (!/^\d+$/.test(minPool)) throw new Error(`MIN_POOL_ADA "${minPool}" is not a whole number of ADA`);
  return {
    pollIntervalMs,
    paces,
    port,
    host: blank(env.LISTEN_HOST) ?? "127.0.0.1",
    projectDir,
    // One for each network: a history that mixes them would be nonsense
    dbPath: blank(env.DB_PATH) ?? (preprod ? "./porcini-preprod.sqlite" : "./porcini.sqlite"),
    explicit: { indexerUrl: noSlash(blank(env.INDEXER_URL)), yaciAdminUrl: noSlash(blank(env.YACI_ADMIN_URL)) },
    ...(preprod && { preprod }),
    minPoolLovelace: BigInt(minPool) * 1_000_000n,
  };
}

/** The shared .env's path. */
export const sharedEnvPath = (config: Pick<Config, "projectDir">) => resolve(config.projectDir, ".env");

function readShared(projectDir: string): Record<string, string> {
  const path = sharedEnvPath({ projectDir });
  return existsSync(path) ? parseDotenv(readFileSync(path)) : {};
}

/** Why there is no connection, for who has to fix it. */
export const whyNoConnection = (config: Pick<Config, "preprod">) =>
  config.preprod && "missing" in config.preprod ? config.preprod.missing : "INDEXER_URL is not set: the devnet is not running (just -f devnet/Justfile dev)";

/** The chain connection right now: preprod's, or explicit env, else the shared .env as it is on disk. */
export function readConnection(config: Pick<Config, "projectDir" | "explicit" | "preprod">): Connection {
  if (config.preprod) return { yaciAdminUrl: DEFAULT_YACI_ADMIN_URL, ...("missing" in config.preprod ? {} : config.preprod) };
  const shared = readShared(config.projectDir);
  return {
    indexerUrl: config.explicit.indexerUrl ?? noSlash(blank(shared.INDEXER_URL)),
    yaciAdminUrl: config.explicit.yaciAdminUrl ?? noSlash(blank(shared.YACI_ADMIN_URL)) ?? DEFAULT_YACI_ADMIN_URL,
  };
}
