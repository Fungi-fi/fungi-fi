// Plutus data of the vault (spec/vault.md): datums and redeemers of Bonsai v2.
//
// Field order follows on-chain/lib/bonsai/v2/datums.ak and v1/datums.ak, which are
// the source of truth: `@list` records are plain lists of their fields, sums are
// constructors, and an asset class is the list [policy id, asset name].
import { Bytes, Data } from "@evolution-sdk/evolution";

import {
  address,
  bool,
  credential,
  decodeAddress,
  type Asset,
  type CredentialHash,
  type PlutusAddress,
} from "../minswap/data.js";
import type { Value } from "../minswap/liquidity.js";

export type Rational = { num: bigint; den: bigint };

// ---------- reading ----------

const fail = (what: string): never => {
  throw new Error(`not a ${what}`);
};
const listOf = (d: Data.Data | undefined, what: string, arity?: number): readonly Data.Data[] => {
  if (d === undefined || !Data.isList(d) || (arity !== undefined && d.length !== arity)) return fail(what);
  return d;
};
const intOf = (d: Data.Data | undefined, what: string): bigint => (d !== undefined && Data.isInt(d) ? d : fail(what));
const bytesOf = (d: Data.Data | undefined, what: string): string =>
  d !== undefined && Data.isBytes(d) ? Bytes.toHex(d) : fail(what);
const constrOf = (d: Data.Data | undefined, what: string, arity?: number) => {
  if (d === undefined || !Data.isConstr(d) || (arity !== undefined && d.fields.length !== arity)) return fail(what);
  return d;
};

// ---------- shared encodings ----------

/** AssetClass = [policy id, asset name]: not Minswap's `Asset`, which is a constructor. */
export const assetClass = (a: Asset) => Data.list([Data.bytearray(a.policyId), Data.bytearray(a.tokenName)]);
const decodeAssetClass = (d: Data.Data | undefined): Asset => {
  const [p, n] = listOf(d, "AssetClass", 2);
  return { policyId: bytesOf(p, "AssetClass"), tokenName: bytesOf(n, "AssetClass") };
};

export const rational = (r: Rational) => Data.list([Data.int(r.num), Data.int(r.den)]);
const decodeRational = (d: Data.Data | undefined): Rational => {
  const [n, m] = listOf(d, "Rational", 2);
  return { num: intOf(n, "Rational"), den: intOf(m, "Rational") };
};

const option = (d: Data.Data | undefined) => (d === undefined ? Data.constr(1n, []) : Data.constr(0n, [d]));
const ints = (xs: readonly (number | bigint)[]) => Data.list(xs.map((x) => Data.int(BigInt(x))));

/**
 * A value the way the ledger gives it to scripts: a map of maps, sorted by policy and
 * then by name, lovelace first under the empty policy, and nothing that is zero. The
 * vault compares datums for equality, so the order matters.
 */
export function ledgerValue(v: Value): Data.Data {
  const policies = new Map<string, [string, bigint][]>();
  const units = Object.entries(v)
    .filter(([, q]) => q !== 0n)
    .map(([unit, q]) => (unit === "lovelace" ? (["", "", q] as const) : ([unit.slice(0, 56), unit.slice(56), q] as const)))
    .sort(([p, n], [q, m]) => (p !== q ? (p < q ? -1 : 1) : n < m ? -1 : 1));
  for (const [policy, name, q] of units) policies.set(policy, [...(policies.get(policy) ?? []), [name, q]]);
  return Data.map(
    [...policies].map(([policy, names]) => [
      Data.bytearray(policy),
      Data.map(names.map(([name, q]) => [Data.bytearray(name), Data.int(q)])),
    ]),
  );
}

function decodeLedgerValue(d: Data.Data | undefined): Value {
  if (d === undefined || !Data.isMap(d)) return fail("Value");
  const out: Value = {};
  for (const [policy, names] of d.entries()) {
    if (!Data.isMap(names)) return fail("Value");
    const p = bytesOf(policy, "Value");
    for (const [name, q] of names.entries()) out[p === "" ? "lovelace" : p + bytesOf(name, "Value")] = intOf(q, "Value");
  }
  return out;
}

// ---------- params ----------

/** An ADA/`assetB` pool the vault may use. Its position in the params is its index. */
export type PoolConfig = {
  poolNft: Asset;
  lpAsset: Asset;
  assetB: Asset;
  oracleFeed: Asset;
  orderAddress: PlutusAddress;
  maxWeight: Rational;
  active: boolean;
};

