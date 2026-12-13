// Offline checks of the mainnet calibration reader against recorded Koios
// responses (fixtures/, fetched 2026-12-11): no network.
//
// The expected figures were read independently from Koios's JSON form of the
// same datums (not through our decoders): protocol balance = value − 4.5 ADA
// (ADA side) − datum reserve.
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  feeSettingsLike,
  koiosToData,
  parseKoiosJson,
  readBatches,
  readGlobalSetting,
  readPools,
  samplePairs,
  samplePools,
  summarisePools,
  type Calibration,
  type KoiosTx,
  type KoiosUtxo,
} from "./calibration.js";
import { loadNetwork } from "./network.js";
import { loadMinswapBlueprint } from "./scripts.js";

const fixture = <T>(name: string) => parseKoiosJson(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as T;

const bp = loadMinswapBlueprint();
const mainnet = bp ? loadNetwork(bp, "mainnet") : undefined;
const d = mainnet?.ok ? mainnet.value.deployment : undefined;

describe("Koios JSON", () => {
  it("keeps integers past 2^53 exact", () => {
    const j = parseKoiosJson('{"int": 9223372036837706207}') as { int: string };
    expect(koiosToData(j)).toBe(9_223_372_036_837_706_207n);
  });
});

describe.skipIf(!d)("mainnet, as recorded", () => {
  it("GlobalSetting: every fee role is a key; the admin is a script", () => {
    const gs = readGlobalSetting(fixture<KoiosUtxo>("mainnet-global-setting.json"));
    expect(gs.batchers).toEqual([{ type: "Signature", hash: "5b7e23228dba75595645fc357d0f97ba258cfccfff5d588d4bb9165b" }]);
    expect(gs.poolFeeUpdater).toEqual({ type: "Signature", hash: "ac1871003b670526048af46deffac5aa1e40043652771d58cf210be8" });
    expect(gs.feeSharingTaker).toEqual(gs.poolFeeUpdater);
    expect(gs.poolStakeKeyUpdater.type).toBe("Signature");
    expect(gs.poolDynamicFeeUpdater.type).toBe("Signature");
    expect(gs.admin).toEqual({ type: "SpendScript", hash: "4abd7063ce15ef6b959630a16dc5df3b56db667ee6c9c539c2511f2a" });
  });

  it("pools: decoded through our own decoders, of the form the validator accepts, with the protocol's cut", () => {
    const { pools, unreadable } = readPools(d!, fixture<KoiosUtxo[]>("mainnet-pools.json"));
    expect(unreadable).toEqual([]);
    const by = Object.fromEntries(pools.map((p) => [p.utxo.slice(0, 10) + "#" + p.utxo.split("#")[1], p]));
    expect(by["551bdfb575#2"]).toMatchObject({ label: "ADA/SNEK", feeA: "100", feeB: "100", feeSharing: "3666", allowDynamicFee: false, protocolBalanceA: "13130627", protocolBalanceB: "25742" });
    expect(by["d9309fb8be#2"]).toMatchObject({ label: "ADA/MIN", feeA: "30", feeB: "100", feeSharing: "3333", protocolBalanceA: "34057595", protocolBalanceB: "2048323076" });
    expect(by["c42dbafba9#1"]).toMatchObject({ label: "ADA/NIGHT", feeA: "30", feeB: "30", feeSharing: "1666", protocolBalanceA: "23437681", protocolBalanceB: "80527254" });
    // a token/token pool: no ADA reserve, so no 4.5 ADA to take off
    expect(by["551bdfb575#1"]).toMatchObject({ label: "NIGHT/SNEK", protocolBalanceA: "35408873", protocolBalanceB: "4317" });

    const sampled = samplePools(pools, 2);
    expect(sampled.map((p) => p.label)).toEqual(["ADA/NIGHT", "ADA/MIN"]);
    const summary = summarisePools(pools, unreadable, sampled);
    expect(Object.fromEntries(summary.feeSharing.map((t) => [t.value, t.count]))).toEqual({ "1666": 2, "3666": 2, "3333": 1 });
    expect(summary.dynamicFeeAllowed).toBe(0);
  });

  it("pairs: pools without ADA ranked by ADA value, with each token's ADA pool", () => {
    const { pools } = readPools(d!, fixture<KoiosUtxo[]>("mainnet-pools.json"));
    const all = samplePairs(pools, 5);
    expect(all.pairs.map((p) => p.label)).toEqual(["NIGHT/SNEK", "NIGHT/MIN"]);
    // twice the smaller side: NIGHT/SNEK's NIGHT side is ≈1.55M ADA at ADA/NIGHT's price
    expect(all.values.get(all.pairs[0]!.lpName)! / 1_000_000_000_000n).toBe(3n);
    const one = samplePairs(pools, 1);
    expect(one.adaLegs.map((p) => p.label)).toEqual(["ADA/NIGHT", "ADA/SNEK"]);
    // no ADA pool deep enough to price them: no pairs
    expect(samplePairs(pools, 5, 10n ** 20n).pairs).toEqual([]);
  });

  it("batches: vol fee None, the full max batcher fee, a 540-slot validity range", () => {
    const b = readBatches(d!, fixture<KoiosTx[]>("mainnet-batches.json"));
    expect(b.txs).toHaveLength(2);
    expect(b.poolsPerBatch).toEqual([
      { value: 1, count: 1 },
      { value: 3, count: 1 },
    ]);
    expect(b.volFees).toEqual([{ value: null, count: 4 }]);
    expect(b.ordersFee.every((t) => t.value === "2000000/2000000")).toBe(true);
    expect(b.batcherIndexes).toEqual([{ value: "0", count: 2 }]);
    expect(b.poolRedeemers).toEqual([{ value: "Batching", count: 4 }]);
    expect(b.validity.widthSlots).toEqual([{ value: 540, count: 2 }]);
  });
});

describe("copying settings from a snapshot", () => {
  const c = {
    network: "mainnet",
    fetchedAt: "2026-12-11T00:00:00.000Z",
    pools: {
      count: 10,
      feeTiers: [
        { value: "30/30", count: 6 },
        { value: "100/100", count: 4 },
      ],
      feeSharing: [
        { value: "1666", count: 9 },
        { value: null, count: 1 },
      ],
      dynamicFeeAllowed: 0,
      sampled: [
        { label: "ADA/MIN", lpName: "82e2", utxo: "x#2", feeA: "30", feeB: "100", feeSharing: "3333", allowDynamicFee: false },
      ],
    },
  } as unknown as Calibration;

  it('"typical" is the most common fee tier and fee sharing', () => {
    expect(feeSettingsLike(c, "typical")).toMatchObject({ feeA: 30n, feeB: 30n, feeSharing: 1666n, allowDynamicFee: false });
  });

  it("a sampled pool by label or LP name", () => {
    expect(feeSettingsLike(c, "ada/min")).toMatchObject({ feeA: 30n, feeB: 100n, feeSharing: 3333n });
    expect(feeSettingsLike(c, "82e2")).toMatchObject({ feeB: 100n });
    expect(() => feeSettingsLike(c, "ADA/SNEK")).toThrow(/no sampled mainnet pool/);
  });
});
