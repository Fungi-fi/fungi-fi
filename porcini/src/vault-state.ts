// Reading the vault from chain: its params, its datum, what Minswap returned, users'
// orders and the price feeds.
//
// The layouts are those of on-chain/lib/enoki/v2/datums.ak and v1/datums.ak, as
// off-chain/vault/data.ts encodes them: `@list` records are plain lists of their
// fields, and sums are constructors. Where everything is comes from the vault's record
// that the vault's CLI writes.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Address, Assets, Bytes, Data, InlineDatum, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import type { ProviderClient } from "./chain.js";
import type { Network } from "./config.js";
import type { Value } from "./quote.js";
import { DEFAULT_STRATEGY, type StrategyId } from "./strategies.js";
import type { OraclePrice, PendingOrder, PoolConfig, Rational, UserOrder, VaultDatum, VaultParams, VaultState } from "./vault.js";

// ---------- where it is ----------

/** There is no vault to read (yet), and what to do about it. */
export class NoVault extends Error {}

/** `onChain` in a vault's record (off-chain/vault/cli.ts). Tokens are units. */
export type VaultRecord = {
  paramsAddress: string;
  vaultAddress: string;
  orderAddress: string;
  feedsAddress: string;
  paramsToken: string;
  vaultToken: string;
  shareToken: string;
};
const FIELDS = ["paramsAddress", "vaultAddress", "orderAddress", "feedsAddress", "paramsToken", "vaultToken", "shareToken"] as const;

/** `vault.json` is the Balanced vault's, which was there before the others. */
export const vaultRecordPath = (projectDir: string, network: Network = "devnet", id: StrategyId = DEFAULT_STRATEGY) =>
  resolve(projectDir, `off-chain/minswap/deployed/${network}/${id === DEFAULT_STRATEGY ? "vault" : `vault-${id}`}.json`);

/** How to run one of the vault's commands for it. */
export const vaultCommand = (command: string, id: StrategyId) => `just -f off-chain/Justfile vault ${command}${id === DEFAULT_STRATEGY ? "" : ` --vault ${id}`}`;

/** The vault's record, or undefined if there is no vault yet. Throws if it's from before `onChain`. */
export function loadVaultRecord(projectDir: string, network: Network = "devnet", id: StrategyId = DEFAULT_STRATEGY): VaultRecord | undefined {
  const path = vaultRecordPath(projectDir, network, id);
  if (!existsSync(path)) return undefined;
  const { onChain } = JSON.parse(readFileSync(path, "utf-8")) as { onChain?: Partial<VaultRecord> };
  if (!onChain || FIELDS.some((f) => typeof onChain[f] !== "string")) {
    throw new NoVault(`${path} doesn't say where the vault is: run "${vaultCommand("status", id)}" once`);
  }
  return onChain as VaultRecord;
}

// ---------- Plutus data ----------

const fail = (what: string): never => {
  throw new Error(`not a ${what}`);
};
const list = (d: Data.Data | undefined, what: string, arity?: number): readonly Data.Data[] =>
  d !== undefined && Data.isList(d) && (arity === undefined || d.length === arity) ? d : fail(what);
const int = (d: Data.Data | undefined, what: string): bigint => (typeof d === "bigint" ? d : fail(what));
const bytes = (d: Data.Data | undefined, what: string): string => (d instanceof Uint8Array ? Bytes.toHex(d) : fail(what));
const constr = (d: Data.Data | undefined, what: string, arity?: number): Data.Constr =>
  d !== undefined && Data.isConstr(d) && (arity === undefined || d.fields.length === arity) ? d : fail(what);

/** [policy id, asset name] as a unit. */
const unit = (d: Data.Data | undefined): string => {
  const [policy, name] = list(d, "AssetClass", 2);
  return bytes(policy, "AssetClass") + bytes(name, "AssetClass");
};
const rational = (d: Data.Data | undefined): Rational => {
  const [num, den] = list(d, "Rational", 2);
  return { num: int(num, "Rational"), den: int(den, "Rational") };
};
const bool = (d: Data.Data | undefined) => constr(d, "Bool", 0).index === 1n;

function ledgerValue(d: Data.Data | undefined): Value {
  if (d === undefined || !Data.isMap(d)) return fail("Value");
  const out: Value = {};
  for (const [policy, names] of d.entries()) {
    if (!Data.isMap(names)) return fail("Value");
    const p = bytes(policy, "Value");
    for (const [name, q] of names.entries()) out[p === "" ? "lovelace" : p + bytes(name, "Value")] = int(q, "Value");
  }
  return out;
}

function poolConfig(d: Data.Data): PoolConfig {
  const f = list(d, "PoolConfig", 8);
  if (constr(f[0], "DexId", 0).index !== 0n) fail("DexId that Porcini knows (only Minswap V2)");
  const lpUnit = unit(f[2]);
  return { lpUnit, poolId: lpUnit.slice(56), token: unit(f[3]), oracleFeed: unit(f[4]), maxWeight: rational(f[6]), active: bool(f[7]) };
}

