"use client";

import { Address, Client, Transaction, TransactionHash, TransactionWitnessSet } from "@evolution-sdk/evolution";

import type { VaultId } from "../vaults";
import { PUBLIC_CHAINS } from "./network";
import type {
  ApiError,
  BuildRequest,
  BuildResponse,
  ConfigResponse,
  DevWalletRequest,
  SubmitResponse,
  SummaryResponse,
  TxParams,
} from "./types";

/** Raw CIP-30 API returned by `window.cardano[key].enable()`. */
export type Cip30Api = Parameters<ReturnType<typeof Client.make>["withCip30"]>[0];

interface Cip30Entry {
  name?: string;
  icon?: string;
  apiVersion?: string;
  enable: () => Promise<Cip30Api>;
  isEnabled?: () => Promise<boolean>;
}

declare global {
  interface Window {
    cardano?: Record<string, Cip30Entry | undefined>;
  }
}

/** The picker's key for the server's devnet wallet. No extension uses it. */
export const DEV_WALLET_KEY = "fungi-fi:devnet";

export interface InstalledWallet {
  key: string;
  name: string;
  icon?: string;
}

/** CIP-30 wallets injected into the page, de-duplicated by name. */
export function detectWallets(): InstalledWallet[] {
  if (typeof window === "undefined" || !window.cardano) return [];
  const seen = new Set<string>();
  const wallets: InstalledWallet[] = [];
  for (const [key, entry] of Object.entries(window.cardano)) {
    if (!entry || typeof entry.enable !== "function" || !entry.name) continue;
    const name = entry.name.trim();
    if (seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    wallets.push({ key, name, icon: entry.icon });
  }
  return wallets.sort((a, b) => a.name.localeCompare(b.name));
}

export async function isWalletEnabled(key: string): Promise<boolean> {
  if (key === DEV_WALLET_KEY) return true;
  try {
    return (await window.cardano?.[key]?.isEnabled?.()) ?? false;
  } catch {
    return false;
  }
}

/**
 * A connected wallet, whichever kind: a CIP-30 extension that signs in the browser, or
 * the devnet's wallet that the server signs with.
 */
export interface ConnectedWallet {
  key: string;
  address: string;
  /** CIP-30 `getUtxos()`: CBOR hex. Empty for the dev wallet: the server reads the chain. */
  utxos: () => Promise<string[]>;
  /** Sign an unsigned transaction; returns the witness set as CBOR hex. */
  sign: (txCbor: string) => Promise<string>;
}

export async function fetchConfig(): Promise<ConfigResponse> {
  const res = await fetch("/api/config", { cache: "no-store" });
  if (!res.ok) throw new Error(`The server didn't say which network it's on (${res.status}).`);
  return (await res.json()) as ConfigResponse;
}

export async function connectWallet(key: string, config: ConfigResponse): Promise<ConnectedWallet> {
  if (key === DEV_WALLET_KEY) return connectDevWallet();
  if (config.network === "devnet") {
    throw new Error("Browser wallets can't reach the local devnet. Use the Devnet wallet.");
  }
  const entry = window.cardano?.[key];
  if (!entry) throw new Error("That wallet isn't installed in this browser.");
  let api: Cip30Api;
  try {
    api = await entry.enable();
  } catch (e) {
    throw new Error(cip30Message(e, "The wallet declined the connection."));
  }
  const client = Client.make(PUBLIC_CHAINS[config.network]).withCip30(api);
  // address() also checks that the wallet is on the configured network.
  const address = Address.toBech32(await client.address());
  return {
    key,
    address,
    utxos: async () => {
      try {
        return [...((await api.getUtxos()) ?? [])];
      } catch {
        return [];
      }
    },
    sign: async (txCbor) => {
      try {
        return TransactionWitnessSet.toCBORHex(await client.signTx(txCbor));
      } catch (e) {
        throw new Error(cip30Message(e, "The wallet didn't sign the transaction."));
      }
    },
  };
}

async function connectDevWallet(): Promise<ConnectedWallet> {
  const dev = (body: DevWalletRequest) => post<Record<string, unknown>>("/api/dev-wallet", body);
  const { address } = (await dev({ op: "info" })) as { address: string };
  return {
    key: DEV_WALLET_KEY,
    address,
    utxos: async () => [],
    sign: async (txCbor) => ((await dev({ op: "sign", txCbor })) as { witnessSetCbor: string }).witnessSetCbor,
  };
}

/** Ask the devnet's faucet for Ada, for the dev wallet. */
export async function topUpDevWallet(ada: number): Promise<void> {
  await post("/api/dev-wallet", { op: "topup", ada } satisfies DevWalletRequest);
}

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({ error: `Request failed (${res.status})` }))) as T | ApiError;
  if (!res.ok || (data && typeof data === "object" && "error" in data)) {
    throw new Error((data as ApiError).error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

/**
 * Inputs consumed by transactions this page submitted, until they expire. The
 * page submits through the server, not the wallet, so the wallet only learns
 * those inputs are gone once it re-syncs with the chain. Until then it keeps
 * listing them, and reusing one gets the next transaction rejected.
 */
const SPENT_TTL_MS = 10 * 60_000;
const recentlySpent = new Map<string, number>();

function rememberSpent(signedTxCbor: string) {
  const expires = Date.now() + SPENT_TTL_MS;
  for (const input of Transaction.fromCBORHex(signedTxCbor).body.inputs) {
    recentlySpent.set(`${TransactionHash.toHex(input.transactionId)}#${input.index}`, expires);
  }
}

function spentRefs(): string[] {
  const now = Date.now();
  for (const [ref, expires] of recentlySpent) if (expires < now) recentlySpent.delete(ref);
  return [...recentlySpent.keys()];
}

export async function fetchSummary(wallet: ConnectedWallet): Promise<SummaryResponse> {
  return post<SummaryResponse>("/api/wallet", {
    address: wallet.address,
    utxos: await wallet.utxos(),
    spent: spentRefs(),
  });
}

export type TxStage = "building" | "signing" | "submitting";

/** Build on the server → sign in the wallet → submit through the server. */
export async function runTransaction(
  wallet: ConnectedWallet,
  vault: VaultId,
  params: TxParams,
  onStage: (stage: TxStage) => void,
): Promise<{ txHash: string; fee: string }> {
  onStage("building");
  const request = {
    ...params,
    vault,
    address: wallet.address,
    utxos: await wallet.utxos(),
    spent: spentRefs(),
  } as BuildRequest;
  const { txCbor, fee } = await post<BuildResponse>("/api/tx/build", request);

  onStage("signing");
  const witnessHex = await wallet.sign(txCbor);
  const signedTxCbor = Transaction.addVKeyWitnessesHex(txCbor, witnessHex);

  onStage("submitting");
  const { txHash } = await post<SubmitResponse>("/api/tx/submit", { signedTxCbor });
  rememberSpent(signedTxCbor);
  return { txHash, fee };
}

/** CIP-30 errors are plain objects with `code` and `info`; make them readable. */
function cip30Message(e: unknown, fallback: string): string {
  const err = e as { code?: number; info?: string; message?: string; cause?: unknown } | undefined;
  const inner = (err?.cause ?? err) as { code?: number; info?: string; message?: string } | undefined;
  if (inner?.code === 2 || inner?.code === -3) return "You declined the request in your wallet.";
  return inner?.info || inner?.message || err?.message || fallback;
}
