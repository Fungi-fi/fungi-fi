import "server-only";

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { Address, Bytes, Data, InlineDatum, KeyHash, ScriptHash, type UTxO } from "@evolution-sdk/evolution";

import type { Connection } from "@/lib/cardano/env";

// The fungi-fi vault (spec/vault.md), as a user sees it: where it is, what it's worth,
// and the orders that deposit into it and withdraw from it.
//
// Datum layouts are those of on-chain/lib/bonsai/v2/datums.ak, as off-chain/vault/data.ts
// encodes them: `@list` records are plain lists of their fields, and sums are
// constructors. Components share no code (AGENTS.md rule 5), so this is a port, like
// Porcini's src/vault-state.ts: keep it in step with off-chain/vault/data.ts.

// ── Where it is ──────────────────────────────────────────────────────────────

/** vault.json's `onChain` (off-chain/vault/cli.ts). Addresses in bech32, tokens as units. */
export interface VaultRecord {
  paramsAddress: string;
  vaultAddress: string;
  /** Where users' orders wait. */
  orderAddress: string;
  /** The protocol's desk: the price feeds, the role tokens and the reference scripts. */
  feedsAddress: string;
  paramsToken: string;
  vaultToken: string;
  shareToken: string;
}

const FIELDS = [
  "paramsAddress",
  "vaultAddress",
  "orderAddress",
  "feedsAddress",
  "paramsToken",
  "vaultToken",
  "shareToken",
] as const;

/** There is no vault to use (yet), and what to do about it. */
export class NoVault extends Error {}

/** `just vault setup` writes it: off-chain/minswap/deployed/<network>/vault.json, gitignored. */
export const vaultRecordPath = (conn: Connection) =>
  resolve(/*turbopackIgnore: true*/ conn.projectDir, "off-chain/minswap/deployed", conn.network, "vault.json");

export function loadVaultRecord(conn: Connection): VaultRecord {
  const path = vaultRecordPath(conn);
  if (!existsSync(path)) {
    throw new NoVault(
      conn.network === "devnet"
        ? "There's no vault on this devnet yet. Run `just -f off-chain/Justfile vault setup`."
        : `There's no vault on ${conn.network} yet (no ${path}).`,
    );
  }
  const { onChain } = JSON.parse(readFileSync(path, "utf-8")) as { onChain?: Partial<VaultRecord> };
  if (!onChain || FIELDS.some((f) => typeof onChain[f] !== "string")) {
    throw new NoVault("vault.json doesn't say where the vault is yet. Run `just -f off-chain/Justfile vault status` once.");
  }
  return onChain as VaultRecord;
}

// ── Plutus data ──────────────────────────────────────────────────────────────

const fail = (what: string): never => {
  throw new Error(`not a ${what}`);
};
const listOf = (d: Data.Data | undefined, what: string, arity?: number): readonly Data.Data[] =>
  d !== undefined && Data.isList(d) && (arity === undefined || d.length === arity) ? d : fail(what);
const intOf = (d: Data.Data | undefined, what: string): bigint => (d !== undefined && Data.isInt(d) ? d : fail(what));
const bytesOf = (d: Data.Data | undefined, what: string): string =>
  d !== undefined && Data.isBytes(d) ? Bytes.toHex(d) : fail(what);
const constrOf = (d: Data.Data | undefined, what: string, arity?: number): Data.Constr =>
  d !== undefined && Data.isConstr(d) && (arity === undefined || d.fields.length === arity) ? d : fail(what);

/** The parts of VaultDatum that a user's view needs. */
export interface VaultDatum {
  totalShares: bigint;
  /** NAV at the latest `settle`. */
  nav: bigint;
}

/** VaultDatum = [total_shares, nav, invested, cost, pending, last_activity]. */
export function decodeVaultDatum(d: Data.Data): VaultDatum {
  const f = listOf(d, "VaultDatum", 6);
  return { totalShares: intOf(f[0], "VaultDatum"), nav: intOf(f[1], "VaultDatum") };
}

/** ParamsDatum has 15 fields; `paused` is the last. */
export function decodeParamsPaused(d: Data.Data): boolean {
  const f = listOf(d, "ParamsDatum", 15);
  return constrOf(f[14], "Bool", 0).index === 1n;
}

