// A script as the user's wallet on Minswap DEX V2 (spec/minswap-script-owner.md).
//
// The owner is fungi-fi's txValidator (on-chain/validators/txvalidator.ak): a
// PlutusV3 spend validator that always succeeds and never reads its datum, so
// it can spend UTxOs with no datum, a datum hash or an inline datum. It stands
// in for the fungi-fi vault until that validator exists: anyone can spend from
// it, so it is for the devnet and tests only.
//
// The fungi-fi protocol wallet (MNEMONIC account 4, devnet-traders.ts) is
// always the key wallet behind the script: it funds the script (outputs with no
// datum), and builds, signs and pays the fee and collateral of every
// transaction the script makes. The script owns the funds: an order is funded
// from the script's UTxOs, names the script as its canceller (OAMSpendScript)
// and pays its result back to the script with the receiver datum chosen here.
//
// Pure helpers only (no network): loading the script from the project's
// blueprint, the script's address, receiver datums, the local datum store and
// choosing which of the script's UTxOs fund a transaction. The builders that
// use them are in txs.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import {
  Address,
  Assets,
  Bytes,
  Data,
  DatumHash,
  InlineDatum,
  PlutusV3,
  ScriptHash,
  TransactionHash,
  type UTxO,
} from "@evolution-sdk/evolution";

import type { ExtraOrderDatum } from "./data.js";
import { traderAccounts } from "./devnet-traders.js";
import type { Value } from "./liquidity.js";
import { loadTokenConfig } from "./test-tokens.js";

/**
 * The fungi-fi protocol wallet's MNEMONIC account: the account after the
 * liquidity provider (4), as devnet-traders.ts reserves it. It funds the
 * script and pays every fee for it; no other account does.
 */
export const protocolAccount = () => traderAccounts(loadTokenConfig()).protocolAccount;

/** The project's blueprint (written by the on-chain `just build`). */
export const PROJECT_BLUEPRINT = fileURLToPath(new URL("../../blueprint/plutus.json", import.meta.url));

/** The txValidator's spend handler in the blueprint. */
export const TX_VALIDATOR_TITLE = "txvalidator.txValidator.spend";

/** The txValidator ignores its redeemer; this is what we send. */
export const OWNER_SPEND_REDEEMER = Data.constr(0n, []);

/** The datum a receiver gets when none is given: Constr 0 []. */
export const DEFAULT_RECEIVER_DATUM: Data.Data = Data.constr(0n, []);

/** How an order's (or a funding output's) datum reaches the script. */
export type DatumMode = "none" | "hash" | "inline";
export const DATUM_MODES: readonly DatumMode[] = ["none", "hash", "inline"];

/** The script, its hash and the address it owns funds at. */
export type ScriptOwner = {
  script: PlutusV3.PlutusV3;
  hash: string;
  address: Address.Address;
};

type BlueprintFile = { validators: { title: string; compiledCode: string; hash?: string }[] };

/**
 * The txValidator from the project's blueprint, or why it isn't there. The
 * blueprint only exists after an on-chain build, so a missing file is a reason,
 * not a crash (AGENTS.md golden rule 2).
 */
export function loadTxValidator(
  path = PROJECT_BLUEPRINT,
): { ok: true; script: PlutusV3.PlutusV3 } | { ok: false; reason: string } {
  if (!existsSync(path)) {
    return { ok: false, reason: `${path} is missing: build the on-chain component first (just -f on-chain/Justfile build)` };
  }
  const bp = JSON.parse(readFileSync(path, "utf-8")) as BlueprintFile;
  const v = bp.validators.find((x) => x.title === TX_VALIDATOR_TITLE);
  if (!v) {
    return {
      ok: false,
      reason: `${TX_VALIDATOR_TITLE} is not in ${path}: rebuild the on-chain component (just -f on-chain/Justfile build)`,
    };
  }
  // An unparameterised validator's compiledCode is already the script as
  // PlutusV3 takes it (the hash check below confirms it).
  const script = new PlutusV3.PlutusV3({ bytes: Bytes.fromHex(v.compiledCode) });
  if (v.hash && ScriptHash.toHex(ScriptHash.fromScript(script)) !== v.hash) {
    throw new Error(`${TX_VALIDATOR_TITLE}: the script's hash doesn't match the blueprint's ${v.hash}`);
  }
  return { ok: true, script };
}

