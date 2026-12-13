// Minswap V2's deployment. On preprod it's Minswap's own, which is published with its
// contracts in vendor/. On the devnet it's ours, as written by
// `just -f off-chain/Justfile minswap params` (shape: toScriptJson in
// off-chain/minswap/scripts.ts; spec/minswap-deployment.md). Read fresh on
// every poll, because the deployment can appear, or be redone with a new seed
// after a devnet reset, while Porcini runs.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Network } from "./config.js";

export type Deployment = {
  /** Path the deployment was read from. */
  path: string;
  /** Minswap's authen policy: LP tokens, pool NFT, factory NFT. */
  lpPolicyId: string;
  /** Unit (policy id + asset name hex) of the pool NFT, `MSP`. Every pool UTxO holds exactly one. */
  poolNftUnit: string;
  /** Addresses pools can sit at: the creation address (pool script + pool stake key), and the enterprise one. */
  poolAddresses: string[];
};

type ScriptJson = {
  lpPolicyId?: string;
  poolAuthenAsset?: { policyId: string; tokenName: string };
  poolCreationAddress?: string;
  poolEnterpriseAddress?: string;
};

export const deploymentPath = (projectDir: string, network: Network = "devnet") =>
  resolve(projectDir, network === "devnet" ? "off-chain/minswap/deployed/devnet/script.json" : `vendor/minswap-dex-v2/deployed/${network}/script.json`);

/** What to do when there is none. */
export const noDeployment = (projectDir: string, network: Network) =>
  `no Minswap deployment at ${deploymentPath(projectDir, network)}: ${network === "devnet" ? 'run "just -f off-chain/Justfile minswap all"' : "the vendored minswap-dex-v2 checkout is incomplete"}`;

/** The deployment, or undefined if the params step hasn't run yet. */
export function loadDeployment(projectDir: string, network: Network = "devnet"): Deployment | undefined {
  const path = deploymentPath(projectDir, network);
  if (!existsSync(path)) return undefined;
  const s = JSON.parse(readFileSync(path, "utf-8")) as ScriptJson;
  const nft = s.poolAuthenAsset;
  if (!s.lpPolicyId || !nft?.policyId || nft.tokenName === undefined) {
    throw new Error(`${path} has no lpPolicyId / poolAuthenAsset`);
  }
  const poolAddresses = [s.poolCreationAddress, s.poolEnterpriseAddress].filter(
    (a): a is string => typeof a === "string" && a.length > 0,
  );
  if (poolAddresses.length === 0) throw new Error(`${path} has no pool addresses`);
  return {
    path,
    lpPolicyId: s.lpPolicyId,
    poolNftUnit: nft.policyId + nft.tokenName,
    poolAddresses: [...new Set(poolAddresses)],
  };
}
