// Integration test against a live Yaci devnet: the Evolution SDK path
// (live genesis, Yaci Store fetch shim, Blockfrost provider) and one full
// snapshot run.
//
// Gated like off-chain/src/contract.integration.test.ts: it runs only when a
// devnet connection is configured (INDEXER_URL exported by the devnet's
// `just test`, or published to ../.env by its `just dev`) AND the indexer
// answers; otherwise it skips, so `just test` stays green with no devnet.
// Under CARDANO_INIT_REQUIRE_DEVNET a configured-but-unreachable devnet fails.
import { Address } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { makeAdvisor } from "./advisor.js";
import { createProviderClient } from "./chain.js";
import { loadConfig, readConnection } from "./config.js";
import { Store } from "./db.js";
import { loadDeployment } from "./deployment.js";
import { poolFromRow, quoteDeposit, quoteZapOut } from "./quote.js";
import { makeSnapshotTask } from "./snapshot.js";
import { NoVault } from "./vault-state.js";

const config = loadConfig({ ...process.env, POLL_INTERVAL: "1m" });
const connection = readConnection(config);
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

async function indexerAnswers(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/blocks/latest`, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

const live = !config.preprod && connection.indexerUrl !== undefined && (await indexerAnswers(connection.indexerUrl));

if (requireDevnet && connection.indexerUrl !== undefined && !live) {
  describe("Porcini on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is configured)", () => {
      throw new Error(`INDEXER_URL is ${connection.indexerUrl} but the indexer does not answer`);
    });
  });
}

// An enterprise address with an all-zero key hash (the devnet test's probe address).
const PROBE = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";

(live ? describe : describe.skip)("Porcini on a Yaci devnet", () => {
  it("queries UTxOs through Evolution SDK", { timeout: 30_000 }, async () => {
    const client = await createProviderClient({ ...connection, indexerUrl: connection.indexerUrl! });
    const utxos = await client.getUtxos(Address.fromBech32(PROBE));
    expect(Array.isArray(utxos)).toBe(true);
  });

  it("records a snapshot run", { timeout: 60_000 }, async () => {
    const store = new Store(":memory:");
    const row = await makeSnapshotTask({ config, store, log: () => {} })();
    // No deployment yet is a normal state (skipped); a deployment must read cleanly.
    if (loadDeployment(config.projectDir)) {
      expect(row.error).toBeNull();
      expect(row.status).toBe("ok");
    } else {
      expect(row.status).toBe("skipped");
      expect(row.error).toContain("no Minswap deployment");
    }
    store.close();
  });

  it("reads the vault and decides, if there is one", { timeout: 60_000 }, async () => {
    const store = new Store(":memory:");
    try {
      const a = await makeAdvisor({ config, store })();
      expect(a.worth?.nav ?? 1n).toBeGreaterThan(0n);
      expect(a.decision.reason).not.toBe("");
      // With no history, it can't want to invest
      expect(a.decision.trades.filter((t) => t.type === "zap-in")).toEqual([]);
    } catch (e) {
      if (!(e instanceof NoVault)) throw e;
    } finally {
      store.close();
    }
  });

  it("quotes a 100 ADA deposit and its zap-out on every live ADA pool", { timeout: 60_000 }, async () => {
    const store = new Store(":memory:");
    await makeSnapshotTask({ config, store, log: () => {} })();
    for (const row of store.latestPools().pools.filter((p) => p.assetA === "lovelace")) {
      const pool = poolFromRow(row);
      const dep = quoteDeposit(pool, 100_000_000n, 0n);
      expect(dep.expectedLp).toBeGreaterThan(0n);
      expect(quoteZapOut(pool, false, dep.expectedLp).expectedOut).toBeLessThan(100_000_000n);
    }
    store.close();
  });
});
