// Plutus data for the Minswap DEX V2 deployment transactions.
//
// Field order and constructor indexes follow the vendored contracts:
//   vendor/minswap-dex-v2/lib/amm_dex_v2/types.ak   (FactoryDatum, AuthenRedeemer,
//                                                    PoolAuthorizationMethod, GlobalSetting)
//   vendor/minswap-dex-v2/src/types/global-setting.ts, tx.ts  (their own encoders)
// The scripts are Plutus V2, so ledger types use the V2 encodings.
import { Data } from "@evolution-sdk/evolution";

// ---------- ledger types (Plutus V2) ----------

/** OutputReference = Constr 0 [TransactionId = Constr 0 [hash], index]. */
export const outRef = (txHash: string, index: number) =>
  Data.constr(0n, [Data.constr(0n, [Data.bytearray(txHash)]), Data.int(BigInt(index))]);

/** Credential: VerificationKeyCredential = Constr 0, ScriptCredential = Constr 1. */
export const credential = (type: "Key" | "Script", hash: string) =>
  Data.constr(type === "Key" ? 0n : 1n, [Data.bytearray(hash)]);

/** StakingCredential: StakingHash = Constr 0 [Credential]. */
export const stakingHash = (type: "Key" | "Script", hash: string) =>
  Data.constr(0n, [credential(type, hash)]);

/** Address = Constr 0 [payment credential, Option<StakingCredential>]; Some = Constr 0, None = Constr 1. */
export const address = (
  payment: { type: "Key" | "Script"; hash: string },
  stake?: { type: "Key" | "Script"; hash: string },
) =>
  Data.constr(0n, [
    credential(payment.type, payment.hash),
    stake ? Data.constr(0n, [stakingHash(stake.type, stake.hash)]) : Data.constr(1n, []),
  ]);

// ---------- Minswap types ----------

/** Initial factory linked-list element (spec 3.4.1; checked in authen_minting_policy.ak). */
export const FACTORY_HEAD = "00";
export const FACTORY_TAIL = "ff".repeat(32) + "00";

/** FactoryDatum = Constr 0 [head, tail]. */
export const factoryDatum = (head: string, tail: string) =>
  Data.constr(0n, [Data.bytearray(head), Data.bytearray(tail)]);

/** AuthenRedeemer: DexInitialization = Constr 0, CreatePool = Constr 1. */
export const AuthenRedeemer = {
  DexInitialization: () => Data.constr(0n, []),
  CreatePool: () => Data.constr(1n, []),
} as const;

/** PoolAuthorizationMethod. Each hash must be 28 bytes (validate_pool_authorization_method). */
export type PoolAuthorizationMethod =
  | { type: "Signature"; hash: string } // PAMSignature: signed by this key
  | { type: "SpendScript"; hash: string } // PAMSpendScript: an input from this script
  | { type: "WithdrawScript"; hash: string }; // PAMWithdrawScript: a withdrawal by this script

const PAM_INDEX = { Signature: 0n, SpendScript: 1n, WithdrawScript: 2n } as const;

export const poolAuthorizationMethod = (m: PoolAuthorizationMethod) =>
  Data.constr(PAM_INDEX[m.type], [Data.bytearray(m.hash)]);

export type GlobalSetting = {
  batchers: PoolAuthorizationMethod[]; // must be non-empty
  poolFeeUpdater: PoolAuthorizationMethod;
  feeSharingTaker: PoolAuthorizationMethod;
  poolStakeKeyUpdater: PoolAuthorizationMethod;
  poolDynamicFeeUpdater: PoolAuthorizationMethod;
  admin: PoolAuthorizationMethod;
};

/** GlobalSetting = Constr 0 [batchers, pool_fee_updater, fee_sharing_taker,
 *  pool_stake_key_updater, pool_dynamic_fee_updater, admin]. */
export function globalSetting(gs: GlobalSetting) {
  const all = [
    ...gs.batchers,
    gs.poolFeeUpdater,
    gs.feeSharingTaker,
    gs.poolStakeKeyUpdater,
    gs.poolDynamicFeeUpdater,
    gs.admin,
  ];
  if (gs.batchers.length === 0) throw new Error("GlobalSetting: batchers must not be empty");
  for (const m of all) {
    if (!/^[0-9a-f]{56}$/i.test(m.hash)) {
      throw new Error(`GlobalSetting: ${m.type} hash must be 28 bytes of hex, got "${m.hash}"`);
    }
  }
  return Data.constr(0n, [
    Data.list(gs.batchers.map(poolAuthorizationMethod)),
    poolAuthorizationMethod(gs.poolFeeUpdater),
    poolAuthorizationMethod(gs.feeSharingTaker),
    poolAuthorizationMethod(gs.poolStakeKeyUpdater),
    poolAuthorizationMethod(gs.poolDynamicFeeUpdater),
    poolAuthorizationMethod(gs.admin),
  ]);
}
