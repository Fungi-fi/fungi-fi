// Offline checks for the Minswap deployment code: no wallet, no devnet.
//
// The parameter code is checked against Minswap's own published deployments
// (vendor/minswap-dex-v2/deployed/{preprod,mainnet}): same params in, the same
// scripts, hashes and addresses must come out. Skipped if the vendor checkout
// is missing.
import { existsSync } from "node:fs";

import { Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { FACTORY_HEAD, FACTORY_TAIL, factoryDatum, globalSetting, outRef } from "./data.js";
import {
  deriveMinswap,
  loadMinswapBlueprint,
  MINSWAP_VENDOR_DIR,
  readJson,
  toScriptJson,
  type MinswapParams,
} from "./scripts.js";

const bp = loadMinswapBlueprint();

describe.skipIf(!bp)("parameter code reproduces Minswap's published deployments", () => {
  for (const [network, networkId] of [
    ["preprod", 0],
    ["mainnet", 1],
  ] as const) {
    const dir = `${MINSWAP_VENDOR_DIR}deployed/${network}/`;
    it.skipIf(!existsSync(`${dir}script.json`))(`${network}: script.json matches`, () => {
      const params = readJson<MinswapParams>(`${dir}params.json`);
      const expected = readJson<Record<string, unknown>>(`${dir}script.json`);
      const got = toScriptJson(deriveMinswap(bp!, params, networkId));
      // Every field, scripts included, byte for byte.
      expect(got).toEqual(expected);
    });
  }
});

describe("Plutus data", () => {
  const hash28 = (b: string) => b.repeat(28);

  it("OutputReference is Constr 0 [Constr 0 [txId], index]", () => {
    expect(Data.toCBORHex(outRef("ab".repeat(32), 2))).toBe(
      Data.toCBORHex(
        Data.constr(0n, [Data.constr(0n, [Data.bytearray("ab".repeat(32))]), Data.int(2n)]),
      ),
    );
  });

  it("initial factory datum is head #00, tail 32 × #ff then #00", () => {
    expect(FACTORY_HEAD).toBe("00");
    expect(FACTORY_TAIL).toBe("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff00");
    const d = factoryDatum(FACTORY_HEAD, FACTORY_TAIL);
    expect(Data.toCBORHex(d)).toBe(
      Data.toCBORHex(Data.constr(0n, [Data.bytearray("00"), Data.bytearray(FACTORY_TAIL)])),
    );
  });

  it("GlobalSetting keeps the field order and PAM constructor indexes", () => {
    const gs = globalSetting({
      batchers: [{ type: "Signature", hash: hash28("01") }],
      poolFeeUpdater: { type: "Signature", hash: hash28("02") },
      feeSharingTaker: { type: "SpendScript", hash: hash28("03") },
      poolStakeKeyUpdater: { type: "WithdrawScript", hash: hash28("04") },
      poolDynamicFeeUpdater: { type: "Signature", hash: hash28("05") },
      admin: { type: "Signature", hash: hash28("06") },
    });
    const pam = (i: bigint, h: string) => Data.constr(i, [Data.bytearray(h)]);
    expect(Data.toCBORHex(gs)).toBe(
      Data.toCBORHex(
        Data.constr(0n, [
          Data.list([pam(0n, hash28("01"))]),
          pam(0n, hash28("02")),
          pam(1n, hash28("03")),
          pam(2n, hash28("04")),
          pam(0n, hash28("05")),
          pam(0n, hash28("06")),
        ]),
      ),
    );
  });

  it("GlobalSetting rejects what validate_global_setting would reject", () => {
    const role = { type: "Signature", hash: hash28("aa") } as const;
    const base = {
      poolFeeUpdater: role,
      feeSharingTaker: role,
      poolStakeKeyUpdater: role,
      poolDynamicFeeUpdater: role,
      admin: role,
    };
    expect(() => globalSetting({ ...base, batchers: [] })).toThrow(/batchers/);
    expect(() =>
      globalSetting({ ...base, batchers: [{ type: "Signature", hash: "abcd" }] }),
    ).toThrow(/28 bytes/);
  });
});
