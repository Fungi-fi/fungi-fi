// The three vaults (yieldStrategies.md): what each starts with. A vault's id is that of
// the strategy that Porcini runs it with (porcini/src/strategies.ts), whose own limits are
// inside these or the same. The vault's scripts enforce these, whatever Porcini decides.

export const VAULT_IDS = ["conservative", "balanced", "aggressive"] as const;
export type VaultId = (typeof VAULT_IDS)[number];
/** The one that was there first: the commands and the vault.json without a name are its. */
export const DEFAULT_VAULT: VaultId = "balanced";
export const isVaultId = (x: unknown): x is VaultId => (VAULT_IDS as readonly unknown[]).includes(x);

export type VaultPlan = {
  label: string;
  /** In percent of the NAV: the most in one pool, and the least that stays Ada. */
  maxWeight: number;
  minBuffer: number;
  /** In percent of a trade. */
  maxSlippage: number;
  /** Pools of less trusted tokens, if it may have any: each with a lower limit, and only so many. */
  stakes?: { maxWeight: number; atMost: number };
  /** The devnet's pools that it's set up with. */
  devnet: { pools: readonly string[]; stakes: readonly string[] };
};

export const VAULTS: Record<VaultId, VaultPlan> = {
  conservative: {
    label: "Conservative",
    maxWeight: 40,
    minBuffer: 25,
    maxSlippage: 1,
    // Copies of ADA/USDM and ADA/USDA
    devnet: { pools: ["TKN2", "TKN3"], stakes: [] },
  },
  balanced: {
    label: "Balanced",
    maxWeight: 50,
    minBuffer: 10,
    maxSlippage: 1,
    devnet: { pools: ["TKN0", "TKN1"], stakes: [] },
  },
  aggressive: {
    label: "Aggressive",
    maxWeight: 30,
    minBuffer: 10,
    maxSlippage: 2,
    stakes: { maxWeight: 8, atMost: 5 },
    devnet: { pools: ["TKN0", "TKN1"], stakes: ["TKN4", "TKN5", "TKN6", "TKN7", "TKN9"] },
  },
};

/** The file in `minswap/deployed/<network>/` that says where a vault is. Porcini and the web app read it too. */
export const recordName = (id: VaultId) => (id === DEFAULT_VAULT ? "vault.json" : `vault-${id}.json`);
