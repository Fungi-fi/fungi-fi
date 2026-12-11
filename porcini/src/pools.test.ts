import { describe, expect, test } from "vitest";
import { Data } from "@evolution-sdk/evolution";

import { assetUnit, decodePoolDatum, lpAssetName, prices, ratio } from "./pools.js";

const MIN = { policyId: "29d222ce763455e3d7a09a665ce554f00ac89d2e99a1a83d267170c6", assetName: "4d494e" };
const ADA = { policyId: "", assetName: "" };
const BATCHING = "ab".repeat(28);

/** Encoded the way Minswap's src/types/pool.ts PoolDatum.toPlutus does it. */
function poolDatum(o: { feeSharing?: bigint; dynamic?: boolean } = {}) {
  const asset = (a: typeof MIN) => Data.constr(0n, [Data.bytearray(a.policyId), Data.bytearray(a.assetName)]);
  return Data.constr(0n, [
    Data.constr(0n, [Data.constr(1n, [Data.bytearray(BATCHING)])]),
    asset(ADA),
    asset(MIN),
    1_000_000n,
    2_000_000_000n,
    500_000_000n,
    30n,
    30n,
    o.feeSharing === undefined ? Data.constr(1n, []) : Data.constr(0n, [o.feeSharing]),
    Data.constr(o.dynamic ? 1n : 0n, []),
  ]);
}

describe("lpAssetName", () => {
  test("matches Minswap's test_compute_lp_asset_name vector (utils.ak)", () => {
    expect(lpAssetName(ADA, MIN)).toBe("82e2b1fd27a7712a1a9cf750dfbea1a5778611b20e06dd6a611df7a643f8cb75");
  });
});

describe("decodePoolDatum", () => {
  test("decodes every field, through a CBOR round trip", () => {
    const d = decodePoolDatum(Data.fromCBORHex(Data.toCBORHex(poolDatum())));
    expect(d).toEqual({
      poolBatchingStakeCredential: { type: "Script", hash: BATCHING },
      assetA: ADA,
      assetB: MIN,
      totalLiquidity: 1_000_000n,
      reserveA: 2_000_000_000n,
      reserveB: 500_000_000n,
      baseFeeANumerator: 30n,
      baseFeeBNumerator: 30n,
      feeSharingNumerator: null,
      allowDynamicFee: false,
    });
  });

  test("fee sharing Some and dynamic fee True", () => {
    const d = decodePoolDatum(poolDatum({ feeSharing: 1666n, dynamic: true }));
    expect(d.feeSharingNumerator).toBe(1666n);
    expect(d.allowDynamicFee).toBe(true);
  });

  test("rejects data of another shape", () => {
    expect(() => decodePoolDatum(Data.constr(0n, [1n, 2n]))).toThrow(/expected 10 fields/);
    expect(() => decodePoolDatum(42n)).toThrow(/expected a constructor/);
    const badBool = poolDatum();
    const fields = [...badBool.fields];
    fields[9] = Data.constr(2n, []);
    expect(() => decodePoolDatum(Data.constr(0n, fields))).toThrow(/allow_dynamic_fee/);
  });
});

describe("ratio / prices", () => {
  test("exact and repeating decimals", () => {
    expect(ratio(10n, 4n)).toBe("2.5");
    expect(ratio(1n, 3n, 6)).toBe("0.333333");
    expect(ratio(6n, 3n)).toBe("2");
    expect(ratio(1n, 0n)).toBeNull();
  });

  test("prices from reserves", () => {
    expect(prices({ reserveA: 2_000_000_000n, reserveB: 500_000_000n })).toEqual({ priceAInB: "0.25", priceBInA: "4" });
  });

  test("assetUnit", () => {
    expect(assetUnit(ADA)).toBe("lovelace");
    expect(assetUnit(MIN)).toBe(MIN.policyId + MIN.assetName);
  });
});