export type ParamsDatum = {
  /** Script hashes that control the vault. */
  actions: string[];
  adminAt: Asset;
  managerAt: Asset;
  treasury: PlutusAddress;
  /** Who cancels DEX orders; undefined is a key of the manager. */
  dexOwner?: CredentialHash;
  perfFee: Rational;
  pools: PoolConfig[];
  minBuffer: Rational;
  maxSlippage: Rational;
  maxOracleDev: Rational;
  maxDexFee: bigint;
  oracleMaxAge: bigint;
  maxRangeWidth: bigint;
  escapeTimeout: bigint;
  paused: boolean;
};

const addr = (a: PlutusAddress) => address(a.payment, a.stake);

/** DexId: MinswapV2 = Constr 0. */
const MINSWAP_V2 = () => Data.constr(0n, []);

const poolConfig = (p: PoolConfig) =>
  Data.list([
    MINSWAP_V2(),
    assetClass(p.poolNft),
    assetClass(p.lpAsset),
    assetClass(p.assetB),
    assetClass(p.oracleFeed),
    addr(p.orderAddress),
    rational(p.maxWeight),
    bool(p.active),
  ]);

export const paramsDatum = (p: ParamsDatum) =>
  Data.list([
    Data.list(p.actions.map((h) => Data.bytearray(h))),
    assetClass(p.adminAt),
    assetClass(p.managerAt),
    addr(p.treasury),
    option(p.dexOwner && credential(p.dexOwner.type, p.dexOwner.hash)),
    rational(p.perfFee),
    Data.list(p.pools.map(poolConfig)),
    rational(p.minBuffer),
    rational(p.maxSlippage),
    rational(p.maxOracleDev),
    Data.int(p.maxDexFee),
    Data.int(p.oracleMaxAge),
    Data.int(p.maxRangeWidth),
    Data.int(p.escapeTimeout),
    bool(p.paused),
  ]);

const decodeBool = (d: Data.Data | undefined) => constrOf(d, "Bool", 0).index === 1n;

function decodePoolConfig(d: Data.Data): PoolConfig {
  const what = "PoolConfig";
  const f = listOf(d, what, 8);
  if (constrOf(f[0], "DexId", 0).index !== 0n) fail("DexId that fungi-fi knows (only Minswap V2)");
  return {
    poolNft: decodeAssetClass(f[1]),
    lpAsset: decodeAssetClass(f[2]),
    assetB: decodeAssetClass(f[3]),
    oracleFeed: decodeAssetClass(f[4]),
    orderAddress: decodeAddress(f[5]!),
    maxWeight: decodeRational(f[6]),
    active: decodeBool(f[7]),
  };
}

export function decodeParamsDatum(d: Data.Data): ParamsDatum {
  const what = "ParamsDatum";
  const f = listOf(d, what, 15);
  const owner = constrOf(f[4], what);
  let dexOwner: CredentialHash | undefined;
  if (owner.index === 0n) {
    const c = constrOf(owner.fields[0], "Credential", 1);
    dexOwner = { type: c.index === 0n ? "Key" : "Script", hash: bytesOf(c.fields[0], "Credential") };
  }
  return {
    actions: listOf(f[0], what).map((h) => bytesOf(h, what)),
    adminAt: decodeAssetClass(f[1]),
    managerAt: decodeAssetClass(f[2]),
    treasury: decodeAddress(f[3]!),
    dexOwner,
    perfFee: decodeRational(f[5]),
    pools: listOf(f[6], what).map(decodePoolConfig),
    minBuffer: decodeRational(f[7]),
    maxSlippage: decodeRational(f[8]),
    maxOracleDev: decodeRational(f[9]),
    maxDexFee: intOf(f[10], what),
    oracleMaxAge: intOf(f[11], what),
    maxRangeWidth: intOf(f[12], what),
    escapeTimeout: intOf(f[13], what),
    paused: decodeBool(f[14]),
  };
}

// ---------- vault ----------

export type PendingOrder = { sent: Value; minReturn: Value };

export type VaultDatum = {
  totalShares: bigint;
  nav: bigint;
  invested: bigint;
  cost: bigint;
  /** The DEX orders in flight, latest first. */
  pending: PendingOrder[];
  lastActivity: bigint;
};

export const vaultDatum = (v: VaultDatum) =>
  Data.list([
    Data.int(v.totalShares),
    Data.int(v.nav),
    Data.int(v.invested),
    Data.int(v.cost),
    Data.list(v.pending.map((p) => Data.list([ledgerValue(p.sent), ledgerValue(p.minReturn)]))),
    Data.int(v.lastActivity),
  ]);

