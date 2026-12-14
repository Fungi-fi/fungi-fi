// The three strategies, one for each vault (spec/porcini.md, "Strategies"; why they are
// what they are is in yieldStrategies.md). Everything else is code that they share.
//
// A vault's id is its strategy's. Its params limit the strategy on chain, and are in
// off-chain/vault/vaults.ts: what is decided here has to fit in them.
import { DEFAULT_SETTINGS, type StrategySettings } from "./strategy.js";

const ADA = 1_000_000n;

export const STRATEGY_IDS = ["conservative", "balanced", "aggressive"] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];
/** The one that was there first: the routes and the vault.json without a name are its. */
export const DEFAULT_STRATEGY: StrategyId = "balanced";

export const isStrategyId = (x: unknown): x is StrategyId => (STRATEGY_IDS as readonly unknown[]).includes(x);

/** How long a strategy looks before it acts, as config.ts reads it. */
type Windows = { WINDOW: string; MIN_HISTORY: string; EXIT_WINDOW: string };

export type Strategy = {
  id: StrategyId;
  label: string;
  /** Without `minHistoryMs`, which is part of the pace. */
  settings: Omit<StrategySettings, "minHistoryMs">;
  pace: {
    normal: Windows;
    /** For tests with the trading simulator: minutes instead of days. Much too nervous for real pools. */
    fast: Windows;
  };
};

export const STRATEGIES: Record<StrategyId, Strategy> = {
  conservative: {
    id: "conservative",
    label: "Conservative",
    settings: {
      ...DEFAULT_SETTINGS,
      minTvlLovelace: 250_000n * ADA,
      maxPoolShareBps: 50n,
      maxVaultShareBps: 3_500n,
      cashReserveBps: 2_500n,
      horizonDays: 90,
      safetyFactor: 3,
      ilWeight: 1.5,
      maxFall: 0.2,
    },
    pace: {
      normal: { WINDOW: "7d", MIN_HISTORY: "2d", EXIT_WINDOW: "14d" },
      fast: { WINDOW: "10m", MIN_HISTORY: "6m", EXIT_WINDOW: "20m" },
    },
  },
  balanced: {
    id: "balanced",
    label: "Balanced",
    settings: DEFAULT_SETTINGS,
    pace: {
      normal: { WINDOW: "24h", MIN_HISTORY: "1h", EXIT_WINDOW: "7d" },
      fast: { WINDOW: "5m", MIN_HISTORY: "3m", EXIT_WINDOW: "10m" },
    },
  },
  aggressive: {
    id: "aggressive",
    label: "Aggressive",
    settings: {
      ...DEFAULT_SETTINGS,
      minTvlLovelace: 50_000n * ADA,
      maxPoolShareBps: 200n,
      // Of the core. A small stake has its own limit, 8%: its `max_weight` in the vault's params
      maxVaultShareBps: 2_500n,
      cashReserveBps: 1_000n,
      safetyFactor: 1.25,
      ilWeight: 0.5,
      maxFall: 0.4,
      maxEntriesPerYear: 6,
    },
    pace: {
      normal: { WINDOW: "6h", MIN_HISTORY: "1h", EXIT_WINDOW: "2d" },
      fast: { WINDOW: "4m", MIN_HISTORY: "3m", EXIT_WINDOW: "8m" },
    },
  },
};
