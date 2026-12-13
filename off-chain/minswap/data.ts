// Plutus data for the Minswap DEX V2 deployment transactions.
//
// Field order and constructor indexes follow the vendored contracts:
//   vendor/minswap-dex-v2/lib/amm_dex_v2/types.ak   (FactoryDatum, FactoryRedeemer, Asset,
//                                                    PoolDatum, AuthenRedeemer,
//                                                    PoolAuthorizationMethod, GlobalSetting,
//                                                    OrderDatum, OrderStep, OrderRedeemer,
//                                                    PoolRedeemer, PoolBatchingRedeemer)
//   vendor/minswap-dex-v2/src/types/global-setting.ts, tx.ts  (their own encoders)
// The scripts are Plutus V2, so ledger types use the V2 encodings.
import { Bytes, Data } from "@evolution-sdk/evolution";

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

/** Bool: False = Constr 0, True = Constr 1. */
export const bool = (b: boolean) => Data.constr(b ? 1n : 0n, []);

/** Option<Int>: Some = Constr 0 [x], None = Constr 1. */
export const optionInt = (x: bigint | undefined) =>
  x === undefined ? Data.constr(1n, []) : Data.constr(0n, [Data.int(x)]);

/** A native asset by hex policy id and hex token name; ADA is ("", ""). */
export type Asset = { policyId: string; tokenName: string };

/** Asset = Constr 0 [policy_id, asset_name]. */
export const asset = (a: Asset) =>
  Data.constr(0n, [Data.bytearray(a.policyId), Data.bytearray(a.tokenName)]);

/** FactoryRedeemer = Constr 0 [asset_a, asset_b] (assets sorted, a < b). */
export const factoryRedeemer = (a: Asset, b: Asset) => Data.constr(0n, [asset(a), asset(b)]);

/** Read a FactoryDatum back from an inline datum; undefined if it isn't one. */
export function decodeFactoryDatum(d: Data.Data): { head: string; tail: string } | undefined {
  if (!Data.isConstr(d) || d.index !== 0n || d.fields.length !== 2) return undefined;
  const [head, tail] = d.fields;
  if (!Data.isBytes(head) || !Data.isBytes(tail)) return undefined;
  return { head: Bytes.toHex(head), tail: Bytes.toHex(tail) };
}

export type PoolDatum = {
  poolBatchingStakeCredential: string; // pool batching script hash (StakingHash(ScriptCredential))
  assetA: Asset;
  assetB: Asset;
  totalLiquidity: bigint;
  reserveA: bigint;
  reserveB: bigint;
  baseFeeANumerator: bigint;
  baseFeeBNumerator: bigint;
  feeSharingNumerator?: bigint;
  allowDynamicFee: boolean;
};

/** PoolDatum = Constr 0 [pool_batching_stake_credential, asset_a, asset_b, total_liquidity,
 *  reserve_a, reserve_b, base_fee_a_numerator, base_fee_b_numerator,
 *  fee_sharing_numerator_opt, allow_dynamic_fee] (types.ak). */
export const poolDatum = (p: PoolDatum) =>
  Data.constr(0n, [
    stakingHash("Script", p.poolBatchingStakeCredential),
    asset(p.assetA),
    asset(p.assetB),
    Data.int(p.totalLiquidity),
    Data.int(p.reserveA),
    Data.int(p.reserveB),
    Data.int(p.baseFeeANumerator),
    Data.int(p.baseFeeBNumerator),
    optionInt(p.feeSharingNumerator),
    bool(p.allowDynamicFee),
  ]);

// ---------- reading data back ----------

const fail = (what: string): never => {
  throw new Error(`not a ${what}`);
};
const constrOf = (d: Data.Data, what: string, index?: bigint, arity?: number) => {
  if (!Data.isConstr(d)) return fail(what);
  if (index !== undefined && d.index !== index) return fail(what);
  if (arity !== undefined && d.fields.length !== arity) return fail(what);
  return d;
};
const intOf = (d: Data.Data | undefined, what: string) =>
  d !== undefined && Data.isInt(d) ? d : fail(what);
const bytesOf = (d: Data.Data | undefined, what: string) =>
  d !== undefined && Data.isBytes(d) ? Bytes.toHex(d) : fail(what);
