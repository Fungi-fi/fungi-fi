// Shared plumbing for the Minswap wallet CLIs (create-pool.ts, liquidity-orders.ts):
// argument parsing, and choosing the network and deployment the same way.
//
// Network: a running devnet (INDEXER_URL set) means devnet, with the deployment
// deploy.ts wrote; otherwise CARDANO_NETWORK (preprod | mainnet) selects
// Minswap's published deployment in vendor/minswap-dex-v2/deployed/.
import { createProviderClient, forecastHorizonMs, loadEnv } from "../src/node.js";
import type { Asset } from "./data.js";
import { loadNetwork, type LoadedNetwork, type MinswapNetwork, type OutRef } from "./network.js";
import { ADA } from "./pool.js";
import { loadMinswapBlueprint } from "./scripts.js";

export type Usage = (msg?: string) => never;

/** Pull `--name value` and `--name` flags out of argv (mutates it). */
export function argParser(argv: string[]) {
  return {
    flag(name: string) {
      const i = argv.indexOf(`--${name}`);
      if (i < 0) return undefined;
      const v = argv[i + 1];
      argv.splice(i, 2);
      return v;
    },
    has(name: string) {
      const i = argv.indexOf(`--${name}`);
      if (i >= 0) argv.splice(i, 1);
      return i >= 0;
    },
  };
}

/** `ada` / `lovelace`, or `<policyId>.<tokenNameHex>`. */
export function parseAsset(s: string, usage: Usage): Asset {
  if (s.toLowerCase() === "ada" || s === "lovelace") return ADA;
  const [policyId, tokenName = ""] = s.split(".");
  if (!policyId || !/^[0-9a-f]{56}$/i.test(policyId) || !/^([0-9a-f]{2}){0,32}$/i.test(tokenName)) {
    usage(`bad asset "${s}": use ada or <policyId>.<tokenNameHex>`);
  }
  return { policyId: policyId.toLowerCase(), tokenName: tokenName.toLowerCase() };
}

/** A whole number in the asset's smallest unit. */
export function parseAmount(s: string | undefined, usage: Usage): bigint {
  if (!s || !/^\d+$/.test(s)) usage(`bad amount "${s}": a whole number in the smallest unit`);
  return BigInt(s!);
}

/** `<txHash>#<index>` */
export function parseOutRefArg(s: string, usage: Usage): OutRef {
  const m = /^([0-9a-f]{64})#(\d+)$/i.exec(s);
  if (!m) usage(`bad output reference "${s}": use <txHash>#<index>`);
  return { txHash: m![1]!.toLowerCase(), outputIndex: Number(m![2]) };
}

export const fmtAsset = (a: Asset) => (a.policyId === "" ? "ADA" : `${a.policyId}.${a.tokenName}`);

/**
 * Load the blueprint, the environment and the deployment for the selected
 * network, and connect. Exits with a message (not a stack trace) when
 * something is missing.
 */
export async function setupMinswap(usage: Usage) {
  const bp = loadMinswapBlueprint();
  if (!bp) {
    console.error("Minswap's plutus.json is missing: expected vendor/minswap-dex-v2/plutus.json at the project root.");
    process.exit(1);
  }
  const envResult = loadEnv();
  if (!envResult.ok) {
    console.error(`Missing configuration: ${envResult.missing.join(", ")}`);
    process.exit(1);
  }
  const env = envResult.env;
  const network: MinswapNetwork =
    env.provider.kind === "yaci"
      ? "devnet"
      : env.network === "preview"
        ? usage(
            "Minswap DEX V2 has no preview deployment here: set CARDANO_NETWORK to preprod or mainnet, or start the devnet.",
          )
        : env.network;

  const loadedResult = loadNetwork(bp, network);
  if (!loadedResult.ok) {
    console.error(loadedResult.reason);
    process.exit(1);
  }
  const loaded: LoadedNetwork = loadedResult.value;
  const read = await createProviderClient(env);
  return {
    env,
    network,
    loaded,
    d: loaded.deployment,
    networkId: network === "mainnet" ? 1 : 0,
    /** How far ahead a validity bound may reach (a batch's upper bound is capped below it). */
    horizonMs: await forecastHorizonMs(env),
    read,
    walletFor: (account: number) => read.withSeed({ mnemonic: env.mnemonic, accountIndex: account }),
  };
}
