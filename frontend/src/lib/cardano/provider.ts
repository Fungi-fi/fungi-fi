import "server-only";

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Client, type Chain } from "@evolution-sdk/evolution";

import { connection, sharedEnv, type Connection } from "./env";
import { PUBLIC_CHAINS } from "./network";

/**
 * The server's chain client: it reads and submits, and never holds the user's keys.
 *
 *   devnet   Yaci DevKit's Blockfrost-compatible API, on a chain built from its genesis
 *   public   Blockfrost when BLOCKFROST_PROJECT_ID is set, otherwise the public Koios API
 *
 * The devnet's chain changes when it is reset, so the client is made again after a minute,
 * or as soon as the connection in `.env` changes.
 */
export interface Provider {
  client: Client.ReadClient;
  name: string;
  conn: Connection;
}

const KOIOS_URL: Record<keyof typeof PUBLIC_CHAINS, string> = {
  mainnet: "https://api.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
};

const TTL_MS = 60_000;
let cached: { key: string; at: number; provider: Promise<Provider> } | undefined;

export function getProvider(): Promise<Provider> {
  const conn = connection();
  const key = JSON.stringify(conn);
  if (cached && cached.key === key && Date.now() - cached.at < TTL_MS) return cached.provider;
  const provider = makeProvider(conn);
  cached = { key, at: Date.now(), provider };
  // Don't keep a failure: the devnet may just not be up yet.
  provider.catch(() => {
    if (cached?.provider === provider) cached = undefined;
  });
  return provider;
}

async function makeProvider(conn: Connection): Promise<Provider> {
  if (conn.yaci) {
    installYaciStoreFetchShim();
    const chain = await fetchYaciChain(conn.yaci.adminUrl);
    return {
      conn,
      name: "Yaci DevKit",
      // Yaci's Blockfrost-compatible API ignores the project id.
      client: Client.make(chain).withBlockfrost({ baseUrl: conn.yaci.indexerUrl, projectId: "yaci-devnet" }),
    };
  }
  const network = conn.network as keyof typeof PUBLIC_CHAINS;
  const chain = PUBLIC_CHAINS[network];
  const projectId = process.env.BLOCKFROST_PROJECT_ID;
  if (projectId) {
    return {
      conn,
      name: "Blockfrost",
      client: Client.make(chain).withBlockfrost({ baseUrl: `https://cardano-${network}.blockfrost.io/api/v0`, projectId }),
    };
  }
  return {
    conn,
    name: "Koios",
    client: Client.make(chain).withKoios({
      baseUrl: process.env.KOIOS_URL ?? KOIOS_URL[network],
      token: process.env.KOIOS_TOKEN || undefined,
    }),
  };
}

// ── Devnet: chain, faucet, and the fixes Yaci Store needs ────────────────────
// Ported from off-chain/src/node.ts (fetchYaciChain, topupOnDevnet,
// installYaciStoreFetchShim). Components share no code (AGENTS.md rule 5):
// keep these in step with it.

/** The devnet's chain, from its live shelley genesis: its slot times change with every reset. */
async function fetchYaciChain(adminUrl: string): Promise<Chain> {
  const res = await fetch(`${adminUrl}/local-cluster/api/admin/devnet/genesis/shelley`, { cache: "no-store" });
  if (!res.ok) throw new Error(`Fetching the devnet's genesis failed: HTTP ${res.status}`);
  const g = (await res.json()) as { systemStart: string; slotLength: number; networkMagic: number; epochLength: number };
  return {
    id: 0,
    name: "Yaci DevKit",
    networkMagic: g.networkMagic,
    epochLength: g.epochLength,
    slotConfig: {
      zeroTime: BigInt(new Date(g.systemStart).getTime()),
      zeroSlot: 0n,
      slotLength: g.slotLength * 1000,
    },
  };
}

