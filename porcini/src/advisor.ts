// Porcini's advice for the vault, from the chain as it is now: the vault and the pools
// are read again for each one, and only the yields come from the stored snapshots.
import { createProviderClient, type ProviderClient } from "./chain.js";
import { networkOf, readConnection, whyNoConnection, type Config, type Connection, type Network } from "./config.js";
import { rowOf, type Held, type PoolRow, type Store } from "./db.js";
import { decide, settingsFor, type Decision } from "./decide.js";
import { loadDeployment, noDeployment } from "./deployment.js";
import { YEAR_MS } from "./math.js";
import { fetchPools, fetchPoolsOf } from "./pools.js";
import { poolFromRow, type Pool } from "./quote.js";
import { fmtAda } from "./scorecard.js";
import { DEFAULT_STRATEGY, STRATEGIES, type StrategyId } from "./strategies.js";
import { pricePools, valueVault, type PricedPool, type Valuation, type VaultState } from "./vault.js";
import { loadVaultRecord, NoVault, readVault, vaultCommand } from "./vault-state.js";
import { fallFrom, poolYield, type Fall, type YieldResult } from "./yield.js";

export type Advice = {
  at: string;
  network: Network;
  /** Which of the vaults, and so which strategy. */
  strategy: StrategyId;
  vault: VaultState;
  priced: Map<number, PricedPool>;
  /** Undefined if the vault can't be valued: `problem` says why. */
  worth?: Valuation;
  problem?: string;
  decision: Decision;
};

export type AdviceOptions = { strategy?: StrategyId; windowMs?: number; exitWindowMs?: number };

/** A pool's yield up to now, from the first snapshot in the window. */
export function yieldUpTo(store: Pick<Store, "poolSince">, live: PoolRow, windowMs: number): YieldResult {
  const first = store.poolSince(live.poolId, new Date(Date.parse(live.takenAt) - windowMs));
  return poolYield(first ? [first, live] : [live], windowMs);
}

/** How far each of these pools' tokens is under its high within the window, by pool id. */
export function fallsUpTo(store: Pick<Store, "pricesSince">, live: readonly PoolRow[], windowMs: number): Map<string, Fall> {
  const falls = live.flatMap((r) => {
    const fall = fallFrom(store.pricesSince(r.poolId, new Date(Date.parse(r.takenAt) - windowMs)), Number(r.reserveA) / Number(r.reserveB));
    return fall ? [[r.poolId, fall] as const] : [];
  });
  return new Map(falls);
}

/** The liquidity that the vault has in each pool, also if it's on its way out: it may come back. */
const heldBy = (v: VaultState, pools: ReadonlyMap<string, Pool>): Map<string, Held> =>
  new Map(
    v.params.pools.flatMap((p) => {
      const lp = v.datum.pending.reduce((sum, o) => sum + (o.sent[p.lpUnit] ?? 0n), v.value[p.lpUnit] ?? 0n);
      return lp > 0n ? [[p.poolId, { lp, pool: pools.get(p.poolId) }] as const] : [];
    }),
  );

export function makeAdvisor(deps: {
  config: Pick<Config, "projectDir" | "explicit" | "preprod" | "paces">;
  store: Pick<Store, "poolSince" | "pricesSince" | "recordStays">;
  connect?: (connection: Connection & { indexerUrl: string }) => Promise<Pick<ProviderClient, "getUtxos" | "getUtxosWithUnit">>;
}): (o?: AdviceOptions) => Promise<Advice> {
  const { config, store } = deps;
  const connect = deps.connect ?? createProviderClient;
  return async ({ strategy = DEFAULT_STRATEGY, windowMs = config.paces[strategy].windowMs, exitWindowMs = config.paces[strategy].exitWindowMs } = {}) => {
    const network = networkOf(config);
    const conn = readConnection(config);
    const { indexerUrl } = conn;
    if (!indexerUrl) throw new NoVault(whyNoConnection(config));
    const deployment = loadDeployment(config.projectDir, network);
    if (!deployment) throw new NoVault(noDeployment(config.projectDir, network));
    const record = loadVaultRecord(config.projectDir, network, strategy);
    const { label } = STRATEGIES[strategy];
    if (!record) throw new NoVault(`there is no ${label} vault on ${network === "preprod" ? "preprod yet (off-chain/preprod.md)" : `this devnet yet: run "${vaultCommand("setup", strategy)}"`}`);

    const client = await connect({ ...conn, indexerUrl });
    const now = new Date();
    const vault = await readVault(client, record);
    if (!vault) throw new NoVault(`the ${label} vault that is on record isn't on ${network === "devnet" ? `this chain (was the devnet reset?): run "${vaultCommand("setup", strategy)}"` : network}`);
    // Nothing is decided about pools that the vault doesn't list
    const { pools } = await (network === "devnet" ? fetchPools(client, deployment) : fetchPoolsOf(client, deployment, vault.params.pools.map((c) => c.lpUnit)));

    const rows = pools.map((p) => rowOf(p, now));
    const byId = new Map(rows.map((r) => [r.poolId, poolFromRow(r)]));
    const at = BigInt(now.getTime());
    const priced = pricePools(vault, byId, at);
    let worth: Valuation | undefined;
    let problem: string | undefined;
    try {
      worth = valueVault(vault, priced);
    } catch (e) {
      problem = `the vault can't be valued: ${(e as Error).message}`;
    }
    const settings = settingsFor({ ...config.paces[strategy], exitWindowMs }, strategy);
    const { entries, earned } = store.recordStays(record.vaultToken, heldBy(vault, byId), now, new Date(now.getTime() - Number(YEAR_MS)));
    const decision = decide(
      {
        vault,
        pools: byId,
        yields: rows.map((r) => yieldUpTo(store, r, windowMs)),
        exitYields: rows.map((r) => yieldUpTo(store, r, exitWindowMs)),
        falls: settings.maxFall === null ? undefined : fallsUpTo(store, rows, exitWindowMs),
        entries,
        earned,
        now: at,
      },
      settings,
    );
    return { at: now.toISOString(), network, strategy, vault, priced, worth, problem, decision };
  };
}

/** The vault as the API serves it. */
export function describeVault({ at, network, strategy, vault: v, priced, worth, problem }: Advice) {
  return {
    at,
    network,
    strategy,
    ref: v.ref,
    nav: worth?.nav ?? null,
    problem: problem ?? null,
    navAtLastSettle: v.datum.nav,
    totalShares: v.datum.totalShares,
    cash: v.value.lovelace ?? 0n,
    invested: worth?.invested ?? null,
    cost: v.datum.cost,
    holdings: worth?.holdings ?? null,
    lastActivity: new Date(Number(v.datum.lastActivity)).toISOString(),
    paused: v.params.paused,
    pools: v.params.pools.map((c, index) => ({
      index,
      poolId: c.poolId,
      token: c.token,
      active: c.active,
      onChain: priced.has(index),
      stalePrice: priced.get(index)?.stale ?? null,
    })),
    inFlight: v.datum.pending,
    returns: v.returns,
    userOrders: v.orders,
  };
}

/** A decision in plain text. */
export function printDecision(d: Decision): string[] {
  return [
    `${d.action}: ${d.reason}`,
    ...d.stalePrices.map((p) => `  first: publish pool ${p.pool}'s price, since ${p.why}`),
    ...d.trades.map((t) => `  ${t.type} on pool ${t.pool}: ${t.type === "zap-in" ? `${fmtAda(t.amount)} ADA` : `${t.amount} LP for ≈ ${fmtAda(t.expected)} ADA`} (${t.reason})`),
    ...d.notes.map((n) => `  note: ${n}`),
  ];
}
