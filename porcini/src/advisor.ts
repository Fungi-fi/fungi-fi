// Porcini's advice for the vault, from the chain as it is now: the vault and the pools
// are read again for each one, and only the yields come from the stored snapshots.
import { createProviderClient, type ProviderClient } from "./chain.js";
import { readConnection, type Config } from "./config.js";
import { rowOf, type PoolRow, type Store } from "./db.js";
import { decide, DEFAULT_DECISION_SETTINGS, type Decision } from "./decide.js";
import { deploymentPath, loadDeployment } from "./deployment.js";
import { fetchPools } from "./pools.js";
import { poolFromRow } from "./quote.js";
import { fmtAda } from "./scorecard.js";
import { pricePools, valueVault, type PricedPool, type Valuation, type VaultState } from "./vault.js";
import { loadVaultRecord, NoVault, readVault } from "./vault-state.js";
import { DEFAULT_WINDOW_MS, poolYield, type YieldResult } from "./yield.js";

export type Advice = {
  at: string;
  vault: VaultState;
  priced: Map<number, PricedPool>;
  /** Undefined if the vault can't be valued: `problem` says why. */
  worth?: Valuation;
  problem?: string;
  decision: Decision;
};

export type AdviceOptions = { windowMs?: number; exitWindowMs?: number };

/** A pool's yield up to now, from the first snapshot in the window. */
export function yieldUpTo(store: Pick<Store, "poolSince">, live: PoolRow, windowMs: number): YieldResult {
  const first = store.poolSince(live.poolId, new Date(Date.parse(live.takenAt) - windowMs));
  return poolYield(first ? [first, live] : [live], windowMs);
}

export function makeAdvisor(deps: {
  config: Pick<Config, "projectDir" | "explicit">;
  store: Pick<Store, "poolSince">;
  connect?: (indexerUrl: string, yaciAdminUrl: string) => Promise<Pick<ProviderClient, "getUtxos">>;
}): (o?: AdviceOptions) => Promise<Advice> {
  const { config, store } = deps;
  const connect = deps.connect ?? createProviderClient;
  return async ({ windowMs = DEFAULT_WINDOW_MS, exitWindowMs = DEFAULT_DECISION_SETTINGS.exitWindowMs } = {}) => {
    const { indexerUrl, yaciAdminUrl } = readConnection(config);
    if (!indexerUrl) throw new NoVault("INDEXER_URL is not set: the devnet is not running (just -f devnet/Justfile dev)");
    const deployment = loadDeployment(config.projectDir);
    if (!deployment) throw new NoVault(`no Minswap deployment at ${deploymentPath(config.projectDir)}: run "just -f off-chain/Justfile minswap all"`);
    const record = loadVaultRecord(config.projectDir);
    if (!record) throw new NoVault('there is no vault on this devnet yet: run "just -f off-chain/Justfile vault setup"');

    const client = await connect(indexerUrl, yaciAdminUrl);
    const now = new Date();
    const [{ pools }, vault] = await Promise.all([fetchPools(client as ProviderClient, deployment), readVault(client, record)]);
    if (!vault) throw new NoVault("the vault of vault.json isn't on this chain (was the devnet reset?): run \"just -f off-chain/Justfile vault setup\"");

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
    const decision = decide(
      {
        vault,
        pools: byId,
        yields: rows.map((r) => yieldUpTo(store, r, windowMs)),
        exitYields: rows.map((r) => yieldUpTo(store, r, exitWindowMs)),
        now: at,
      },
      { ...DEFAULT_DECISION_SETTINGS, exitWindowMs },
    );
    return { at: now.toISOString(), vault, priced, worth, problem, decision };
  };
}

/** The vault as the API serves it. */
export function describeVault({ at, vault: v, priced, worth, problem }: Advice) {
  return {
    at,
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
