// Offline checks for pool creation: no wallet, no devnet.
//
// The arithmetic is checked against the test vectors in Minswap's own Aiken
// library (vendor/minswap-dex-v2/lib/amm_dex_v2/{utils,math}.ak), and the
// published preprod/mainnet references.json against the scripts we derive, so
// the create-pool builder reads the right scripts on those networks.
import { existsSync } from "node:fs";

import { Bytes, CBOR, Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import { asset, decodeFactoryDatum, factoryDatum, factoryRedeemer, poolDatum } from "./data.js";
import { loadNetwork } from "./network.js";
import {
  ADA,
  calculateSqrt,
  initialLiquidity,
  lpAssetName,
  MAX_INT64,
  MIN_POOL_ADA,
  planPool,
  sortedAsset,
} from "./pool.js";
import { loadMinswapBlueprint, MINSWAP_VENDOR_DIR, readJson, type ScriptName } from "./scripts.js";
import { selectFactory, type FactoryUtxo } from "./txs.js";

// The MIN token used in Minswap's own test (utils.ak test_compute_lp_asset_name).
const MIN = { policyId: "29d222ce763455e3d7a09a665ce554f00ac89d2e99a1a83d267170c6", tokenName: "4d494e" };
const TOKEN_X = { policyId: "aa".repeat(28), tokenName: "01" };
const BATCHING = "bb".repeat(28);

describe("on-chain arithmetic, ported", () => {
  it("compute_lp_asset_name matches utils.ak's test vector", () => {
    expect(lpAssetName(ADA, MIN)).toBe("82e2b1fd27a7712a1a9cf750dfbea1a5778611b20e06dd6a611df7a643f8cb75");
  });

  it("calculate_sqrt matches math.ak's test vectors", () => {
    const cases: [bigint, bigint][] = [
      [0n, 0n], [1n, 1n], [2n, 1n], [3n, 1n], [4n, 2n], [9n, 3n], [16n, 4n], [17n, 4n],
    ];
    for (const [x, r] of cases) expect(calculateSqrt(x)).toBe(r);
  });

  it("calculate_initial_liquidity matches math.ak's test vectors (rounds up)", () => {
    expect(initialLiquidity(1_000_000n, 1_000_000n)).toBe(1_000_000n);
    expect(initialLiquidity(1_000n, 1_000_000n)).toBe(31_623n);
  });

  it("sorted_asset: ADA first, then policy id, then token name; strict", () => {
    expect(sortedAsset(ADA, MIN)).toBe(true);
    expect(sortedAsset(MIN, ADA)).toBe(false);
    expect(sortedAsset(MIN, MIN)).toBe(false);
    expect(sortedAsset(MIN, TOKEN_X)).toBe(true); // 29… < aa…
    expect(sortedAsset({ ...TOKEN_X, tokenName: "01" }, { ...TOKEN_X, tokenName: "0100" })).toBe(true);
  });
});

describe("planPool", () => {
  it("sorts the pair, keeps amounts with their assets, and splits the LP", () => {
    const p = planPool(
      { assetA: MIN, amountA: 2_000_000_000n, assetB: ADA, amountB: 1_000_000_000n, baseFeeNumerator: 30n },
      BATCHING,
    );
    expect(p.assetA).toEqual(ADA);
    expect(p.amountA).toBe(1_000_000_000n);
    expect(p.assetB).toEqual(MIN);
    expect(p.amountB).toBe(2_000_000_000n);
    expect(p.totalLiquidity).toBe(initialLiquidity(1_000_000_000n, 2_000_000_000n));
    expect(p.poolLp + p.creatorLp).toBe(MAX_INT64);
    expect(p.creatorLp).toBe(p.totalLiquidity - 10n);
    expect(p.poolLovelace).toBe(MIN_POOL_ADA + 1_000_000_000n);
    expect(p.datum.reserveA).toBe(1_000_000_000n);
    expect(p.datum.feeSharingNumerator).toBeUndefined();
    expect(p.datum.allowDynamicFee).toBe(false);
  });

  it("keeps only 4.5 ADA in a token/token pool", () => {
    const p = planPool(
      { assetA: TOKEN_X, amountA: 100n, assetB: MIN, amountB: 400n, baseFeeNumerator: 5n },
      BATCHING,
    );
    expect(p.assetA).toEqual(MIN);
    expect(p.poolLovelace).toBe(MIN_POOL_ADA);
  });

  it("rejects what the factory validator rejects", () => {
    const base = { assetA: ADA, amountA: 1_000n, assetB: MIN, amountB: 1_000n, baseFeeNumerator: 30n };
    expect(() => planPool({ ...base, baseFeeNumerator: 4n }, BATCHING)).toThrow(/fee/);
    expect(() => planPool({ ...base, baseFeeNumerator: 2001n }, BATCHING)).toThrow(/fee/);
    expect(() => planPool({ ...base, amountB: 0n }, BATCHING)).toThrow(/positive/);
    expect(() => planPool({ ...base, amountA: 10n, amountB: 10n }, BATCHING)).toThrow(/exceed 10/);
    expect(() => planPool({ ...base, assetB: ADA }, BATCHING)).toThrow(/two different/);
  });
});

describe("pool-creation data", () => {
  it("PoolDatum: field order and encodings of types.ak", () => {
    const d = poolDatum({
      poolBatchingStakeCredential: BATCHING,
      assetA: ADA,
      assetB: MIN,
      totalLiquidity: 3n,
      reserveA: 4n,
      reserveB: 5n,
      baseFeeANumerator: 30n,
      baseFeeBNumerator: 30n,
      allowDynamicFee: false,
    });
    const expected = Data.constr(0n, [
      Data.constr(0n, [Data.constr(1n, [Data.bytearray(BATCHING)])]), // StakingHash(ScriptCredential)
      Data.constr(0n, [Data.bytearray(""), Data.bytearray("")]),
      Data.constr(0n, [Data.bytearray(MIN.policyId), Data.bytearray(MIN.tokenName)]),
      Data.int(3n),
      Data.int(4n),
      Data.int(5n),
      Data.int(30n),
      Data.int(30n),
      Data.constr(1n, []), // None
      Data.constr(0n, []), // False
    ]);
    expect(Data.toCBORHex(d)).toBe(Data.toCBORHex(expected));
  });

  it("FactoryRedeemer and FactoryDatum round trip", () => {
    expect(Data.toCBORHex(factoryRedeemer(ADA, MIN))).toBe(
      Data.toCBORHex(Data.constr(0n, [asset(ADA), asset(MIN)])),
    );
    expect(decodeFactoryDatum(factoryDatum("00", "ff00"))).toEqual({ head: "00", tail: "ff00" });
    expect(decodeFactoryDatum(Data.constr(1n, []))).toBeUndefined();
  });
});

describe("selectFactory", () => {
  const f = (head: string, tail: string) => ({ head, tail, utxo: undefined }) as unknown as FactoryUtxo;
  const list = [f("00", "40"), f("40", "c0"), f("c0", "ff".repeat(32) + "00")];

  it("picks the element whose (head, tail) brackets the LP name", () => {
    expect(selectFactory(list, "41").head).toBe("40");
    expect(selectFactory(list, "01").head).toBe("00");
    expect(selectFactory(list, "ff".repeat(32)).head).toBe("c0");
  });

  it("refuses a pool that already exists", () => {
    expect(() => selectFactory(list, "40")).toThrow(/already exists/);
  });
});

const bp = loadMinswapBlueprint();

describe.skipIf(!bp)("published deployments load and their reference scripts match", () => {
  for (const network of ["preprod", "mainnet"] as const) {
    const dir = `${MINSWAP_VENDOR_DIR}deployed/${network}/`;
    it.skipIf(!existsSync(`${dir}references.json`))(`${network}`, () => {
      const r = loadNetwork(bp!, network);
      if (!r.ok) throw new Error(r.reason);
      const raw = readJson<Record<string, string>>(`${dir}references.json`);
      for (const [name, ref] of Object.entries(r.value.references) as [ScriptName, { txHash: string; outputIndex: number }][]) {
        // "<name>Ref" is the CBOR of [input, output]: the input must be the
        // TxId we load, and the output must carry the script we derive.
        const dump = raw[`${name}Ref`]!;
        expect(dump.startsWith(`82825820${ref.txHash}`)).toBe(true);
        const script = Bytes.toHex(CBOR.toCBORBytes(r.value.deployment.scripts[name].bytes));
        expect(dump.includes(script), `${network} ${name} reference holds the derived script`).toBe(true);
      }
    });
  }
});
