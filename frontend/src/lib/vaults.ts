/**
 * The vaults the page shows: one for each strategy (yieldStrategies.md), from the most
 * careful to the least. Each is a shared pool of Ada that its manager puts into Minswap
 * liquidity (spec/vault.md). Users deposit Ada for its shares, and withdraw shares for
 * Ada, at that vault's NAV. The shares of one are nothing to another.
 *
 * Where they are on chain isn't here: the server reads it from the files that
 * `just vault setup` writes. Figures come from the chain and Porcini, not from this file.
 * The ids are Porcini's (porcini/src/strategies.ts) and the CLI's (off-chain/vault/vaults.ts).
 */

export const VAULT_IDS = ["conservative", "balanced", "aggressive"] as const;
export type VaultId = (typeof VAULT_IDS)[number];
/** The one that was there before the others: its file is vault.json, without a name. */
export const DEFAULT_VAULT: VaultId = "balanced";
export const isVaultId = (x: unknown): x is VaultId => (VAULT_IDS as readonly unknown[]).includes(x);

export interface Vault {
  id: VaultId;
  name: string;
  /** For the card's eyebrow: how it compares with the others. */
  risk: string;
  blurb: string;
  /** How it can lose Ada, in plain words. */
  risks: string;
}

export const VAULTS: readonly Vault[] = [
  {
    id: "conservative",
    name: "Conservative",
    risk: "Lower risk · Enoki V2",
    blurb:
      "Deep pools of ADA and a stablecoin only. At least a quarter of the vault stays in ADA, and it moves rarely: it judges a pool on a week of trading.",
    risks:
      "When ADA rises against the dollar, its stablecoins are worth less ADA, and so are your shares. A stablecoin can also lose its peg.",
  },
  {
    id: "balanced",
    name: "Balanced",
    risk: "Medium risk · Enoki V2",
    blurb:
      "The best fees of the last day that clearly pay for their costs, in pools that are deep enough. At least a tenth of the vault stays in ADA.",
    risks:
      "It doesn't look at what a token is. If one slides slowly while its fees look good, nothing stops the loss until the pool's yield over a week is clearly negative.",
  },
  {
    id: "aggressive",
    name: "Aggressive",
    risk: "Higher risk · Enoki V2",
    blurb:
      "Established tokens, and up to five small stakes in less trusted ones with high yields, at most 8% of the vault in each when it buys. It reacts within hours.",
    risks:
      "Less trusted tokens are the likeliest to crash or go to zero. Small stakes limit what one of them costs, but if all of them fail together, about a third of the vault is gone.",
  },
];
