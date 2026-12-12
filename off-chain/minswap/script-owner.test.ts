// Offline checks for a script as the owner of Minswap orders
// (spec/minswap-script-owner.md): the txValidator from the project's
// blueprint, receiver datums as Minswap's order validator checks them, the
// datum store, and choosing the script's UTxOs. No wallet, no devnet.
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Address, Assets, Data, DatumHash, InlineDatum, ScriptHash, TransactionHash, UTxO } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import {
  datumHashHex,
  DEFAULT_RECEIVER_DATUM,
  extraOrderDatum,
  loadDatumStore,
  loadTxValidator,
  PROJECT_BLUEPRINT,
  protocolAccount,
  receiverOutputDatum,
  recordDatums,
  scriptOwner,
  selectOwnerUtxos,
  spendDatum,
  storeResolver,
  TX_VALIDATOR_TITLE,
} from "./script-owner.js";
import { toAssets } from "./txs.js";

const SCRIPT = "44".repeat(28);
const TOKEN = "aa".repeat(28) + "01";
const LP = "cc".repeat(28) + "dd".repeat(32);

function utxo(n: number, value: Record<string, bigint>, datumOption?: UTxO.UTxO["datumOption"]) {
  return new UTxO.UTxO({
    transactionId: TransactionHash.fromHex(n.toString(16).padStart(64, "0")),
    index: 0n,
    address: new Address.Address({ networkId: 0, paymentCredential: ScriptHash.fromHex(SCRIPT) }),
    assets: toAssets(value),
    datumOption,
  });
}

const hasBlueprint = existsSync(PROJECT_BLUEPRINT);

describe("the txValidator from blueprint/plutus.json", () => {
  it.skipIf(!hasBlueprint)("loads as PlutusV3 with the blueprint's hash", () => {
    const bp = JSON.parse(readFileSync(PROJECT_BLUEPRINT, "utf-8")) as { validators: { title: string; hash: string }[] };
    const entry = bp.validators.find((v) => v.title === TX_VALIDATOR_TITLE);
    const r = loadTxValidator();
    if (!entry) {
      expect(r.ok).toBe(false);
      return;
    }
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const owner = scriptOwner(r.script, 0);
    expect(owner.hash).toBe(entry.hash);
    expect(owner.address.paymentCredential._tag).toBe("ScriptHash");
    expect(owner.address.stakingCredential).toBeUndefined();
    expect(Address.toBech32(owner.address)).toMatch(/^addr_test1w/); // enterprise script address
  });

  it("is funded and run by the fungi-fi protocol wallet, account 4", () => {
    expect(protocolAccount()).toBe(4);
  });

  it("degrades to a reason when the blueprint is missing", () => {
    const r = loadTxValidator(join(mkdtempSync(join(tmpdir(), "fungi-fi-")), "plutus.json"));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/build the on-chain component/);
  });
});