/**
 * The script's address: its hash as the payment credential, with an optional
 * stake credential (none by default: an enterprise address, so its orders go
 * to the enterprise order address, as orderAddressFor does for any owner).
 */
export function scriptOwner(
  script: PlutusV3.PlutusV3,
  networkId: number,
  stake?: Address.Address["stakingCredential"],
): ScriptOwner {
  const hash = ScriptHash.fromScript(script);
  return {
    script,
    hash: ScriptHash.toHex(hash),
    address: new Address.Address({ networkId, paymentCredential: hash, stakingCredential: stake }),
  };
}

// ---------------------------------------------------------------------------
// Datums
// ---------------------------------------------------------------------------

/**
 * A datum's hash, as the ledger and Minswap compute it: blake2b-256 of its
 * CBOR. Minswap's InlineDatum check re-serialises the inline datum on chain
 * (builtin.serialise_data), which is the encoding used here (indefinite lists
 * and constructor fields, definite when empty). Keep receiver datums to
 * constructors, lists, integers and bytes: Plutus encodes maps differently.
 */
export const datumHashHex = (d: Data.Data) => DatumHash.toHex(Data.toDatumHash(d));

/** The ExtraOrderDatum an order commits to for a receiver datum mode. */
export function extraOrderDatum(mode: DatumMode, datum: Data.Data = DEFAULT_RECEIVER_DATUM): ExtraOrderDatum {
  if (mode === "none") return { type: "NoDatum" };
  return { type: mode === "hash" ? "DatumHash" : "InlineDatum", hash: datumHashHex(datum) };
}

/** Full datums by hash: what a batcher or canceller needs for an InlineDatum receiver. */
export type DatumResolver = (hash: string) => Data.Data | undefined;

/**
 * The datum an output to `receiver` must carry for the order validator
 * (order_validation.validate_order_receiver): nothing for a key receiver; for
 * a script receiver NoDatum → none, DatumHash h → the hash h, InlineDatum h →
 * the full datum whose hash is h, which the order only commits to by hash, so
 * it comes from `resolve`.
 */
export function receiverOutputDatum(
  receiverIsScript: boolean,
  extra: ExtraOrderDatum,
  resolve: DatumResolver | undefined,
): DatumHash.DatumHash | InlineDatum.InlineDatum | undefined {
  if (!receiverIsScript || extra.type === "NoDatum") return undefined;
  if (extra.type === "DatumHash") return DatumHash.fromHex(extra.hash);
  const d = resolve?.(extra.hash);
  if (d === undefined) {
    throw new Error(
      `the receiver's inline datum (hash ${extra.hash}) is unknown here: the order only commits to its hash. ` +
        "Record it in the datum store (it is written when the order is placed from this machine).",
    );
  }
  if (datumHashHex(d) !== extra.hash) throw new Error(`the datum store's datum for ${extra.hash} hashes to ${datumHashHex(d)}`);
  return new InlineDatum.InlineDatum({ data: d });
}

// ---------------------------------------------------------------------------
// The datum store: full datums by hash, kept per network
// ---------------------------------------------------------------------------
//
// An order with a DatumHash or InlineDatum receiver commits only to the hash,
// and a UTxO locked with a datum hash can only be spent with the full datum in
// the transaction. Nothing on chain holds those datums, so the machine that
// creates them records them here, and the batcher, the expired-order canceller
// and the script's own spends read them back.

export const datumStorePath = (network: string) =>
  fileURLToPath(new URL(`./deployed/${network}/datums.json`, import.meta.url));

/** Hash → CBOR hex. */
export type DatumStore = Record<string, string>;

export function loadDatumStore(path: string): DatumStore {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as DatumStore) : {};
}

/** Add datums to the store at `path` (creating it); returns their hashes. */
export function recordDatums(path: string, datums: readonly Data.Data[]): string[] {
  const store = loadDatumStore(path);
  const hashes = datums.map((d) => {
    const h = datumHashHex(d);
    store[h] = Data.toCBORHex(d);
    return h;
  });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(store, null, 2) + "\n");
  return hashes;
}