const boolOf = (d: Data.Data | undefined, what: string) => {
  const c = constrOf(d!, what, undefined, 0);
  return c.index === 1n;
};

export const decodeAsset = (d: Data.Data): Asset => {
  const c = constrOf(d, "Asset", 0n, 2);
  return { policyId: bytesOf(c.fields[0], "Asset"), tokenName: bytesOf(c.fields[1], "Asset") };
};

export type CredentialHash = { type: "Key" | "Script"; hash: string };

const decodeCredential = (d: Data.Data): CredentialHash => {
  const c = constrOf(d, "Credential", undefined, 1);
  if (c.index > 1n) fail("Credential");
  return { type: c.index === 0n ? "Key" : "Script", hash: bytesOf(c.fields[0], "Credential") };
};

/** A Plutus Address with an inline stake credential (or none). Pointer addresses are refused. */
export type PlutusAddress = { payment: CredentialHash; stake?: CredentialHash };

export function decodeAddress(d: Data.Data): PlutusAddress {
  const c = constrOf(d, "Address", 0n, 2);
  const payment = decodeCredential(c.fields[0]!);
  const opt = constrOf(c.fields[1]!, "Address");
  if (opt.index === 1n) return { payment };
  const staking = constrOf(opt.fields[0]!, "Address", 0n, 1); // StakingHash; StakingPtr (1) refused
  return { payment, stake: decodeCredential(staking.fields[0]!) };
}

/** Read a PoolDatum back from an inline datum (throws if it isn't one). */
export function decodePoolDatum(d: Data.Data): PoolDatum {
  const c = constrOf(d, "PoolDatum", 0n, 10);
  const f = c.fields;
  const staking = constrOf(f[0]!, "PoolDatum", 0n, 1);
  const cred = decodeCredential(staking.fields[0]!);
  const feeSharing = constrOf(f[8]!, "PoolDatum");
  return {
    poolBatchingStakeCredential: cred.hash,
    assetA: decodeAsset(f[1]!),
    assetB: decodeAsset(f[2]!),
    totalLiquidity: intOf(f[3], "PoolDatum"),
    reserveA: intOf(f[4], "PoolDatum"),
    reserveB: intOf(f[5], "PoolDatum"),
    baseFeeANumerator: intOf(f[6], "PoolDatum"),
    baseFeeBNumerator: intOf(f[7], "PoolDatum"),
    feeSharingNumerator: feeSharing.index === 0n ? intOf(feeSharing.fields[0], "PoolDatum") : undefined,
    allowDynamicFee: boolOf(f[9], "PoolDatum"),
  };
}

// ---------- orders (types.ak: OrderDatum, OrderStep, OrderRedeemer) ----------

/** OrderAuthorizationMethod: OAMSignature 0, OAMSpendScript 1, OAMWithdrawScript 2, OAMMintScript 3. */
export type OrderAuthorizationMethod = {
  type: "Signature" | "SpendScript" | "WithdrawScript" | "MintScript";
  hash: string;
};
const OAM_INDEX = { Signature: 0n, SpendScript: 1n, WithdrawScript: 2n, MintScript: 3n } as const;
const OAM_TYPES = ["Signature", "SpendScript", "WithdrawScript", "MintScript"] as const;

/** ExtraOrderDatum: EODNoDatum 0, EODDatumHash 1 [hash], EODInlineDatum 2 [hash]. */
export type ExtraOrderDatum =
  | { type: "NoDatum" }
  | { type: "DatumHash"; hash: string }
  | { type: "InlineDatum"; hash: string };

const extraOrderDatum = (e: ExtraOrderDatum) =>
  e.type === "NoDatum"
    ? Data.constr(0n, [])
    : Data.constr(e.type === "DatumHash" ? 1n : 2n, [Data.bytearray(e.hash)]);

function decodeExtraOrderDatum(d: Data.Data): ExtraOrderDatum {
  const c = constrOf(d, "ExtraOrderDatum");
  if (c.index === 0n) return { type: "NoDatum" };
  const hash = bytesOf(c.fields[0], "ExtraOrderDatum");
  if (c.index === 1n) return { type: "DatumHash", hash };
  if (c.index === 2n) return { type: "InlineDatum", hash };
  return fail("ExtraOrderDatum");
}