// Address = Constr 0 [payment credential, Option<StakingCredential>]
// Credential: VerificationKey = Constr 0, Script = Constr 1. Some = Constr 0, None = Constr 1.
// StakingCredential: StakingHash = Constr 0 [Credential].

function credential(c: KeyHash.KeyHash | ScriptHash.ScriptHash): Data.Data {
  return c._tag === "KeyHash"
    ? Data.constr(0n, [Data.bytearray(KeyHash.toHex(c))])
    : Data.constr(1n, [Data.bytearray(ScriptHash.toHex(c))]);
}

/** A ledger address as the Plutus Address a datum carries (off-chain: plutusAddressOf + address). */
export function plutusAddress(a: Address.Address): Data.Data {
  const stake = a.stakingCredential;
  return Data.constr(0n, [
    credential(a.paymentCredential),
    stake ? Data.constr(0n, [Data.constr(0n, [credential(stake)])]) : Data.constr(1n, []),
  ]);
}

/** Action: Deposit = Constr 0 [lovelace], Withdraw = Constr 1 [shares]. */
export type UserAction = { type: "Deposit"; lovelace: bigint } | { type: "Withdraw"; shares: bigint };

export interface UserOrder {
  /** Payment key hash that can cancel, in hex. */
  owner: string;
  action: UserAction;
  /** Lovelace the manager keeps. */
  fee: bigint;
  /** Least shares (deposit) or lovelace (withdrawal) the order accepts. */
  minOut: bigint;
}

/** Order = [owner, payout, action, fee, min_out] (off-chain: userOrderDatum). */
export function userOrderDatum(o: UserOrder & { payout: Address.Address }): Data.Data {
  return Data.list([
    Data.bytearray(o.owner),
    plutusAddress(o.payout),
    o.action.type === "Deposit"
      ? Data.constr(0n, [Data.int(o.action.lovelace)])
      : Data.constr(1n, [Data.int(o.action.shares)]),
    Data.int(o.fee),
    Data.int(o.minOut),
  ]);
}

/** The fields of an order that the page shows. Throws on anything that isn't an order. */
export function decodeUserOrder(d: Data.Data): UserOrder {
  const f = listOf(d, "Order", 5);
  const action = constrOf(f[2], "Action", 1);
  const amount = intOf(action.fields[0], "Action");
  if (action.index > 1n) fail("Action");
  return {
    owner: bytesOf(f[0], "Order"),
    action: action.index === 0n ? { type: "Deposit", lovelace: amount } : { type: "Withdraw", shares: amount },
    fee: intOf(f[3], "Order"),
    minOut: intOf(f[4], "Order"),
  };
}

/** OrderRedeemer: Fill = Constr 0, Cancel = Constr 1. */
export const CANCEL_REDEEMER = Data.constr(1n, []);

export const inline = (data: Data.Data) => new InlineDatum.InlineDatum({ data });

export const inlineData = (u: UTxO.UTxO): Data.Data | undefined =>
  u.datumOption?._tag === "InlineDatum" ? u.datumOption.data : undefined;

// ── Order amounts (off-chain/vault/cli.ts and txs.ts) ────────────────────────

/** What the manager keeps for filling an order (`FEE` in off-chain/vault/cli.ts). */
export const ORDER_FEE = 1_000_000n;
/** Ada that goes through an order and back to the user, carrying the shares or the Ada. */
export const ORDER_ADA = 2_000_000n;

// ── Porcini (optional) ───────────────────────────────────────────────────────

/** The part of Porcini's GET /vault that the page shows. Amounts are integer strings. */
interface PorciniVault {
  network: string;
  nav: string | null;
  problem: string | null;
  cash: string;
  paused: boolean;
}

/**
 * The vault's value now, as the next `settle` would find it, from Porcini. undefined if
 * Porcini isn't running: the page then shows the NAV of the latest `settle`.
 */
export async function fetchPorciniVault(baseUrl: string): Promise<PorciniVault | undefined> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/vault`, {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return undefined;
    return (await res.json()) as PorciniVault;
  } catch {
    return undefined;
  }
}