describe("receiver datums", () => {
  it("hashes datums the way the order validator does (blake2b-256 of serialise_data)", () => {
    // Plutus serialises Constr 0 [] as d87980 and Constr 0 [#fe] as d8799f41feff
    // (indefinite fields, definite when empty); the hash is over those bytes.
    expect(Data.toCBORHex(DEFAULT_RECEIVER_DATUM)).toBe("d87980");
    expect(Data.toCBORHex(Data.constr(0n, [Data.bytearray("fe")]))).toBe("d8799f41feff");
    // the well-known hash of the unit datum Constr 0 []
    expect(datumHashHex(DEFAULT_RECEIVER_DATUM)).toBe("923918e403bf43c34b4ef6b48eb2ee04babed17320d8d1b9ff9ad086e86f44ec");
  });

  it("commits an order to no datum, a datum hash or an inline datum's hash", () => {
    const h = datumHashHex(DEFAULT_RECEIVER_DATUM);
    expect(extraOrderDatum("none")).toEqual({ type: "NoDatum" });
    expect(extraOrderDatum("hash")).toEqual({ type: "DatumHash", hash: h });
    expect(extraOrderDatum("inline")).toEqual({ type: "InlineDatum", hash: h });
  });

  it("gives a receiver output the datum validate_order_receiver checks", () => {
    const d = Data.constr(1n, [Data.int(7n)]);
    const h = datumHashHex(d);
    const known = (x: string) => (x === h ? d : undefined);
    // key receivers: never a datum
    expect(receiverOutputDatum(false, { type: "InlineDatum", hash: h }, known)).toBeUndefined();
    expect(receiverOutputDatum(true, { type: "NoDatum" }, known)).toBeUndefined();
    const byHash = receiverOutputDatum(true, { type: "DatumHash", hash: h }, undefined);
    expect(byHash?._tag === "DatumHash" && DatumHash.toHex(byHash)).toBe(h);
    const inline = receiverOutputDatum(true, { type: "InlineDatum", hash: h }, known);
    expect(inline?._tag === "InlineDatum" && Data.toCBORHex(inline.data)).toBe(Data.toCBORHex(d));
    expect(() => receiverOutputDatum(true, { type: "InlineDatum", hash: h }, undefined)).toThrow(/unknown/);
    // a store entry that doesn't hash to its key is refused
    expect(() => receiverOutputDatum(true, { type: "InlineDatum", hash: h }, () => DEFAULT_RECEIVER_DATUM)).toThrow(/hashes to/);
  });

  it("records datums by hash and reads them back", () => {
    const path = join(mkdtempSync(join(tmpdir(), "fungi-fi-")), "devnet", "datums.json");
    expect(loadDatumStore(path)).toEqual({});
    const d = Data.constr(0n, [Data.bytearray("fe"), Data.int(3n)]);
    const [h] = recordDatums(path, [d, DEFAULT_RECEIVER_DATUM]);
    const resolve = storeResolver(loadDatumStore(path));
    expect(Data.toCBORHex(resolve(h!)!)).toBe(Data.toCBORHex(d));
    expect(resolve(datumHashHex(DEFAULT_RECEIVER_DATUM))).toBeDefined();
    expect(resolve("00".repeat(32))).toBeUndefined();
  });

  it("knows which UTxOs need their datum to be spent", () => {
    const h = datumHashHex(DEFAULT_RECEIVER_DATUM);
    const resolve = storeResolver({});
    expect(spendDatum(utxo(1, { lovelace: 1n }), resolve)).toEqual({ needed: false });
    expect(spendDatum(utxo(1, { lovelace: 1n }, new InlineDatum.InlineDatum({ data: DEFAULT_RECEIVER_DATUM })), resolve)).toEqual({ needed: false });
    expect(spendDatum(utxo(1, { lovelace: 1n }, DatumHash.fromHex(h)), resolve)).toEqual({ needed: true, datum: undefined });
    const known = storeResolver({ [h]: "d87980" });
    expect(spendDatum(utxo(1, { lovelace: 1n }, DatumHash.fromHex(h)), known).datum).toBeDefined();
  });
});

describe("choosing the script's UTxOs", () => {
  const a = utxo(1, { lovelace: 5_000_000n, [TOKEN]: 100n });
  const b = utxo(2, { lovelace: 50_000_000n });
  const c = utxo(3, { lovelace: 2_000_000n, [TOKEN]: 30n, [LP]: 9n });

  it("takes tokens first, then lovelace, and returns the rest", () => {
    const r = selectOwnerUtxos([a, b, c], { lovelace: 10_000_000n, [TOKEN]: 120n });
    expect(r.selected).toEqual([a, c, b]);
    expect(r.leftover).toEqual({ lovelace: 47_000_000n, [TOKEN]: 10n, [LP]: 9n });
    expect(Assets.getByUnit(toAssets(r.total), "lovelace")).toBe(57_000_000n);
  });

  it("uses no more UTxOs than it needs", () => {
    expect(selectOwnerUtxos([a, b, c], { lovelace: 3_000_000n }).selected).toEqual([b]);
    expect(selectOwnerUtxos([a, b, c], { [LP]: 9n }).selected).toEqual([c]);
  });

  it("takes `always` UTxOs first and leaves out what can't be spent", () => {
    const r = selectOwnerUtxos([a, b, c], {}, { always: [c] });
    expect(r.selected).toEqual([c]);
    expect(r.leftover).toEqual({ lovelace: 2_000_000n, [TOKEN]: 30n, [LP]: 9n });
    expect(() => selectOwnerUtxos([a, b, c], { lovelace: 1n }, { spendable: (u) => u !== b && u !== a && u !== c })).toThrow(
      /3 UTxO\(s\) skipped/,
    );
  });

  it("refuses when the script holds too little", () => {
    expect(() => selectOwnerUtxos([a, c], { [TOKEN]: 131n })).toThrow(/holds 130 .* 131 needed/);
  });
});
