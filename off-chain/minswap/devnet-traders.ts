// The devnet's trader wallets (spec/devnet-traders.md): the MNEMONIC accounts
// after the deployment's, given a random share of the test tokens so automated
// trading against the devnet pools can start from varied wallets.
//
// Every devnet gets a different distribution: `traders.ts distribute` draws a
// fresh seed each time (unless one is given), and the seed, with every
// trader's holdings, goes into this chain's record:
//   deployed/devnet/traders.json    the seed and rules, the protocol wallet, every
//                                   trader's address and holdings, and the
//                                   distribution transaction; deleted with the rest
//                                   of deployed/devnet/ when the chain is wiped
// Passing a recorded seed back (`--seed`) reproduces that chain's distribution.
//
// A holding is chosen as a value in ADA and turned into token units at the
// token's price in its devnet ADA pool (the starting reserves in
// devnet-pools.json), so a trader's TKN4 and TKN8 are worth comparable amounts
// although their unit prices differ by orders of magnitude.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type { PoolConfig } from "./devnet-pools.js";
import type { TokenConfig } from "./test-tokens.js";

/** This chain's record of the distribution. */
export const TRADER_RECORD = fileURLToPath(new URL("./deployed/devnet/traders.json", import.meta.url));

/**
 * MNEMONIC accounts the devnet's genesis funds with 10 000 ADA each when
 * MNEMONIC is Yaci's default: accounts 0 to 19 (observed on the devnet; 20 on
 * hold nothing). The traders are the unused ones among them.
 */
export const GENESIS_ACCOUNTS = 20;
/** ADA a trader starts with: what genesis gives each account. */
export const TRADER_ADA = 10_000n;

export type TraderRules = {
  /** Chance that a trader holds a given token. */
  holdChance: number;
  /** A holding's value in whole ADA, drawn log-uniformly from [minAda, maxAda]. */
  minAda: number;
  maxAda: number;
};
export const DEFAULT_RULES: TraderRules = { holdChance: 0.75, minAda: 100, maxAda: 10_000 };

export type Holding = { token: number; adaValue: bigint; amount: bigint };
export type Trader = { account: number; holdings: Holding[] };
export type TraderPlan = {
  seed: string;
  rules: TraderRules;
  /** The fungi-fi protocol's wallet: the first unused account, kept empty here. */
  protocolAccount: number;
  traders: Trader[];
};

// ---------------------------------------------------------------------------
// Randomness: a fresh seed per devnet; a given seed always gives the same plan.
// ---------------------------------------------------------------------------

/** A fresh seed: 16 random hex digits from the OS. */
export const newSeed = () => randomBytes(8).toString("hex");

