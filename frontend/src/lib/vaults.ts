/**
 * Vault catalogue, shared by the browser and the server.
 *
 * Each vault is a per-user native-script address that only the owner's key can
 * spend from (see deriveVault in lib/cardano/server.ts). `salt` makes each
 * vault's script, and so its address, distinct. Never change a vault's salt
 * once people have deposited, or their funds will no longer show under it.
 *
 * `risk`, `apy` and `tvlAda` are display figures set here. Nothing on-chain
 * produces yield or tracks TVL for these vaults; replace them with real data
 * before showing this to anyone who might deposit expecting a return.
 */

export type RiskLevel = "Low" | "Medium" | "High";

export interface Vault {
  id: string;
  name: string;
  /** Mushroom the vault is named after, for the card's eyebrow. */
  species: string;
  blurb: string;
  salt: number;
  risk: RiskLevel;
  /** Annual percentage yield, e.g. 3.2 for 3.2%. */
  apy: number;
  /** Total value locked, in ADA. */
  tvlAda: number;
}

export const VAULTS: readonly Vault[] = [
  {
    id: "chanterelle",
    name: "Chanterelle Cellar",
    species: "Cantharellus cibarius",
    blurb: "Slow, steady growth. Withdraw any time.",
    salt: 0,
    risk: "Low",
    apy: 3.2,
    tvlAda: 1_240_000,
  },
  {
    id: "morel",
    name: "Morel Reserve",
    species: "Morchella esculenta",
    blurb: "Balanced returns for patient foragers.",
    salt: 1,
    risk: "Medium",
    apy: 7.8,
    tvlAda: 486_000,
  },
  {
    id: "amanita",
    name: "Amanita Grove",
    species: "Amanita muscaria",
    blurb: "Bright and tempting. Handle with care.",
    salt: 2,
    risk: "High",
    apy: 18.5,
    tvlAda: 92_000,
  },
];

export const findVault = (id: string): Vault | undefined => VAULTS.find((v) => v.id === id);
