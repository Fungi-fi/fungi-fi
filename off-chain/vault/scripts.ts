// The vault's scripts, hashes, tokens and addresses (spec/vault.md), from the project's
// blueprint. Pure: no wallet, no network.
//
// Everything follows from one UTxO, the seed: `one_shot_token` can only mint in the
// transaction that spends it, its policy names the params and the vault, and those
// names are the parameters of every other script.
import { Address, Bytes, CBOR, Data, PlutusV3, RewardAccount, ScriptHash, UPLC } from "@evolution-sdk/evolution";

import type { Asset } from "../minswap/data.js";
import { assetClass } from "./data.js";

export type Blueprint = { validators: { title: string; compiledCode: string }[] };

const textHex = (s: string) => Bytes.toHex(new TextEncoder().encode(s));

/** Names of the tokens minted at setup, each in a quantity of 1. */
export const TOKEN_NAMES = {
  params: textHex("PARAMS"),
  vault: textHex("VAULT"),
  admin: textHex("ADMIN"),
  manager: textHex("MANAGER"),
} as const;

/** The name of the NFT of the price feed for the pool at `index` (fungi-fi publishes these). */
export const oracleFeedName = (index: number) => textHex(`ORACLE${index}`);

/** An output reference as Plutus V3 encodes it: the transaction id is plain bytes. */
const outRefV3 = (txHash: string, index: number) =>
  Data.constr(0n, [Data.bytearray(txHash), Data.int(BigInt(index))]);

function script(bp: Blueprint, title: string, params: Data.Data[]): PlutusV3.PlutusV3 {
  const v = bp.validators.find((x) => x.title === title);
  if (!v) throw new Error(`${title} is not in blueprint/plutus.json: rebuild it (just -f on-chain/Justfile build)`);
  // applyParamsToScript returns double CBOR; the ledger script is the inner bytes.
  const applied = UPLC.applyParamsToScript(v.compiledCode, params);
  return new PlutusV3.PlutusV3({ bytes: CBOR.decodeItemWithOffset(Bytes.fromHex(applied), 0).item as Uint8Array });
}

export const scriptHash = (s: PlutusV3.PlutusV3) => ScriptHash.toHex(ScriptHash.fromScript(s));

/** The policy that can only mint in the transaction that spends `seed`, "<txHash>#<index>". */
function oneShotPolicy(bp: Blueprint, seed: string) {
  const m = /^([0-9a-f]{64})#(\d+)$/.exec(seed);
  if (!m) throw new Error(`bad seed "${seed}": use <txHash>#<index>`);
  const oneShot = script(bp, "one_shot_token.one_shot_token.mint", [outRefV3(m[1]!, Number(m[2]))]);
  return { oneShot, policyId: scriptHash(oneShot) };
}

/** `seed` is "<txHash>#<index>". */
export function deriveVault(bp: Blueprint, seed: string, networkId: number) {
  const { oneShot, policyId } = oneShotPolicy(bp, seed);
  const token = (tokenName: string): Asset => ({ policyId, tokenName });
  const tokens = {
    params: token(TOKEN_NAMES.params),
    vault: token(TOKEN_NAMES.vault),
    admin: token(TOKEN_NAMES.admin),
    manager: token(TOKEN_NAMES.manager),
  };

  const params = assetClass(tokens.params);
  const both = [params, assetClass(tokens.vault)];
  const settle = script(bp, "enoki/settle.settle.withdraw", both);
  const scripts = {
    params: script(bp, "enoki/params.params.spend", [params]),
    vault: script(bp, "enoki/vault.vault.spend", [params]),
    settle,
    rebalance: script(bp, "enoki/rebalance.rebalance.withdraw", both),
    exit: script(bp, "enoki/exit.exit.withdraw", both),
    dexOwner: script(bp, "enoki/dex_owner.dex_owner.withdraw", both),
    order: script(bp, "enoki/order.order.spend", [Data.bytearray(scriptHash(settle))]),
  };
  const hashes = Object.fromEntries(Object.entries(scripts).map(([k, s]) => [k, scriptHash(s)])) as Record<
    keyof typeof scripts,
    string
  >;
  const at = (hash: string) => new Address.Address({ networkId, paymentCredential: ScriptHash.fromHex(hash) });

  return {
    seed,
    networkId,
    oneShot,
    tokens,
    oracleFeed: (index: number) => token(oracleFeedName(index)),
    /**
     * Price feeds for pools that are added later. The vault's own policy can't mint again,
     * so they get another one, from a UTxO that the same transaction spends. The params
     * name each feed in full, so the scripts don't mind.
     */
    laterFeeds(from: string) {
      const later = oneShotPolicy(bp, from);
      return { oneShot: later.oneShot, oracleFeed: (index: number): Asset => ({ policyId: later.policyId, tokenName: oracleFeedName(index) }) };
    },
    scripts,
    hashes,
    /** The vault's shares: its own policy, with an empty name. */
    shares: { policyId: hashes.vault, tokenName: "" } as Asset,
    addresses: { params: at(hashes.params), vault: at(hashes.vault), order: at(hashes.order) },
  };
}

export type VaultScripts = ReturnType<typeof deriveVault>;
export type VaultScriptName = keyof VaultScripts["scripts"];

/** The scripts that run by withdrawing 0, so must be registered. */
export const WITHDRAW_SCRIPTS = ["settle", "rebalance", "exit", "dexOwner"] as const satisfies readonly VaultScriptName[];

/** The scripts with full control of the vault: `actions` in the params. */
export const ACTIONS = ["settle", "rebalance", "exit"] as const satisfies readonly VaultScriptName[];

export const rewardAddress = (v: VaultScripts, name: (typeof WITHDRAW_SCRIPTS)[number]) =>
  RewardAccount.toBech32(
    new RewardAccount.RewardAccount({ networkId: v.networkId, stakeCredential: ScriptHash.fromHex(v.hashes[name]) }),
  );