/**
 * The order steps fungi-fi builds. Other steps (exact-out swaps, stop-loss, …)
 * decode as `Other` so a batcher can skip them.
 *
 *   SwapExactIn = Constr 0 [a_to_b_direction, SwapAmountOption, minimum_receive, killable]
 *   Deposit  = Constr 4 [DepositAmountOption, minimum_lp, killable]
 *   Withdraw = Constr 5 [WithdrawAmountOption, minimum_asset_a, minimum_asset_b, killable]
 *   ZapOut   = Constr 6 [a_to_b_direction, WithdrawAmountOption, minimum_receive, killable]
 *   DAOSpecificAmount = Constr 0 [a, b]   DAOAll = Constr 1 [deducted_a, deducted_b]
 *   WAOSpecificAmount = Constr 0 [lp]     WAOAll = Constr 1 [deducted_lp]
 *   SAOSpecificAmount = Constr 0 [amount] SAOAll = Constr 1 [deducted_amount]
 */
export type OrderStep =
  | {
      type: "SwapExactIn";
      /** true: pay asset A, receive asset B; false: the reverse. */
      aToB: boolean;
      amount: { type: "Specific"; amountIn: bigint } | { type: "All"; deducted: bigint };
      minimumReceive: bigint;
      killable: boolean;
    }
  | {
      type: "Deposit";
      amount:
        | { type: "Specific"; amountA: bigint; amountB: bigint }
        | { type: "All"; deductedA: bigint; deductedB: bigint };
      minimumLp: bigint;
      killable: boolean;
    }
  | {
      type: "Withdraw";
      amount: { type: "Specific"; lp: bigint } | { type: "All"; deductedLp: bigint };
      minimumA: bigint;
      minimumB: bigint;
      killable: boolean;
    }
  | {
      type: "ZapOut";
      /** true: receive only asset B (the A share is swapped to B); false: only asset A. */
      aToB: boolean;
      amount: { type: "Specific"; lp: bigint } | { type: "All"; deductedLp: bigint };
      minimumReceive: bigint;
      killable: boolean;
    }
  | { type: "Other"; index: bigint };

function orderStep(s: OrderStep) {
  switch (s.type) {
    case "SwapExactIn":
      return Data.constr(0n, [
        bool(s.aToB),
        s.amount.type === "Specific"
          ? Data.constr(0n, [Data.int(s.amount.amountIn)])
          : Data.constr(1n, [Data.int(s.amount.deducted)]),
        Data.int(s.minimumReceive),
        bool(s.killable),
      ]);
    case "Deposit":
      return Data.constr(4n, [
        s.amount.type === "Specific"
          ? Data.constr(0n, [Data.int(s.amount.amountA), Data.int(s.amount.amountB)])
          : Data.constr(1n, [Data.int(s.amount.deductedA), Data.int(s.amount.deductedB)]),
        Data.int(s.minimumLp),
        bool(s.killable),
      ]);
    case "Withdraw":
      return Data.constr(5n, [
        s.amount.type === "Specific"
          ? Data.constr(0n, [Data.int(s.amount.lp)])
          : Data.constr(1n, [Data.int(s.amount.deductedLp)]),
        Data.int(s.minimumA),
        Data.int(s.minimumB),
        bool(s.killable),
      ]);
    case "ZapOut":
      return Data.constr(6n, [
        bool(s.aToB),
        s.amount.type === "Specific"
          ? Data.constr(0n, [Data.int(s.amount.lp)])
          : Data.constr(1n, [Data.int(s.amount.deductedLp)]),
        Data.int(s.minimumReceive),
        bool(s.killable),
      ]);
    case "Other":
      throw new Error(`order step ${s.index} is not built by fungi-fi`);
  }
}