export function decodeVaultDatum(d: Data.Data): VaultDatum {
  const what = "VaultDatum";
  const f = listOf(d, what, 6);
  return {
    totalShares: intOf(f[0], what),
    nav: intOf(f[1], what),
    invested: intOf(f[2], what),
    cost: intOf(f[3], what),
    pending: listOf(f[4], what).map((p) => {
      const [sent, minReturn] = listOf(p, "PendingOrder", 2);
      return { sent: decodeLedgerValue(sent), minReturn: decodeLedgerValue(minReturn) };
    }),
    lastActivity: intOf(f[5], what),
  };
}

// ---------- users' orders ----------

/** Action: Deposit 0 [lovelace], Withdraw 1 [shares]. */
export type UserAction = { type: "Deposit"; lovelace: bigint } | { type: "Withdraw"; shares: bigint };

export type UserOrder = {
  /** Key hash that can cancel. */
  owner: string;
  payout: PlutusAddress;
  action: UserAction;
  fee: bigint;
  minOut: bigint;
};

export const userOrderDatum = (o: UserOrder) =>
  Data.list([
    Data.bytearray(o.owner),
    addr(o.payout),
    o.action.type === "Deposit" ? Data.constr(0n, [Data.int(o.action.lovelace)]) : Data.constr(1n, [Data.int(o.action.shares)]),
    Data.int(o.fee),
    Data.int(o.minOut),
  ]);

export function decodeUserOrder(d: Data.Data): UserOrder {
  const what = "Order";
  const f = listOf(d, what, 5);
  const action = constrOf(f[2], "Action", 1);
  const amount = intOf(action.fields[0], "Action");
  if (action.index > 1n) fail("Action");
  return {
    owner: bytesOf(f[0], what),
    payout: decodeAddress(f[1]!),
    action: action.index === 0n ? { type: "Deposit", lovelace: amount } : { type: "Withdraw", shares: amount },
    fee: intOf(f[3], what),
    minOut: intOf(f[4], what),
  };
}

export const UserOrderRedeemer = {
  Fill: () => Data.constr(0n, []),
  Cancel: () => Data.constr(1n, []),
} as const;

// ---------- redeemers ----------

/** Positions in the sorted reference inputs, the sorted inputs and the outputs. */
export type Indices = { paramsRef: number; vaultIn: number; vaultOut: number };
const indices = (i: Indices) => ints([i.paramsRef, i.vaultIn, i.vaultOut]);

/** For the vault, to spend and to mint: where the params are. */
export const vaultRedeemer = (paramsRef: number) => Data.int(BigInt(paramsRef));

/** For scripts whose redeemer is ignored. */
export const UNIT = Data.constr(0n, []);

export type DexOrderOut = { poolIdx: number; poolRef: number; oracleRef: number; position: bigint };

export type Valuation = { poolIdx: number; poolRef: number; oracleRef: number; value: bigint };
const valuations = (vs: readonly Valuation[]) => Data.list(vs.map((v) => ints([v.poolIdx, v.poolRef, v.oracleRef, v.value])));

export const rebalanceRedeemer = (r: {
  indices: Indices;
  managerIn?: number;
  treasuryOut: number;
  returns: readonly number[];
  orders: readonly DexOrderOut[];
  /** What the vault holds, to pay the performance fee. Without it, no fee is paid. */
  valuations?: readonly Valuation[];
}) =>
  Data.list([
    indices(r.indices),
    option(r.managerIn === undefined ? undefined : Data.int(BigInt(r.managerIn))),
    Data.int(BigInt(r.treasuryOut)),
    ints(r.returns),
    Data.list(r.orders.map((o) => ints([o.poolIdx, o.poolRef, o.oracleRef, o.position]))),
    option(r.valuations && valuations(r.valuations)),
  ]);

export const settleRedeemer = (r: { indices: Indices; managerIn: number; valuations: readonly Valuation[] }) =>
  Data.list([
    indices(r.indices),
    Data.int(BigInt(r.managerIn)),
    valuations(r.valuations),
  ]);

export const exitRedeemer = (r: { indices: Indices; shares: bigint }) =>
  Data.list([indices(r.indices), Data.int(r.shares)]);

// ---------- oracle (placeholder format: lib/bonsai/v1/oracle.ak) ----------

/** Lovelace per base unit of the asset, and when it was published (POSIX ms). */
export type OracleView = { price: Rational; timestamp: bigint };

export const oracleDatum = (o: OracleView) => Data.list([rational(o.price), Data.int(o.timestamp)]);

export function decodeOracleDatum(d: Data.Data): OracleView {
  const [price, timestamp] = listOf(d, "OracleView", 2);
  return { price: decodeRational(price), timestamp: intOf(timestamp, "OracleView") };
}
