// One poll run: read the connection and the deployment, fetch the pools,
// record a snapshot. Every run is recorded, including the ones that fail or
// have nothing to read, so gaps in the history can be explained.
import { createProviderClient, type ProviderClient } from "./chain.js";
import { readConnection, type Config, type Connection } from "./config.js";
import type { SnapshotRow, Store } from "./db.js";
import { deploymentPath, loadDeployment, type Deployment } from "./deployment.js";
import { fetchPools, type FetchResult } from "./pools.js";

export type SnapshotDeps = {
  config: Pick<Config, "projectDir" | "explicit">;
  store: Store;
  /** Overridable for tests. */
  readConnection?: () => Connection;
  loadDeployment?: (projectDir: string) => Deployment | undefined;
  connect?: (indexerUrl: string, yaciAdminUrl: string) => Promise<ProviderClient>;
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

    const { indexerUrl, yaciAdminUrl } = connection();
    if (!indexerUrl) {
      const msg = "INDEXER_URL is not set: the devnet is not running (just -f devnet/Justfile dev)";
      log(`${msg}; skipping this run`);
      return finish({ status: "skipped", error: msg }, started);
    }

    let deployment: Deployment | undefined;
    try {
      deployment = load(config.projectDir);
    } catch (e) {
      const msg = `cannot read the Minswap deployment: ${errorMessage(e)}`;
      log(msg);
      return finish({ status: "error", error: msg }, started);
    }
    if (!deployment) {
      const msg = `no Minswap deployment at ${deploymentPath(config.projectDir)}: run "just -f off-chain/Justfile minswap all"`;
      log(msg);
      return finish({ status: "skipped", error: msg }, started);
    }

    try {
      const key = `${indexerUrl} ${yaciAdminUrl}`;
      if (client?.key !== key) client = { key, client: await connect(indexerUrl, yaciAdminUrl) };
      const { pools, skipped } = await doFetch(client.client, deployment);
      for (const s of skipped) log(`skipped pool UTxO ${s.outRef}: ${s.reason}`);
      const row = finish({ status: "ok", pools, skippedCount: skipped.length }, started);
      log(`snapshot ${row.id}: ${pools.length} pool(s)${skipped.length ? `, ${skipped.length} skipped` : ""} in ${row.durationMs} ms`);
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