function decodeOrderStep(d: Data.Data): OrderStep {
  const c = constrOf(d, "OrderStep");
  const f = c.fields;
  if (c.index === 0n && f.length === 4) {
    const opt = constrOf(f[1]!, "SwapAmountOption", undefined, 1);
    const x = intOf(opt.fields[0], "SwapExactIn");
    return {
      type: "SwapExactIn",
      aToB: boolOf(f[0], "SwapExactIn"),
      amount: opt.index === 0n ? { type: "Specific", amountIn: x } : { type: "All", deducted: x },
      minimumReceive: intOf(f[2], "SwapExactIn"),
      killable: boolOf(f[3], "SwapExactIn"),
    };
  }
  if (c.index === 4n && f.length === 3) {
    const opt = constrOf(f[0]!, "DepositAmountOption", undefined, 2);
    const [x, y] = [intOf(opt.fields[0], "Deposit"), intOf(opt.fields[1], "Deposit")];
    return {
      type: "Deposit",
      amount: opt.index === 0n ? { type: "Specific", amountA: x, amountB: y } : { type: "All", deductedA: x, deductedB: y },
      minimumLp: intOf(f[1], "Deposit"),
      killable: boolOf(f[2], "Deposit"),
    };
  }
  if (c.index === 5n && f.length === 4) {
    const opt = constrOf(f[0]!, "WithdrawAmountOption", undefined, 1);
    const x = intOf(opt.fields[0], "Withdraw");
    return {
      type: "Withdraw",
      amount: opt.index === 0n ? { type: "Specific", lp: x } : { type: "All", deductedLp: x },
      minimumA: intOf(f[1], "Withdraw"),
      minimumB: intOf(f[2], "Withdraw"),
      killable: boolOf(f[3], "Withdraw"),
    };
  }
  if (c.index === 6n && f.length === 4) {
    const opt = constrOf(f[1]!, "WithdrawAmountOption", undefined, 1);
    const x = intOf(opt.fields[0], "ZapOut");
    return {
      type: "ZapOut",
      aToB: boolOf(f[0], "ZapOut"),
      amount: opt.index === 0n ? { type: "Specific", lp: x } : { type: "All", deductedLp: x },
      minimumReceive: intOf(f[2], "ZapOut"),
      killable: boolOf(f[3], "ZapOut"),
    };
  }
  return { type: "Other", index: c.index };
}

/**
 * expiry_setting_opt = Some((expired_time, max_tip)). After `time` (POSIX ms)
 * no batch may apply the order, and anyone may return it to the refund
 * receiver, keeping at most `maxTip` lovelace of it for their trouble.
 */
export type OrderExpiry = { time: bigint; maxTip: bigint };

export type OrderDatum = {
  canceller: OrderAuthorizationMethod;
  refundReceiver: PlutusAddress;
  refundReceiverDatum: ExtraOrderDatum;
  successReceiver: PlutusAddress;
  successReceiverDatum: ExtraOrderDatum;
  lpAsset: Asset;
  step: OrderStep;
  maxBatcherFee: bigint;
  /** Absent: the order never expires (expiry_setting_opt = None). */
  expiry?: OrderExpiry;
};

/**
 * Option<(Int, Int)>. The deployed scripts were compiled by aiken v1.0.24,
 * which encodes a tuple as a list, so Some((t, tip)) = Constr 0 [[t, tip]].
 * Minswap's sample TypeScript (vendor/.../src/types/order.ts) writes
 * Constr 0 [t, tip] instead; run against the deployed scripts, that form
 * fails UnListData on every redeemer, owner cancel included
 * (spec/minswap-order-expiry.md), so it is refused here in both directions.
 */
const expirySetting = (e: OrderExpiry | undefined) =>
  e === undefined ? Data.constr(1n, []) : Data.constr(0n, [Data.list([Data.int(e.time), Data.int(e.maxTip)])]);

function decodeExpirySetting(d: Data.Data): OrderExpiry | undefined {
  const c = constrOf(d, "expiry_setting_opt");
  if (c.index === 1n && c.fields.length === 0) return undefined;
  if (c.index !== 0n) return fail("expiry_setting_opt");
  const tuple = c.fields[0];
  if (c.fields.length !== 1 || tuple === undefined || !Data.isList(tuple) || tuple.length !== 2) {
    throw new Error(
      "order expiry is not aiken's tuple-as-list encoding: the deployed order scripts cannot read it, so no batch or cancel can spend this order",
    );
  }
  return { time: intOf(tuple[0], "expiry"), maxTip: intOf(tuple[1], "expiry") };
}

/**
 * OrderDatum = Constr 0 [canceller, refund_receiver, refund_receiver_datum,
 * success_receiver, success_receiver_datum, lp_asset, step, max_batcher_fee,
 * expiry_setting_opt].
 */
