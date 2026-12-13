// Reaching the devnet or preprod with Evolution SDK.
//
// Ported from off-chain/src/node.ts (fetchYaciChain, installYaciStoreFetchShim,
// createProviderClient): components talk through .env and files, never by
// importing each other (AGENTS.md golden rule 5).
import { type Chain, Client, preprod } from "@evolution-sdk/evolution";

import type { Connection } from "./config.js";

/**
 * Build an Evolution SDK `Chain` from Yaci DevKit's live shelley genesis, so
 * slot timing and network magic match the running devnet (it resets whenever
 * the cluster restarts).
 */
export async function fetchYaciChain(adminUrl: string): Promise<Chain> {
  const res = await fetch(`${adminUrl}/local-cluster/api/admin/devnet/genesis/shelley`);
  if (!res.ok) throw new Error(`fetching devnet genesis from ${adminUrl} failed: HTTP ${res.status}`);
  const shelley = (await res.json()) as {
    systemStart: string;
    slotLength: number;
    networkMagic: number;
    epochLength: number;
  };
  return {
    id: 0, // Yaci DevKit is a testnet
    name: "Yaci DevKit",
    networkMagic: shelley.networkMagic,
    epochLength: shelley.epochLength,
    slotConfig: {
      zeroTime: BigInt(new Date(shelley.systemStart).getTime()),
      zeroSlot: 0n,
      slotLength: shelley.slotLength * 1000, // seconds → milliseconds
    },
  };
}

/**
 * Install a global `fetch` shim that normalises the Yaci Store responses that
 * diverge from upstream Blockfrost, so they parse against Evolution SDK's
 * schemas. Idempotent; every other request passes through untouched.
 *
 *   - `/epochs/latest/parameters`: `drep_deposit` / `gov_action_deposit` are
 *     numbers; the SDK expects strings.
 *   - `/addresses/{addr}/utxos`: the SDK requires `tx_index` and `block`; Yaci
 *     Store emits `output_index` / `block_number`.
 */
export function installYaciStoreFetchShim(): void {
  const originalFetch = globalThis.fetch;
  if ((originalFetch as { __yaciShimInstalled?: boolean }).__yaciShimInstalled) return;

  const shimmed = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = await originalFetch(input, init);
    if (!response.ok) return response;

    let body: unknown;
    if (url.includes("/epochs/latest/parameters")) {
      body = await response.json();
      const params = body as Record<string, unknown>;
      for (const k of ["drep_deposit", "gov_action_deposit"] as const) {
        if (typeof params[k] === "number") params[k] = String(params[k]);
      }
    } else if (/\/addresses\/[^/]+\/utxos/.test(url)) {
      body = await response.json();
      if (Array.isArray(body)) {
        for (const u of body as Array<Record<string, unknown>>) {
          if (u.tx_index === undefined && typeof u.output_index === "number") u.tx_index = u.output_index;
          if (typeof u.block !== "string") {
            u.block =
              typeof u.block_hash === "string"
                ? u.block_hash
                : typeof u.block_number === "number"
                  ? String(u.block_number)
                  : "";
          }
        }
      }
    } else {
      return response;
    }

    return new Response(JSON.stringify(body), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;

  (shimmed as { __yaciShimInstalled?: boolean }).__yaciShimInstalled = true;
  globalThis.fetch = shimmed;
}

/** A provider-only client: reads the chain, no wallet. */
export async function createProviderClient({ indexerUrl, yaciAdminUrl, projectId }: Connection & { indexerUrl: string }) {
  if (projectId) return Client.make(preprod).withBlockfrost({ baseUrl: indexerUrl, projectId });
  installYaciStoreFetchShim();
  const chain = await fetchYaciChain(yaciAdminUrl);
  return Client.make(chain).withBlockfrost({
    baseUrl: indexerUrl,
    projectId: "yaci-devnet", // Yaci's Blockfrost-compatible API ignores it
  });
}

export type ProviderClient = Awaited<ReturnType<typeof createProviderClient>>;
