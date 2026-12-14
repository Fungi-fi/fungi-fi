// What a vault starts with. These are for the devnet: short times, so that a run can go
// through all of them, and fungi-fi's own prices. The admin can change any of it.
import { Address } from "@evolution-sdk/evolution";

import type { Asset } from "../minswap/data.js";
import { ADA, lpAssetName } from "../minswap/pool.js";
import type { MinswapDeployment } from "../minswap/scripts.js";
import { plutusAddressOf } from "../minswap/txs.js";
import type { ParamsDatum, Rational } from "./data.js";
import type { VaultScripts } from "./scripts.js";
import { vaultIdentity } from "./txs.js";
import { DEFAULT_VAULT, VAULTS, type VaultId } from "./vaults.js";

export const percent = (n: number): Rational => ({ num: BigInt(n), den: 100n });
const MINUTE = 60_000n;

/** `max_pools` in validators/enoki/params.ak: valuing each one costs. */
export const MAX_POOLS = 10;

/** How a pool is listed in the params. `maxWeight`: the most of the NAV that can be in it. */
export const poolConfig = (d: MinswapDeployment, assetB: Asset, oracleFeed: Asset, maxWeight: Rational): ParamsDatum["pools"][number] => ({
  poolNft: d.assets.poolAuthen,
  lpAsset: { policyId: d.hashes.authenPolicyId, tokenName: lpAssetName(ADA, assetB) },
  assetB,
  oracleFeed,
  orderAddress: plutusAddressOf(Address.fromBech32(d.addresses.order)),
  maxWeight,
  active: true,
});

export function defaultParams(p: {
  scripts: VaultScripts;
  d: MinswapDeployment;
  treasury: Address.Address;
  /** The token of each Ada pool. Its position is the pool's index. */
  pools: readonly Asset[];
  /** Tokens of small stakes: they come after the others, with a lower limit. */
  stakes?: readonly Asset[];
  vault?: VaultId;
}): ParamsDatum {
  const plan = VAULTS[p.vault ?? DEFAULT_VAULT];
  const stakes = p.stakes ?? [];
  if (p.pools.length + stakes.length > MAX_POOLS) throw new Error(`at most ${MAX_POOLS} pools`);
  if (stakes.length > (plan.stakes?.atMost ?? 0)) throw new Error(`the ${plan.label} vault can have ${plan.stakes?.atMost ?? 0} small stakes`);
  return {
    ...vaultIdentity(p.scripts),
    treasury: plutusAddressOf(p.treasury),
    perfFee: percent(10),
    pools: [...p.pools, ...stakes].map((assetB, index) =>
      poolConfig(p.d, assetB, p.scripts.oracleFeed(index), percent(index < p.pools.length ? plan.maxWeight : plan.stakes!.maxWeight)),
    ),
    minBuffer: percent(plan.minBuffer),
    maxSlippage: percent(plan.maxSlippage),
    maxOracleDev: percent(2),
    // Minswap's fee of 2 Ada, and 2 Ada that carry the result
    maxDexFee: 4_000_000n,
    oracleMaxAge: 60n * MINUTE,
    maxRangeWidth: 10n * MINUTE,
    escapeTimeout: 15n * MINUTE,
    paused: false,
  };
}
