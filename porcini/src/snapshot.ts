// One poll run: read the connection and the deployment, fetch the pools,
// record a snapshot. Every run is recorded, including the ones that fail or
// have nothing to read, so gaps in the history can be explained.
import { createProviderClient, type ProviderClient } from "./chain.js";
import { networkOf, readConnection, whyNoConnection, type Config, type Connection } from "./config.js";
import type { SnapshotRow, Store } from "./db.js";
import { loadDeployment, noDeployment, type Deployment } from "./deployment.js";
import { assetUnit, fetchPools, type FetchResult } from "./pools.js";

export type SnapshotDeps = {
  config: Pick<Config, "projectDir" | "explicit" | "preprod" | "minPoolLovelace">;
  store: Store;
  /** Overridable for tests. */
  readConnection?: () => Connection;
  loadDeployment?: typeof loadDeployment;
  connect?: (connection: Connection & { indexerUrl: string }) => Promise<ProviderClient>;
  fetch?: (client: ProviderClient, deployment: Deployment) => Promise<FetchResult>;
  log?: (msg: string) => void;
};

export function makeSnapshotTask(deps: SnapshotDeps): () => Promise<SnapshotRow> {
  const { config, store } = deps;
  const connection = deps.readConnection ?? (() => readConnection(config));
  const load = deps.loadDeployment ?? loadDeployment;
  const connect = deps.connect ?? createProviderClient;
  const doFetch = deps.fetch ?? fetchPools;
  const log = deps.log ?? ((m: string) => console.log(`[porcini] ${m}`));

  // The client carries the devnet's slot config, which changes when the devnet
  // restarts, so it is rebuilt after any failed run or connection change.
  let client: { key: string; client: ProviderClient } | undefined;

  const finish = (row: Omit<Parameters<Store["recordSnapshot"]>[0], "takenAt" | "durationMs">, started: number) => {
    const id = store.recordSnapshot({ ...row, takenAt: new Date(started), durationMs: Date.now() - started });
    return store.snapshot(id)!;
  };

  return async () => {
    const started = Date.now();

    const conn = connection();
    const { indexerUrl, yaciAdminUrl } = conn;
    if (!indexerUrl) {
      const msg = whyNoConnection(config);
      log(`${msg}; skipping this run`);
      return finish({ status: "skipped", error: msg }, started);
    }

    let deployment: Deployment | undefined;
    try {
      deployment = load(config.projectDir, networkOf(config));
    } catch (e) {
      const msg = `cannot read the Minswap deployment: ${errorMessage(e)}`;
      log(msg);
      return finish({ status: "error", error: msg }, started);
    }
    if (!deployment) {
      const msg = noDeployment(config.projectDir, networkOf(config));
      log(msg);
      return finish({ status: "skipped", error: msg }, started);
    }

    try {
      const key = `${indexerUrl} ${yaciAdminUrl}`;
      if (client?.key !== key) client = { key, client: await connect({ ...conn, indexerUrl }) };
      const { pools: found, skipped } = await doFetch(client.client, deployment);
      const min = config.minPoolLovelace;
      const pools = min === 0n ? found : found.filter((p) => assetUnit(p.assetA) === "lovelace" && p.reserveA >= min);
      for (const s of skipped) log(`skipped pool UTxO ${s.outRef}: ${s.reason}`);
      const row = finish({ status: "ok", pools, skippedCount: skipped.length }, started);
      log(`snapshot ${row.id}: ${pools.length}${pools.length < found.length ? ` of ${found.length}` : ""} pool(s)${skipped.length ? `, ${skipped.length} skipped` : ""} in ${row.durationMs} ms`);
      return row;
    } catch (e) {
      client = undefined;
      const msg = errorMessage(e);
      log(`poll failed: ${msg}`);
      return finish({ status: "error", error: msg }, started);
    }
  };
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const cause = e.cause instanceof Error ? `: ${e.cause.message}` : "";
    return `${e.message}${cause}`;
  }
  return String(e);
}
