// Derive the parameterised Minswap DEX V2 scripts, hashes and addresses.
//
// Port of vendor/minswap-dex-v2/src/script.ts (lucid-cardano) to Evolution SDK.
// Pure: no wallet, no network. The compiled validators come from Minswap's own
// blueprint, vendor/minswap-dex-v2/plutus.json (third-party contracts, so not
// the project's blueprint/plutus.json).
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  Address,
  Bytes,
  CBOR,
  Data,
  KeyHash,
  PlutusV2,
  RewardAccount,
  ScriptHash,
  UPLC,
} from "@evolution-sdk/evolution";

import { address, credential, outRef, stakingHash } from "./data.js";

/** Root of the vendored minswap-dex-v2 checkout (pinned to commit c3293ad). */
export const MINSWAP_VENDOR_DIR = fileURLToPath(
  new URL("../../vendor/minswap-dex-v2/", import.meta.url),
);

export type Blueprint = { validators: { title: string; compiledCode: string }[] };

/** Same shape as vendor/minswap-dex-v2/deployed/<network>/params.json. */
export type MinswapParams = {
  seedTxIn: string; // "<txHash>#<index>"
  factoryNFTName: string; // must be "MSF"  (hardcoded on-chain in utils.ak)
  poolNFTName: string; // must be "MSP"
  globalSettingNFTName: string; // must be "MSGS"
  poolStakeCredential: { type: "Key" | "Script"; hash: string };
};

export const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf-8")) as T;

/**
 * Minswap's compiled blueprint, or undefined if the vendor checkout is missing
 * (callers degrade gracefully, as the project's own blueprint consumers do).
 */
export function loadMinswapBlueprint(dir = MINSWAP_VENDOR_DIR): Blueprint | undefined {
  const path = `${dir}plutus.json`;
  return existsSync(path) ? readJson<Blueprint>(path) : undefined;
}

const textHex = (s: string) => Bytes.toHex(new TextEncoder().encode(s));

function compiled(bp: Blueprint, title: string): string {
  const v = bp.validators.find((x) => x.title === title);
  if (!v) throw new Error(`validator ${title} not found in Minswap's plutus.json`);
  return v.compiledCode;
}

// applyParamsToScript returns double-CBOR; the ledger script is the inner bytes.
function v2(doubleCbor: string): PlutusV2.PlutusV2 {
  const inner = CBOR.decodeItemWithOffset(Bytes.fromHex(doubleCbor), 0).item as Uint8Array;
  return new PlutusV2.PlutusV2({ bytes: inner });
}

const hashHex = (s: PlutusV2.PlutusV2) => ScriptHash.toHex(ScriptHash.fromScript(s));