/** FNV-1a, 32 bits. */
export function hashSeed(s: string): number {
  let h = 0x811c9dc5;
  for (const ch of new TextEncoder().encode(s)) {
    h ^= ch;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** mulberry32: a small 32-bit generator; uniform in [0, 1). */
export function seededRandom(seed: string): () => number {
  let a = hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** Each test token's ADA pool reserves in the pool list: [lovelace, token units]. */
export function adaPoolReserves(pools: PoolConfig): Map<number, [bigint, bigint]> {
  const out = new Map<number, [bigint, bigint]>();
  for (const p of pools.pools) {
    const ada = p.sides.find((s) => s.asset === "ada");
    const tok = p.sides.find((s) => s.asset !== "ada");
    if (ada && tok && typeof tok.asset === "number") out.set(tok.asset, [ada.amount, tok.amount]);
  }
  return out;
}

/** Token units worth `ada` whole ADA at the pool's price (at least 1). */
export function unitsFor(ada: bigint, [lovelace, units]: [bigint, bigint]): bigint {
  const q = (ada * 1_000_000n * units) / lovelace;
  return q > 0n ? q : 1n;
}

/** The protocol wallet's account and the traders' with the defaults: the next account after the liquidity provider's, then the rest genesis funds. */
export function traderAccounts(tokens: TokenConfig, opts: PlanOptions = {}): { protocolAccount: number; traders: number[] } {
  const protocolAccount = opts.protocolAccount ?? tokens.holderAccount + 1;
  const end = opts.endAccount ?? GENESIS_ACCOUNTS;
  checkProtocolAccount(protocolAccount, tokens.holderAccount);
  if (protocolAccount + 1 >= end) throw new Error(`no trader accounts: the protocol wallet is account ${protocolAccount} and accounts end at ${end}`);
  return { protocolAccount, traders: Array.from({ length: end - protocolAccount - 1 }, (_, i) => protocolAccount + 1 + i) };
}

export type PlanOptions = {
  rules?: TraderRules;
  /** Defaults to the account after the liquidity provider's. */
  protocolAccount?: number;
  /** One past the last trader account; defaults to GENESIS_ACCOUNTS. */
  endAccount?: number;
};

/**
 * Every account from the one after the protocol wallet's up to endAccount
 * becomes a trader. For each trader and each token with an ADA pool (in index
 * order), two draws: whether it holds the token, and the holding's ADA value.
 * A trader that would hold nothing gets its first token, so no wallet is
 * ADA-only.
 */
export function planTraders(pools: PoolConfig, tokens: TokenConfig, seed: string, opts: PlanOptions = {}): TraderPlan {
  const rules = opts.rules ?? DEFAULT_RULES;
  checkRules(rules);
  const { protocolAccount, traders: accounts } = traderAccounts(tokens, opts);

  const reserves = adaPoolReserves(pools);
  const priced = tokens.tokens.map((t) => t.index).filter((i) => reserves.has(i)).sort((a, b) => a - b);
  if (priced.length === 0) throw new Error("no test token has an ADA pool in the pool list to price it");

  const rand = seededRandom(seed);
  const [lo, hi] = [Math.log(rules.minAda), Math.log(rules.maxAda)];
  const traders: Trader[] = [];
  for (const account of accounts) {
    const draws = priced.map((token) => {
      const holds = rand() < rules.holdChance;
      const adaValue = BigInt(Math.round(Math.exp(lo + rand() * (hi - lo))));
      return { token, holds, adaValue };
    });
    const held = draws.some((d) => d.holds) ? draws.filter((d) => d.holds) : [draws[0]!];
    traders.push({
      account,
      holdings: held.map((d) => ({ token: d.token, adaValue: d.adaValue, amount: unitsFor(d.adaValue, reserves.get(d.token)!) })),
    });
  }
  return { seed, rules, protocolAccount, traders };
}

function checkRules(r: TraderRules) {
  if (!(r.holdChance > 0 && r.holdChance <= 1)) throw new Error(`holdChance must be in (0, 1], got ${r.holdChance}`);
  if (!(Number.isInteger(r.minAda) && r.minAda >= 1 && Number.isInteger(r.maxAda) && r.maxAda >= r.minAda)) {
    throw new Error(`minAda and maxAda must be whole numbers with 1 <= minAda <= maxAda, got ${r.minAda} and ${r.maxAda}`);
  }
}

/** The deployment's accounts are never the protocol wallet (the traders follow it, so neither are they). */
function checkProtocolAccount(a: number, holderAccount: number) {
  const reserved = new Map<number, string>([
    [0, "the admin"],
    [1, "the batcher"],
    [2, "the reference-script holder"],
    [holderAccount, "the liquidity provider"],
  ]);
  if (!Number.isInteger(a) || a < 0) throw new Error(`the protocol wallet's account must be a whole number, got ${a}`);
  const r = reserved.get(a);
  if (r) throw new Error(`account ${a} is ${r}; it cannot be the protocol wallet`);
  if (a < Math.max(...reserved.keys())) throw new Error(`account ${a} is before the deployment's accounts end; the traders after it would include them`);
}

/** Units of each token the distribution hands out. */
export function distributionTotals(p: TraderPlan): Map<number, bigint> {
  const out = new Map<number, bigint>();
  for (const t of p.traders) for (const h of t.holdings) out.set(h.token, (out.get(h.token) ?? 0n) + h.amount);
  return out;
}

// ---------------------------------------------------------------------------
// This chain's record
// ---------------------------------------------------------------------------

type Stored<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };
export type TraderRecord = {
  seed: string;
  rules: TraderRules;
  /** The pool list the prices came from. */
  pricedFrom: string;
  protocol: { account: number; address: string };
  traders: { account: number; address: string; holdings: (Stored<Holding> & { label: string })[] }[];
  distribution: { txHash: string; at: string; from: { account: number; address: string } };
};

export const loadTraderRecord = (path = TRADER_RECORD): TraderRecord | undefined =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as TraderRecord) : undefined;

export function saveTraderRecord(r: TraderRecord, path = TRADER_RECORD) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(r, null, 2) + "\n");
}

/** The record of a submitted plan. */
export function traderRecord(
  plan: TraderPlan,
  label: (token: number) => string,
  addresses: { protocol: string; from: { account: number; address: string }; traders: Map<number, string> },
  txHash: string,
  at = new Date().toISOString(),
): TraderRecord {
  return {
    seed: plan.seed,
    rules: plan.rules,
    pricedFrom: "devnet-pools.json",
    protocol: { account: plan.protocolAccount, address: addresses.protocol },
    traders: plan.traders.map((t) => ({
      account: t.account,
      address: addresses.traders.get(t.account)!,
      holdings: t.holdings.map((h) => ({ token: h.token, label: label(h.token), adaValue: String(h.adaValue), amount: String(h.amount) })),
    })),
    distribution: { txHash, at, from: addresses.from },
  };
}