export const storeResolver =
  (store: DatumStore): DatumResolver =>
  (hash) => {
    const hex = store[hash];
    return hex === undefined ? undefined : Data.fromCBORHex(hex);
  };

/**
 * The datum the ledger needs to spend `u`: for a datum-hash UTxO, the full
 * datum (from `resolve`); none otherwise. Undefined datum for a hash means the
 * UTxO can't be spent from here.
 */
export function spendDatum(u: UTxO.UTxO, resolve: DatumResolver): { needed: boolean; datum?: Data.Data } {
  if (u.datumOption?._tag !== "DatumHash") return { needed: false };
  return { needed: true, datum: resolve(DatumHash.toHex(u.datumOption)) };
}

// ---------------------------------------------------------------------------
// Choosing the script's UTxOs to fund a transaction
// ---------------------------------------------------------------------------

const valueOf = (u: UTxO.UTxO): Value =>
  Object.fromEntries(Assets.getUnits(u.assets).map((unit) => [unit, Assets.getByUnit(u.assets, unit)]));

export function addValues(...vs: Value[]): Value {
  const out: Value = {};
  for (const v of vs) for (const [k, q] of Object.entries(v)) out[k] = (out[k] ?? 0n) + q;
  return out;
}

/** a − b, refusing to go negative; zero entries are dropped. */
export function subtractValue(a: Value, b: Value): Value {
  const out: Value = { ...a };
  for (const [k, q] of Object.entries(b)) {
    const r = (out[k] ?? 0n) - q;
    if (r < 0n) throw new Error(`short of ${k}: need ${q}, have ${out[k] ?? 0n}`);
    out[k] = r;
  }
  for (const k of Object.keys(out)) if (out[k] === 0n) delete out[k];
  return out;
}

const ref = (u: UTxO.UTxO) => `${TransactionHash.toHex(u.transactionId)}#${u.index}`;

/**
 * The script's UTxOs that cover `need`, and what is left over (which goes back
 * to the script). Tokens first, each from the UTxOs holding most of it, then
 * lovelace from the largest. `spendable` leaves out UTxOs that can't be spent
 * here (a datum hash whose datum is unknown). `always` UTxOs are taken first
 * (for example the one input that authorises a cancel).
 */
export function selectOwnerUtxos(
  utxos: readonly UTxO.UTxO[],
  need: Value,
  opts: { spendable?: (u: UTxO.UTxO) => boolean; always?: readonly UTxO.UTxO[] } = {},
): { selected: UTxO.UTxO[]; total: Value; leftover: Value } {
  const pool = utxos.filter((u) => opts.spendable?.(u) ?? true);
  const selected: UTxO.UTxO[] = [...(opts.always ?? [])];
  const taken = new Set(selected.map(ref));
  let total = addValues(...selected.map(valueOf));

  const units = Object.keys(need).filter((k) => need[k]! > 0n);
  const order = [...units.filter((k) => k !== "lovelace"), ...units.filter((k) => k === "lovelace")];
  for (const unit of order) {
    const candidates = pool
      .filter((u) => !taken.has(ref(u)))
      .map((u) => ({ u, q: valueOf(u)[unit] ?? 0n }))
      .filter((c) => c.q > 0n)
      .sort((x, y) => (y.q > x.q ? 1 : y.q < x.q ? -1 : 0));
    for (const c of candidates) {
      if ((total[unit] ?? 0n) >= need[unit]!) break;
      selected.push(c.u);
      taken.add(ref(c.u));
      total = addValues(total, valueOf(c.u));
    }
    if ((total[unit] ?? 0n) < need[unit]!) {
      throw new Error(
        `the script holds ${total[unit] ?? 0n} ${unit} in spendable UTxOs, ${need[unit]} needed` +
          (pool.length < utxos.length ? ` (${utxos.length - pool.length} UTxO(s) skipped: datum hash with no known datum)` : "") +
          ". Fund it: just -f off-chain/Justfile minswap-script-wallet fund …",
      );
    }
  }
  return { selected, total, leftover: subtractValue(total, need) };
}