export function orderDatum(o: OrderDatum) {
  if (o.expiry && (o.expiry.time < 0n || o.expiry.maxTip < 0n)) throw new Error("order expiry and max tip must be non-negative");
  const addr = (a: PlutusAddress) => address(a.payment, a.stake);
  return Data.constr(0n, [
    Data.constr(OAM_INDEX[o.canceller.type], [Data.bytearray(o.canceller.hash)]),
    addr(o.refundReceiver),
    extraOrderDatum(o.refundReceiverDatum),
    addr(o.successReceiver),
    extraOrderDatum(o.successReceiverDatum),
    asset(o.lpAsset),
    orderStep(o.step),
    Data.int(o.maxBatcherFee),
    expirySetting(o.expiry),
  ]);
}

/** Read an OrderDatum back (throws if it isn't one; unknown steps decode as `Other`). */
export function decodeOrderDatum(d: Data.Data): OrderDatum {
  const c = constrOf(d, "OrderDatum", 0n, 9);
  const f = c.fields;
  const oam = constrOf(f[0]!, "OrderAuthorizationMethod", undefined, 1);
  const type = OAM_TYPES[Number(oam.index)] ?? fail("OrderAuthorizationMethod");
  return {
    canceller: { type, hash: bytesOf(oam.fields[0], "OrderAuthorizationMethod") },
    refundReceiver: decodeAddress(f[1]!),
    refundReceiverDatum: decodeExtraOrderDatum(f[2]!),
    successReceiver: decodeAddress(f[3]!),
    successReceiverDatum: decodeExtraOrderDatum(f[4]!),
    lpAsset: decodeAsset(f[5]!),
    step: decodeOrderStep(f[6]!),
    maxBatcherFee: intOf(f[7], "OrderDatum"),
    expiry: decodeExpirySetting(f[8]!),
  };
}

/** OrderRedeemer: ApplyOrder 0, CancelOrderByOwner 1, CancelExpiredOrderByAnyone 2. */
export const OrderRedeemer = {
  ApplyOrder: () => Data.constr(0n, []),
  CancelOrderByOwner: () => Data.constr(1n, []),
  CancelExpiredOrderByAnyone: () => Data.constr(2n, []),
} as const;

/** UpdatePoolParametersAction: UpdatePoolFee 0, UpdateDynamicFee 1, UpdatePoolStakeCredential 2. */
export type UpdatePoolParametersAction = "UpdatePoolFee" | "UpdateDynamicFee" | "UpdatePoolStakeCredential";
const UPDATE_ACTIONS: readonly UpdatePoolParametersAction[] = [
  "UpdatePoolFee",
  "UpdateDynamicFee",
  "UpdatePoolStakeCredential",
];

/**
 * PoolRedeemer: Batching = Constr 0, UpdatePoolParameters = Constr 1 [action],
 * WithdrawFeeSharing = Constr 2 (types.ak).
 */
export const PoolRedeemer = {
  Batching: () => Data.constr(0n, []),
  UpdatePoolParameters: (action: UpdatePoolParametersAction) =>
    Data.constr(1n, [Data.constr(BigInt(UPDATE_ACTIONS.indexOf(action)), [])]),
  WithdrawFeeSharing: () => Data.constr(2n, []),
} as const;

export type DecodedPoolRedeemer =
  | { type: "Batching" }
  | { type: "UpdatePoolParameters"; action: UpdatePoolParametersAction }
  | { type: "WithdrawFeeSharing" };

/** Read a PoolRedeemer back (throws if it isn't one). */
export function decodePoolRedeemer(d: Data.Data): DecodedPoolRedeemer {
  const c = constrOf(d, "PoolRedeemer");
  if (c.index === 0n && c.fields.length === 0) return { type: "Batching" };
  if (c.index === 2n && c.fields.length === 0) return { type: "WithdrawFeeSharing" };
  if (c.index === 1n && c.fields.length === 1) {
    const a = constrOf(c.fields[0]!, "UpdatePoolParametersAction", undefined, 0);
    const action = UPDATE_ACTIONS[Number(a.index)];
    if (action === undefined) return fail("UpdatePoolParametersAction");
    return { type: "UpdatePoolParameters", action };
  }
  return fail("PoolRedeemer");
}

/**
 * PoolBatchingRedeemer = Constr 0 [batcher_index, orders_fee, input_indexes,
 * pool_input_indexes_opt, vol_fees]. For a single-pool batch the pool indexes
 * are None and vol_fees has one entry: None, or Some(vol fee numerator). The
 * validator adds the vol fee only when the pool's allow_dynamic_fee is True
 * (pool_validation.get_trading_fee_numerator).
 */
