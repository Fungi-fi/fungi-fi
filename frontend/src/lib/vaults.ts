/**
 * The vaults the page shows. There is one: fungi-fi's vault (spec/vault.md), a shared
 * pool of Ada that its manager puts into Minswap liquidity. Users deposit Ada for
 * shares, and withdraw shares for Ada, at the vault's NAV.
 *
 * Where it is on chain isn't here: the server reads it from the vault.json that
 * `just vault setup` writes. Figures come from the chain and Porcini, not from this file.
 */

export interface Vault {
  id: string;
  name: string;
  /** Mushroom the vault is named after, for the card's eyebrow. */
  species: string;
  blurb: string;
}

export const VAULTS: readonly Vault[] = [
  {
    id: "fungi-fi",
    name: "FungiFi Vault",
    species: "Minswap liquidity · Bonsai v2",
    blurb:
      "Your Ada joins a shared vault whose manager earns Minswap LP fees with it. Deposits and withdrawals are orders: the manager fills them at the vault's value at its next settle.",
  },
];