export function decodeParams(d: Data.Data): VaultParams {
  const what = "ParamsDatum";
  const f = list(d, what, 15);
  return {
    perfFee: rational(f[5]),
    pools: list(f[6], what).map(poolConfig),
    minBuffer: rational(f[7]),
    maxSlippage: rational(f[8]),
    maxOracleDev: rational(f[9]),
    maxDexFee: int(f[10], what),
    oracleMaxAge: int(f[11], what),
    escapeTimeout: int(f[13], what),
    paused: bool(f[14]),
  };
}

export function decodeVault(d: Data.Data): VaultDatum {
  const what = "VaultDatum";
  const f = list(d, what, 6);
  return {
    totalShares: int(f[0], what),
    nav: int(f[1], what),
    invested: int(f[2], what),
    cost: int(f[3], what),
    pending: list(f[4], what).map((p): PendingOrder => {
      const [sent, minReturn] = list(p, "PendingOrder", 2);
      return { sent: ledgerValue(sent), minReturn: ledgerValue(minReturn) };
    }),
    lastActivity: int(f[5], what),
  };
}

const checkCredential = (d: Data.Data | undefined) => {
  const c = constr(d, "Credential", 1);
  bytes(c.fields[0], "Credential");
  if (c.index > 1n) fail("Credential");
};
/** The vault's transactions leave out an order that pays an address that they can't read: so does this. */
function checkAddress(d: Data.Data | undefined) {
  const a = constr(d, "Address", 2);
  if (a.index !== 0n) fail("Address");
  checkCredential(a.fields[0]);
  const stake = constr(a.fields[1], "Address");
  if (stake.index === 1n) return;
  const inline = constr(stake.fields[0], "Address", 1);
  if (inline.index !== 0n) fail("Address"); // a pointer
  checkCredential(inline.fields[0]);
}

export function decodeUserOrder(d: Data.Data): Pick<UserOrder, "action" | "fee" | "minOut"> {
  const what = "Order";
  const f = list(d, what, 5);
  bytes(f[0], what);
  checkAddress(f[1]);
  const action = constr(f[2], "Action", 1);
  const amount = int(action.fields[0], "Action");
  if (action.index > 1n) fail("Action");
  return {
    action: action.index === 0n ? { type: "deposit", lovelace: amount } : { type: "withdraw", shares: amount },
    fee: int(f[3], what),
    minOut: int(f[4], what),
  };
}

export function decodePrice(d: Data.Data): OraclePrice {
  const [price, timestamp] = list(d, "OracleView", 2);
  return { ...rational(price), timestamp: int(timestamp, "OracleView") };
}

// ---------- reading ----------

const valueOf = (u: UTxO.UTxO): Value => {
  const out: Value = { lovelace: Assets.lovelaceOf(u.assets) };
  for (const x of Assets.getUnits(u.assets)) out[x] = Assets.getByUnit(u.assets, x);
  return out;
};
const refOf = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${Number(u.index)}`;
const datumOf = (u: UTxO.UTxO, what: string): Data.Data =>
  u.datumOption instanceof InlineDatum.InlineDatum ? u.datumOption.data : fail(`${what} with an inline datum`);
const holding = (utxos: readonly UTxO.UTxO[], token: string) => utxos.find((u) => Assets.getByUnit(u.assets, token) > 0n);

/** The vault as it is now, or undefined if it isn't on this chain. */
export async function readVault(client: Pick<ProviderClient, "getUtxos">, r: VaultRecord): Promise<VaultState | undefined> {
  const at = (address: string) => client.getUtxos(Address.fromBech32(address));
  const [atParams, atVault, atOrder, atFeeds] = await Promise.all([at(r.paramsAddress), at(r.vaultAddress), at(r.orderAddress), at(r.feedsAddress)]);
  const paramsUtxo = holding(atParams, r.paramsToken);
  const vaultUtxo = holding(atVault, r.vaultToken);
  if (!paramsUtxo || !vaultUtxo) return undefined;

  const params = decodeParams(datumOf(paramsUtxo, "params"));
  const { [r.vaultToken]: _, ...value } = valueOf(vaultUtxo);
  const orders: UserOrder[] = [];
  for (const u of atOrder) {
    try {
      orders.push({ ref: refOf(u), value: valueOf(u), ...decodeUserOrder(datumOf(u, "order")) });
    } catch {
      // Anyone can pay to this address
    }
  }
  const prices = new Map<number, OraclePrice>();
  for (const [index, p] of params.pools.entries()) {
    const feed = holding(atFeeds, p.oracleFeed);
    if (!feed) continue;
    try {
      prices.set(index, decodePrice(datumOf(feed, "price feed")));
    } catch {
      // As if it weren't there: it has to be published again
    }
  }
  return {
    ref: refOf(vaultUtxo),
    params,
    datum: decodeVault(datumOf(vaultUtxo, "vault")),
    value,
    shareToken: r.shareToken,
    // A datum hash can't be spent without its datum: never a return (txs.ts readVault)
    returns: atVault.filter((u) => u !== vaultUtxo && u.datumOption?._tag !== "DatumHash").map((u) => ({ ref: refOf(u), value: valueOf(u) })),
    orders,
    prices,
  };
}
