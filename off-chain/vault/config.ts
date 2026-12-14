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

const percent = (n: number): Rational => ({ num: BigInt(n), den: 100n });
const MINUTE = 60_000n;

/** `max_pools` in validators/enoki/params.ak: valuing each one costs. */
export const MAX_POOLS = 10;

/** How a pool is listed in the params, unless something else is wanted. */
export const poolConfig = (d: MinswapDeployment, assetB: Asset, oracleFeed: Asset): ParamsDatum["pools"][number] => ({
  poolNft: d.assets.poolAuthen,
  lpAsset: { policyId: d.hashes.authenPolicyId, tokenName: lpAssetName(ADA, assetB) },
  assetB,
  oracleFeed,
  orderAddress: plutusAddressOf(Address.fromBech32(d.addresses.order)),
  maxWeight: percent(50),
  active: true,
});

export function defaultParams(p: {
  scripts: VaultScripts;
  d: MinswapDeployment;
  treasury: Address.Address;
  /** The token of each Ada pool. Its position is the pool's index. */
  pools: readonly Asset[];
}): ParamsDatum {
  if (p.pools.length > MAX_POOLS) throw new Error(`at most ${MAX_POOLS} pools`);
  return {
    ...vaultIdentity(p.scripts),
    treasury: plutusAddressOf(p.treasury),
    perfFee: percent(10),
    pools: p.pools.map((assetB, index) => poolConfig(p.d, assetB, p.scripts.oracleFeed(index))),
    minBuffer: percent(10),
    maxSlippage: percent(1),
    maxOracleDev: percent(2),
    // Minswap's fee of 2 Ada, and 2 Ada that carry the result
    maxDexFee: 4_000_000n,
    oracleMaxAge: 60n * MINUTE,
    maxRangeWidth: 10n * MINUTE,
    escapeTimeout: 15n * MINUTE,
    paused: false,
  };
}