export function deriveMinswap(bp: Blueprint, params: MinswapParams, networkId: number) {
  const [seedTx, seedIdx] = params.seedTxIn.split("#");
  if (!seedTx || seedIdx === undefined) throw new Error(`bad seedTxIn "${params.seedTxIn}"`);
  const stake = params.poolStakeCredential;

  // 1. authen: minting policy (LP policy id) and global-setting spend validator.
  const authen = v2(
    UPLC.applyParamsToScript(compiled(bp, "authen_minting_policy.validate_authen"), [
      outRef(seedTx, Number(seedIdx)),
    ]),
  );
  const authenPolicyId = hashHex(authen);

  // 2. pool(authen policy id)
  const pool = v2(
    UPLC.applyParamsToScript(compiled(bp, "pool_validator.validate_pool"), [
      Data.bytearray(authenPolicyId),
    ]),
  );
  const poolHash = hashHex(pool);

  // 3. pool batching(authen policy id, ScriptCredential(pool))
  const poolBatching = v2(
    UPLC.applyParamsToScript(compiled(bp, "pool_validator.validate_pool_batching"), [
      Data.bytearray(authenPolicyId),
      credential("Script", poolHash),
    ]),
  );
  const poolBatchingHash = hashHex(poolBatching);

  // 4. expired order cancel: no parameters
  const expiredOrderCancel = v2(
    UPLC.applyParamsToScript(compiled(bp, "order_validator.validate_expired_order_cancel"), []),
  );
  const expiredOrderCancelHash = hashHex(expiredOrderCancel);

  // 5. order(StakingHash(pool batching), StakingHash(expired order cancel))
  const order = v2(
    UPLC.applyParamsToScript(compiled(bp, "order_validator.validate_order"), [
      stakingHash("Script", poolBatchingHash),
      stakingHash("Script", expiredOrderCancelHash),
    ]),
  );
  const orderHash = hashHex(order);

  // 6. factory(authen policy id, pool creation address, StakingHash(pool batching))
  //    Pool creation address = pool script + the configured pool stake credential.
  const factory = v2(
    UPLC.applyParamsToScript(compiled(bp, "factory_validator.validate_factory"), [
      Data.bytearray(authenPolicyId),
      address({ type: "Script", hash: poolHash }, stake),
      stakingHash("Script", poolBatchingHash),
    ]),
  );
  const factoryHash = hashHex(factory);

  const enterprise = (h: string) =>
    Address.toBech32(new Address.Address({ networkId, paymentCredential: ScriptHash.fromHex(h) }));
  const reward = (h: string) =>
    RewardAccount.toBech32(
      new RewardAccount.RewardAccount({ networkId, stakeCredential: ScriptHash.fromHex(h) }),
    );
  const poolStake =
    stake.type === "Key" ? KeyHash.fromHex(stake.hash) : ScriptHash.fromHex(stake.hash);

  return {
    params,
    scripts: { authen, pool, poolBatching, expiredOrderCancel, order, factory },
    hashes: {
      authenPolicyId,
      poolHash,
      poolBatchingHash,
      expiredOrderCancelHash,
      orderHash,
      factoryHash,
    },
    assets: {
      factory: { policyId: authenPolicyId, tokenName: textHex(params.factoryNFTName) },
      poolAuthen: { policyId: authenPolicyId, tokenName: textHex(params.poolNFTName) },
      globalSetting: { policyId: authenPolicyId, tokenName: textHex(params.globalSettingNFTName) },
    },
    addresses: {
      globalSetting: enterprise(authenPolicyId),
      order: enterprise(orderHash),
      pool: enterprise(poolHash),
      poolCreation: Address.toBech32(
        new Address.Address({
          networkId,
          paymentCredential: ScriptHash.fromHex(poolHash),
          stakingCredential: poolStake,
        }),
      ),
      factory: enterprise(factoryHash),
      expiredOrderCancel: reward(expiredOrderCancelHash),
      poolBatching: reward(poolBatchingHash),
    },
  };
}

export type MinswapDeployment = ReturnType<typeof deriveMinswap>;
export type ScriptName = keyof MinswapDeployment["scripts"];

/**
 * The deployment in the shape of vendor/minswap-dex-v2/deployed/<network>/script.json
 * (scripts as double-CBOR hex, like lucid's applyParamsToScript output).
 */
export function toScriptJson(d: MinswapDeployment) {
  const script = (s: PlutusV2.PlutusV2) => ({
    type: "PlutusV2",
    script: Bytes.toHex(CBOR.toCBORBytes(s.bytes)),
  });
  return {
    factoryAsset: d.assets.factory,
    poolAuthenAsset: d.assets.poolAuthen,
    globalSettingAsset: d.assets.globalSetting,
    lpPolicyId: d.hashes.authenPolicyId,
    globalSettingEnterpriseAddress: d.addresses.globalSetting,
    orderEnterpriseAddress: d.addresses.order,
    poolEnterpriseAddress: d.addresses.pool,
    poolCreationAddress: d.addresses.poolCreation,
    factoryEnterpriseAddress: d.addresses.factory,
    expiredOrderCancelAddress: d.addresses.expiredOrderCancel,
    poolBatchingAddress: d.addresses.poolBatching,
    poolBatchingCredential: { type: "Script", hash: d.hashes.poolBatchingHash },
    authenScript: script(d.scripts.authen),
    poolScript: script(d.scripts.pool),
    orderScript: script(d.scripts.order),
    factoryScript: script(d.scripts.factory),
    expiredOrderCancelScript: script(d.scripts.expiredOrderCancel),
    poolBatchingScript: script(d.scripts.poolBatching),
  };
}
