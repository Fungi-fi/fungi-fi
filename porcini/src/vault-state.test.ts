import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Address, Assets, Data, InlineDatum, ScriptHash, TransactionHash } from "@evolution-sdk/evolution";
import { afterEach, describe, expect, it } from "vitest";

import { decodeParams, decodePrice, decodeUserOrder, decodeVault, loadVaultRecord, readVault, vaultRecordPath, type VaultRecord } from "./vault-state.js";
import { DEPOSIT_CBOR, PARAMS_CBOR, PRICE_CBOR, VAULT_CBOR, WITHDRAW_CBOR } from "./vault-vectors.js";

const data = (cbor: string) => Data.fromCBORHex(cbor);
const LP = "cc".repeat(28) + "e1".repeat(32);
const pct = (n: bigint) => ({ num: n, den: 100n });

describe("the vault's datums, as off-chain encodes them", () => {
  it("params", () => {
    expect(decodeParams(data(PARAMS_CBOR))).toEqual({
      perfFee: pct(10n),
      pools: [
        { lpUnit: LP, poolId: "e1".repeat(32), token: "aa".repeat(28), oracleFeed: "f0".repeat(28) + "00", maxWeight: pct(50n), active: true },
        { lpUnit: "cc".repeat(28) + "e2".repeat(32), poolId: "e2".repeat(32), token: "bb".repeat(28), oracleFeed: "f0".repeat(28) + "01", maxWeight: pct(50n), active: false },
      ],
      minBuffer: pct(10n),
      maxSlippage: pct(1n),
      maxOracleDev: pct(2n),
      maxDexFee: 4_000_000n,
      oracleMaxAge: 3_600_000n,
      escapeTimeout: 900_000n,
      paused: false,
    });
  });
  it("vault", () => {
    expect(decodeVault(data(VAULT_CBOR))).toEqual({
      totalShares: 1_000_000_000n,
      nav: 992_653_388n,
      invested: 39_940_066n,
      cost: -5n,
      pending: [
        { sent: { lovelace: 204_000_000n }, minReturn: { [LP]: 170_000_000n } },
        { sent: { lovelace: 4_000_000n, [LP]: 9n }, minReturn: { lovelace: 7n } },
      ],
      lastActivity: 1_797_168_000_000n,
    });
  });
  it("users' orders and prices", () => {
    expect(decodeUserOrder(data(DEPOSIT_CBOR))).toEqual({ action: { type: "deposit", lovelace: 100_000_000n }, fee: 1_000_000n, minOut: 3n });
    expect(decodeUserOrder(data(WITHDRAW_CBOR))).toEqual({ action: { type: "withdraw", shares: 55n }, fee: 1_000_000n, minOut: 3n });
    expect(decodePrice(data(PRICE_CBOR))).toEqual({ num: 31n, den: 100n, timestamp: 1_797_168_000_001n });
  });
  it("refuses anything else", () => {
    expect(() => decodeParams(data(VAULT_CBOR))).toThrow(/ParamsDatum/);
    expect(() => decodeVault(data(PARAMS_CBOR))).toThrow(/VaultDatum/);
    // Off-chain can't read this payout address, so `settle` leaves the order out
    const f = [...(data(DEPOSIT_CBOR) as unknown as Data.Data[])];
    f[1] = Data.constr(1n, (f[1] as Data.Constr).fields as Data.Data[]);
    expect(() => decodeUserOrder(f)).toThrow(/Address/);
  });
});

describe("readVault", () => {
  const at = (byte: string) => new Address.Address({ networkId: 0, paymentCredential: ScriptHash.fromHex(byte.repeat(28)) });
  const token = (byte: string) => byte.repeat(28) + "00";
  const record: VaultRecord = {
    paramsAddress: Address.toBech32(at("a1")),
    vaultAddress: Address.toBech32(at("a2")),
    orderAddress: Address.toBech32(at("a3")),
    feedsAddress: Address.toBech32(at("a4")),
    paramsToken: token("b1"),
    vaultToken: token("b2"),
    shareToken: token("b3"),
  };
  let n = 0;
  const utxo = (address: Address.Address, cbor?: string, units: string[] = []) => ({
    transactionId: TransactionHash.fromHex("77".repeat(32)),
    index: BigInt(n++),
    address,
    assets: units.reduce((a, u) => Assets.addByHex(a, u.slice(0, 56), u.slice(56), 1n), Assets.fromLovelace(10n)),
    datumOption: cbor === undefined ? undefined : new InlineDatum.InlineDatum({ data: data(cbor) }),
  });
  const chain = (utxos: ReturnType<typeof utxo>[]) => ({
    getUtxos: async (a: unknown) => utxos.filter((u) => Address.toBech32(u.address) === Address.toBech32(a as Address.Address)),
  });
  const read = (utxos: ReturnType<typeof utxo>[]) => readVault(chain(utxos) as unknown as Parameters<typeof readVault>[0], record);
  const params = utxo(at("a1"), PARAMS_CBOR, [record.paramsToken]);
  const vault = utxo(at("a2"), VAULT_CBOR, [record.vaultToken, LP]);

  it("finds it by its tokens, whatever else is at its addresses", async () => {
    const v = await read([
      utxo(at("a1"), PARAMS_CBOR),
      params,
      utxo(at("a2"), undefined, [LP]),
      vault,
      utxo(at("a3"), DEPOSIT_CBOR),
      utxo(at("a3"), VAULT_CBOR),
      utxo(at("a3")),
      utxo(at("a4"), PRICE_CBOR, ["f0".repeat(28) + "00"]),
      utxo(at("a4"), VAULT_CBOR, ["f0".repeat(28) + "01"]),
    ]);
    expect(v!.value).toEqual({ lovelace: 10n, [LP]: 1n }); // without its own token
    expect(v!.returns.map((r) => r.value)).toEqual([{ lovelace: 10n, [LP]: 1n }]);
    expect(v!.orders).toHaveLength(1);
    expect([...v!.prices.keys()]).toEqual([0]);
  });
  it("is undefined if the vault isn't on this chain", async () => {
    expect(await read([params])).toBeUndefined();
    expect(await read([vault])).toBeUndefined();
  });
});

describe("loadVaultRecord", () => {
  const dir = mkdtempSync(join(tmpdir(), "porcini-"));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (x: unknown) => {
    mkdirSync(dirname(vaultRecordPath(dir)), { recursive: true });
    writeFileSync(vaultRecordPath(dir), JSON.stringify(x));
  };
  it("is undefined with no vault, and says what to do with an old file", () => {
    expect(loadVaultRecord(dir)).toBeUndefined();
    write({ seed: "x" });
    expect(() => loadVaultRecord(dir)).toThrow(/vault status/);
  });
});
