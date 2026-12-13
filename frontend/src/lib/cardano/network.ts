import { mainnet, preprod, preview, type Chain } from "@evolution-sdk/evolution";

/** `devnet` is fungi-fi's local Yaci DevKit chain, chosen when INDEXER_URL is set (see env.ts). */
export type NetworkName = "devnet" | "preprod" | "preview" | "mainnet";

/**
 * Chains a browser wallet can be on. The devnet has no entry: no CIP-30 wallet reaches
 * it, so there the page uses the server's dev wallet, and the server builds its own
 * chain from the devnet's genesis.
 */
export const PUBLIC_CHAINS: Record<Exclude<NetworkName, "devnet">, Chain> = { preprod, preview, mainnet };

export const NETWORK_LABEL: Record<NetworkName, string> = {
  devnet: "Local devnet",
  preprod: "Preprod testnet",
  preview: "Preview testnet",
  mainnet: "Mainnet",
};

/** Cardanoscan for the public networks. The devnet has no explorer. */
export function explorerBase(network: NetworkName): string | null {
  if (network === "devnet") return null;
  return network === "mainnet" ? "https://cardanoscan.io" : `https://${network}.cardanoscan.io`;
}

export const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet/";

export const LOVELACE_PER_ADA = 1_000_000n;
