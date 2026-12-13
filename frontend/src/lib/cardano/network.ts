import { mainnet, preprod, preview, type Chain } from "@evolution-sdk/evolution";

export type NetworkName = "preprod" | "preview" | "mainnet";

const CHAINS: Record<NetworkName, Chain> = { preprod, preview, mainnet };

function resolveNetwork(): NetworkName {
  const raw = (process.env.NEXT_PUBLIC_CARDANO_NETWORK ?? "preprod").toLowerCase();
  return raw === "mainnet" || raw === "preview" ? raw : "preprod";
}

/** Network shared by the browser and the server (set NEXT_PUBLIC_CARDANO_NETWORK). */
export const NETWORK: NetworkName = resolveNetwork();
export const CHAIN: Chain = CHAINS[NETWORK];

export const NETWORK_LABEL: Record<NetworkName, string> = {
  preprod: "Preprod testnet",
  preview: "Preview testnet",
  mainnet: "Mainnet",
};

export const EXPLORER_BASE =
  NETWORK === "mainnet" ? "https://cardanoscan.io" : `https://${NETWORK}.cardanoscan.io`;

export const explorerTx = (hash: string) => `${EXPLORER_BASE}/transaction/${hash}`;
export const explorerAddress = (address: string) => `${EXPLORER_BASE}/address/${address}`;

export const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet/";

export const LOVELACE_PER_ADA = 1_000_000n;
