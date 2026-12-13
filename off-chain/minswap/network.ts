// Where a Minswap DEX V2 deployment lives on each network.
//
//   devnet           off-chain/minswap/deployed/devnet/{params,references}.json,
//                    written by deploy.ts
//   preprod/mainnet  vendor/minswap-dex-v2/deployed/<network>/{params,references,script}.json,
//                    Minswap's own published deployment
//
// Every network goes through the same deriveMinswap, so the transaction
// builders never branch on the network: they get a MinswapDeployment and the
// reference-script UTxO locations, and build the same transaction everywhere.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  ScriptHash,
  TransactionHash,
  TransactionInput,
  type UTxO,
} from "@evolution-sdk/evolution";

import {
  deriveMinswap,
  MINSWAP_VENDOR_DIR,
  readJson,
  type Blueprint,
  type MinswapDeployment,
  type MinswapParams,
  type ScriptName,
} from "./scripts.js";

export type MinswapNetwork = "devnet" | "preprod" | "mainnet";

export const DEVNET_DIR = fileURLToPath(new URL("./deployed/devnet/", import.meta.url));

/** What we deployed or made on a network: gitignored, and one folder for each. */
export const deployedDir = (network: MinswapNetwork) => fileURLToPath(new URL(`./deployed/${network}/`, import.meta.url));

export type OutRef = { txHash: string; outputIndex: number };

/** The `<name>TxId` keys of a references.json ("<txHash>#<index>"). */
const REFERENCE_KEYS: Record<ScriptName, string> = {
  authen: "authenTxId",
  pool: "poolTxId",
  poolBatching: "poolBatchingTxId",
  expiredOrderCancel: "expiredOrderCancelTxId",
  order: "orderTxId",
  factory: "factoryTxId",
};

function parseOutRef(s: string): OutRef {
  const [txHash, idx] = s.split("#");
  if (!txHash || idx === undefined || !/^[0-9a-f]{64}$/i.test(txHash)) {
    throw new Error(`bad output reference "${s}"`);
  }
  return { txHash, outputIndex: Number(idx) };
}

export type LoadedNetwork = {
  network: MinswapNetwork;
  deployment: MinswapDeployment;
  references: Record<ScriptName, OutRef>;
};

/**
 * The deployment and its reference-script locations, or a reason it can't be
 * loaded (files missing). For preprod and mainnet the derived LP policy id is
 * checked against Minswap's published script.json, so a wrong parameter file
 * fails here rather than as a script error on chain.
 */
export function loadNetwork(
  bp: Blueprint,
  network: MinswapNetwork,
): { ok: true; value: LoadedNetwork } | { ok: false; reason: string } {
  const dir = network === "devnet" ? DEVNET_DIR : `${MINSWAP_VENDOR_DIR}deployed/${network}/`;
  const paramsPath = `${dir}params.json`;
  const refsPath = `${dir}references.json`;
  for (const p of [paramsPath, refsPath]) {
    if (!existsSync(p)) {
      return {
        ok: false,
        reason:
          network === "devnet"
            ? `${p} is missing: deploy Minswap first (just -f off-chain/Justfile minswap all)`
            : `${p} is missing: the vendored minswap-dex-v2 checkout is incomplete`,
      };
    }
  }

  const deployment = deriveMinswap(bp, readJson<MinswapParams>(paramsPath), network === "mainnet" ? 1 : 0);

  if (network !== "devnet") {
    const published = readJson<{ lpPolicyId: string }>(`${dir}script.json`);
    if (published.lpPolicyId !== deployment.hashes.authenPolicyId) {
      return {
        ok: false,
        reason: `derived LP policy ${deployment.hashes.authenPolicyId} differs from Minswap's published ${published.lpPolicyId}`,
      };
    }
  }

  const raw = readJson<Record<string, string>>(refsPath);
  const references = {} as Record<ScriptName, OutRef>;
  for (const [name, key] of Object.entries(REFERENCE_KEYS) as [ScriptName, string][]) {
    const v = raw[key];
    if (!v) return { ok: false, reason: `${refsPath} has no ${key}` };
    references[name] = parseOutRef(v);
  }
  return { ok: true, value: { network, deployment, references } };
}

type ReadClient = {
  getUtxosByOutRef: (inputs: ReadonlyArray<TransactionInput.TransactionInput>) => Promise<UTxO.UTxO[]>;
};

/**
 * Fetch reference-script UTxOs and check each carries the script the
 * deployment expects (same hash), so a stale references.json can't slip a
 * different script into a transaction.
 */
export async function fetchReferenceScripts<N extends ScriptName>(
  client: ReadClient,
  loaded: LoadedNetwork,
  names: readonly N[],
): Promise<Record<N, UTxO.UTxO>> {
  const refs = names.map((n) => loaded.references[n]);
  const utxos = await client.getUtxosByOutRef(
    refs.map(
      (r) =>
        new TransactionInput.TransactionInput({
          transactionId: TransactionHash.fromHex(r.txHash),
          index: BigInt(r.outputIndex),
        }),
    ),
  );
  const out = {} as Record<N, UTxO.UTxO>;
  names.forEach((name, i) => {
    const r = refs[i]!;
    const u = utxos.find(
      (x) => TransactionHash.toHex(x.transactionId) === r.txHash && Number(x.index) === r.outputIndex,
    );
    if (!u?.scriptRef) throw new Error(`reference script ${name} not found at ${r.txHash}#${r.outputIndex}`);
    const got = ScriptHash.toHex(ScriptHash.fromScript(u.scriptRef));
    const want = ScriptHash.toHex(ScriptHash.fromScript(loaded.deployment.scripts[name]));
    if (got !== want) {
      throw new Error(`reference script ${name} at ${r.txHash}#${r.outputIndex} has hash ${got}, expected ${want}`);
    }
    out[name] = u;
  });
  return out;
}
