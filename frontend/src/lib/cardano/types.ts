/** Wire types shared by the API routes and the browser. Amounts are integer strings. */

import type { VaultId } from "../vaults";
import type { NetworkName } from "./network";

export type TxAction = "deposit" | "withdraw" | "cancel";

/** GET /api/config: what the browser needs to know about the server's network. */
export interface ConfigResponse {
  network: NetworkName;
  label: string;
  /** Cardanoscan, or null on the devnet. */
  explorer: string | null;
  /** Whether the server offers its devnet wallet (only ever on the devnet). */
  devWallet: boolean;
  /** The vaults with a record on this network (`just vault setup` wrote it). Off the devnet, the others are coming soon. */
  deployed: VaultId[];
}

export interface WalletRequest {
  /** Bech32 address of the connected wallet (change address). */
  address: string;
  /** CIP-30 `getUtxos()` result: CBOR hex of [input, output] pairs. Empty: the server asks the chain. */
  utxos: string[];
  /** "txHash#index" refs this browser spent recently, which the wallet may still list. */
  spent?: string[];
}

/** A vault, read from the chain, with Porcini's live valuation when it's running. */
export type VaultInfo =
  | { status: "missing"; message: string }
  | {
      status: "ok";
      /** Value of the vault in lovelace: Porcini's live NAV, or the one of the latest `settle`. */
      nav: string;
      navSource: "porcini" | "last-settle";
      /** Why Porcini's NAV isn't used, if it isn't. */
      navNote: string | null;
      totalShares: string;
      /** Ada held by the vault itself (not invested). */
      cash: string;
      paused: boolean;
      /** Orders of every user, waiting for `settle`. */
      waitingOrders: number;
      orderAddress: string;
    };

/** One of this user's orders, waiting at the order address for the manager's `settle`. */
export interface UserOrderView {
  /** "txHash#index" */
  ref: string;
  action: "deposit" | "withdraw";
  /** Lovelace for a deposit, shares for a withdrawal. */
  amount: string;
  /** Lovelace the manager keeps for filling it. */
  fee: string;
  /** Lovelace locked in the order, all of which comes back on a cancel. */
  lovelace: string;
}

/** A vault, and the connected wallet's place in it. */
export interface VaultView {
  info: VaultInfo;
  /** The wallet's shares of this vault. */
  shares: string;
  orders: UserOrderView[];
}

export interface SummaryResponse {
  provider: string;
  wallet: { lovelace: string; tokenCount: number; utxoCount: number };
  vaults: Record<VaultId, VaultView>;
}

export type TxParams =
  | { action: "deposit"; lovelace: string }
  | { action: "withdraw"; shares: string | "all" }
  | { action: "cancel"; refs: string[] };

/** `vault`: which one the order is for, or was placed with. */
export type BuildRequest = WalletRequest & TxParams & { vault: VaultId };

export interface BuildResponse {
  txCbor: string;
  fee: string;
}

export interface SubmitRequest {
  signedTxCbor: string;
}

export interface SubmitResponse {
  txHash: string;
}

/** POST /api/dev-wallet */
export type DevWalletRequest = { op: "info" } | { op: "sign"; txCbor: string } | { op: "topup"; ada: number };

export type DevWalletResponse =
  | { address: string; account: number }
  | { witnessSetCbor: string }
  | { ok: true };

export interface ApiError {
  error: string;
}