/** Fund an address from the devnet's faucet. `ada` is in Ada. */
export async function topupOnDevnet(conn: Connection, address: string, ada: number): Promise<void> {
  if (!conn.yaci) throw new Error("The faucet is only on the devnet.");
  const res = await fetch(`${conn.yaci.adminUrl}/local-cluster/api/addresses/topup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ address, adaAmount: ada }),
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`The devnet's faucet refused: HTTP ${res.status}`);
}

/**
 * Yaci Store's Blockfrost API differs from Blockfrost's in a few fields, which the SDK's
 * schemas refuse. This rewrites those responses only. See off-chain/src/node.ts for why
 * each one is needed.
 */
function installYaciStoreFetchShim(): void {
  const originalFetch = globalThis.fetch;
  if ((originalFetch as { __yaciShimInstalled?: boolean }).__yaciShimInstalled) return;

  const shimmed: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const response = await originalFetch(input, init);
    if (!response.ok) return response;

    let body: unknown;
    if (url.includes("/utils/txs/evaluate")) {
      body = await response.json();
      const result = (body as { result?: { EvaluationResult?: Record<string, unknown> } }).result;
      const ev = result?.EvaluationResult;
      if (ev && typeof ev === "object") {
        const v5: Record<string, string> = { withdraw: "withdrawal", publish: "certificate" };
        result.EvaluationResult = Object.fromEntries(
          Object.entries(ev).map(([k, v]) => {
            const [tag, index] = k.split(":");
            return [tag !== undefined && v5[tag] ? `${v5[tag]}:${index}` : k, v];
          }),
        );
      }
    } else if (url.includes("/epochs/latest/parameters")) {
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
    } else if (/\/txs\/[^/]+\/utxos/.test(url)) {
      body = await response.json();
      const outputs = (body as { outputs?: unknown }).outputs;
      if (Array.isArray(outputs)) {
        for (const o of outputs as Array<Record<string, unknown>>) {
          if (typeof o.collateral !== "boolean") o.collateral = false;
          if (o.consumed_by_tx === undefined) o.consumed_by_tx = null;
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
  };

  (shimmed as { __yaciShimInstalled?: boolean }).__yaciShimInstalled = true;
  globalThis.fetch = shimmed;
}

// ── The dev wallet (devnet only) ─────────────────────────────────────────────

/** The account `just vault deposit` uses: a user, not the manager (4) or the batcher (1). */
const DEFAULT_DEV_ACCOUNT = 5;

/**
 * The recovery phrase of the devnet's throwaway wallet: DEV_MNEMONIC, else off-chain's
 * MNEMONIC (its gitignored .env.local), so the page acts as the same user as the CLI.
 */
function devMnemonic(projectDir: string): string {
  const own = (process.env.DEV_MNEMONIC ?? "").trim();
  if (own) return own;
  const offChain = resolve(/*turbopackIgnore: true*/ projectDir, "off-chain/.env.local");
  if (existsSync(offChain)) {
    const m = /^\s*MNEMONIC\s*=\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(readFileSync(offChain, "utf-8"));
    if (m) return m[1]!.trim();
  }
  return (sharedEnv()("MNEMONIC") || "").trim();
}

export function devAccount(): number {
  const n = Number(process.env.DEV_ACCOUNT ?? DEFAULT_DEV_ACCOUNT);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_DEV_ACCOUNT;
}

/** Whether the dev wallet can be offered: the devnet, and a phrase to sign with. */
export function devWalletAvailable(conn: Connection = connection()): boolean {
  return conn.network === "devnet" && devMnemonic(conn.projectDir) !== "";
}

/**
 * The dev wallet's signing client. Refuses anywhere but the devnet: its phrase is a
 * shared test phrase, and it must never sign for a public network.
 */
export async function devWallet() {
  const provider = await getProvider();
  if (provider.conn.network !== "devnet") throw new DevWalletUnavailable("The dev wallet only exists on the local devnet.");
  const mnemonic = devMnemonic(provider.conn.projectDir);
  if (!mnemonic) {
    throw new DevWalletUnavailable("Set DEV_MNEMONIC in frontend/.env.local, or MNEMONIC in off-chain/.env.local.");
  }
  return { provider, wallet: provider.client.withSeed({ mnemonic, accountIndex: devAccount() }) };
}

export class DevWalletUnavailable extends Error {}
