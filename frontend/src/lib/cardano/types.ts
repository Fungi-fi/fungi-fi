/** Wire types shared by the API routes and the browser. Amounts are lovelace strings. */

export type TxAction = "send" | "deposit" | "withdraw";

export interface WalletRequest {
  /** Bech32 address of the connected wallet (change address). */
  address: string;
  /** CIP-30 `getUtxos()` result: CBOR hex of [input, output] pairs. */
  utxos: string[];
  /** "txHash#index" refs this browser spent recently, which the wallet may still list. */
  spent?: string[];
}

export interface VaultPosition {
  id: string;
  /** This user's deposit address for the vault. */
  address: string;
  lovelace: string;
  tokenCount: number;
  utxoCount: number;
}

export interface SummaryResponse {
  wallet: { lovelace: string; tokenCount: number; utxoCount: number };
  vaults: VaultPosition[];
  provider: string;
}

export type TxParams =
  | { action: "send"; recipient: string; lovelace: string }
  | { action: "deposit"; vaultId: string; lovelace: string }
  | { action: "withdraw"; vaultId: string; lovelace: string | "all" };

export type BuildRequest = WalletRequest & TxParams;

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

export interface ApiError {
  error: string;
}