export const poolBatchingRedeemer = (r: {
  batcherIndex: bigint;
  ordersFee: readonly bigint[];
  inputIndexes: readonly number[];
  volFee?: bigint;
}) =>
  Data.constr(0n, [
    Data.int(r.batcherIndex),
    Data.list(r.ordersFee.map((x) => Data.int(x))),
    Data.bytearray(Bytes.toHex(Uint8Array.from(r.inputIndexes))),
    Data.constr(1n, []),
    Data.list([optionInt(r.volFee)]),
  ]);

export type DecodedPoolBatchingRedeemer = {
  batcherIndex: bigint;
  ordersFee: bigint[];
  inputIndexes: number[];
  poolInputIndexes?: number[]; // Some only in a multi-pool (routing) batch
  volFees: (bigint | undefined)[]; // one per pool
};

/** Read a PoolBatchingRedeemer back, e.g. from a mainnet batch (throws if it isn't one). */
export function decodePoolBatchingRedeemer(d: Data.Data): DecodedPoolBatchingRedeemer {
  const what = "PoolBatchingRedeemer";
  const c = constrOf(d, what, 0n, 5);
  const [idx, fees, inputs, poolOpt, vols] = c.fields;
  if (!fees || !Data.isList(fees) || !vols || !Data.isList(vols)) return fail(what);
  const indexes = (x: Data.Data | undefined) => Array.from(Bytes.fromHex(bytesOf(x, what)));
  const opt = constrOf(poolOpt!, what);
  return {
    batcherIndex: intOf(idx, what),
    ordersFee: fees.map((f) => intOf(f, what)),
    inputIndexes: indexes(inputs),
    poolInputIndexes: opt.index === 0n ? indexes(opt.fields[0]) : undefined,
    volFees: vols.map((v) => {
      const o = constrOf(v, what);
      if (o.index === 1n && o.fields.length === 0) return undefined;
      if (o.index === 0n && o.fields.length === 1) return intOf(o.fields[0], what);
      return fail(what);
    }),
  };
}

/** The batchers list of a GlobalSetting datum (only what a batcher needs). */
export function decodeGlobalSettingBatchers(d: Data.Data): OrderAuthorizationMethod[] {
  const c = constrOf(d, "GlobalSetting", 0n, 6);
  const list = c.fields[0];
  if (list === undefined || !Data.isList(list)) return fail("GlobalSetting");
  return list.map((m) => {
    const x = constrOf(m, "PoolAuthorizationMethod", undefined, 1);
    if (x.index > 2n) fail("PoolAuthorizationMethod");
    return { type: OAM_TYPES[Number(x.index)]!, hash: bytesOf(x.fields[0], "PoolAuthorizationMethod") };
  });
}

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

const PAM_TYPES = ["Signature", "SpendScript", "WithdrawScript"] as const;

const decodePoolAuthorizationMethod = (d: Data.Data): PoolAuthorizationMethod => {
  const x = constrOf(d, "PoolAuthorizationMethod", undefined, 1);
  const type = PAM_TYPES[Number(x.index)];
  if (type === undefined) return fail("PoolAuthorizationMethod");
  return { type, hash: bytesOf(x.fields[0], "PoolAuthorizationMethod") };
};

/** Read a whole GlobalSetting datum back (throws if it isn't one). */
export function decodeGlobalSetting(d: Data.Data): GlobalSetting {
  const c = constrOf(d, "GlobalSetting", 0n, 6);
  const [batchers, ...roles] = c.fields;
  if (batchers === undefined || !Data.isList(batchers)) return fail("GlobalSetting");
  const [poolFeeUpdater, feeSharingTaker, poolStakeKeyUpdater, poolDynamicFeeUpdater, admin] =
    roles.map(decodePoolAuthorizationMethod);
  return {
    batchers: batchers.map(decodePoolAuthorizationMethod),
    poolFeeUpdater: poolFeeUpdater!,
    feeSharingTaker: feeSharingTaker!,
    poolStakeKeyUpdater: poolStakeKeyUpdater!,
    poolDynamicFeeUpdater: poolDynamicFeeUpdater!,
    admin: admin!,
  };
}
