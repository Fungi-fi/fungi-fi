// Shared fixtures for the unit tests (not a test file itself).
import type { PoolRow } from "./db.js";
import { loadConfig } from "./config.js";
import type { Pool } from "./quote.js";
import type { VaultDatum, VaultParams, VaultState } from "./vault.js";

export const TOKEN = "aa".repeat(28) + "01";
export const LP_POLICY = "cc".repeat(28);

/** The off-chain tests' fresh pool: 1000 ADA / 5 000 000 TOKEN, fee 0.3%, L = 70 710 679. */
export const FRESH: Pool = {
  poolId: "ee".repeat(32),
  lpUnit: LP_POLICY + "ee".repeat(32),
  assetA: "lovelace",
  assetB: TOKEN,
  reserveA: 1_000_000_000n,
  reserveB: 5_000_000n,
  totalLiquidity: 70_710_679n,
  baseFeeANumerator: 30n,
  baseFeeBNumerator: 30n,
  feeSharingNumerator: null,
};

/** A mainnet-sized ADA pool like the devnet's ADA/TKN0: 5.28M ADA a side, 0.3%, 16.66% to the protocol. */
export function bigPool(id: string, over: Partial<Pool> = {}): Pool {
  const reserveA = 5_280_610_841_393n;
  const reserveB = 17_049_933_855_230n;
  return {
    poolId: id.repeat(64).slice(0, 64),
    lpUnit: LP_POLICY + id.repeat(64).slice(0, 64),
    assetA: "lovelace",
    assetB: "bb".repeat(28) + id,
    reserveA,
    reserveB,
    totalLiquidity: 9_488_662_118_000n,
    baseFeeANumerator: 30n,
    baseFeeBNumerator: 30n,
    feeSharingNumerator: 1666n,
    ...over,
  };
}

/** A stored row for a pool at a time, as the Store returns it. */
export function row(p: Pool, takenAt: string, snapshotId = 1): PoolRow {
  return {
    snapshotId,
    takenAt,
    poolId: p.poolId,
    lpUnit: p.lpUnit,
    outRef: `${"00".repeat(32)}#${snapshotId}`,
    address: "addr_test1",
    assetA: p.assetA,
    assetB: p.assetB,
    reserveA: p.reserveA.toString(),
    reserveB: p.reserveB.toString(),
    totalLiquidity: p.totalLiquidity.toString(),
    baseFeeANumerator: Number(p.baseFeeANumerator),
    baseFeeBNumerator: Number(p.baseFeeBNumerator),
    feeSharingNumerator: p.feeSharingNumerator === null ? null : Number(p.feeSharingNumerator),
    allowDynamicFee: false,
    lovelace: (p.reserveA + 4_500_000n).toString(),
    priceAInB: null,
    priceBInA: null,
    datumCbor: "",
  };
}

/** The paces for real pools, as config.ts has them. */
export const NORMAL = loadConfig({}).paces;

/** A vault on two pools like the devnet's, `bigPool("01")` (0) and `bigPool("02")` (1), with only ADA. */
export function vaultOf(over: Omit<Partial<VaultState>, "params" | "datum"> & { params?: Partial<VaultParams>; datum?: Partial<VaultDatum> } = {}): VaultState {
  const pct = (n: bigint) => ({ num: n, den: 100n });
  const pools = [bigPool("01"), bigPool("02")];
  const cash = over.value?.lovelace ?? 100_000_000_000n;
  return {
    ref: `${"ab".repeat(32)}#0`,
    value: { lovelace: cash },
    shareToken: "5a".repeat(28),
    returns: [],
    orders: [],
    prices: new Map(pools.map((p, i) => [i, { num: p.reserveA, den: p.reserveB, timestamp: NOW }])),
    ...over,
    params: {
      perfFee: pct(10n),
      pools: pools.map((p, i) => ({ lpUnit: p.lpUnit, poolId: p.poolId, token: p.assetB, oracleFeed: `f${i}`, maxWeight: pct(50n), active: true })),
      minBuffer: pct(10n),
      maxSlippage: pct(1n),
      maxOracleDev: pct(2n),
      maxDexFee: 4_000_000n,
      oracleMaxAge: 3_600_000n,
      escapeTimeout: 900_000n,
      paused: false,
      ...over.params,
    },
    datum: { totalShares: cash, nav: cash, invested: 0n, cost: 0n, pending: [], lastActivity: NOW - 60_000n, ...over.datum },
  };
}
/** The time in `vaultOf`, POSIX ms. */
export const NOW = 1_797_168_000_000n;
