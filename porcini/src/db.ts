// Snapshot storage in node:sqlite. Bigints are stored as TEXT so no precision is lost.
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType, SQLInputValue } from "node:sqlite";

import { growthIndex } from "./math.js";
import { assetUnit, prices, type PoolState } from "./pools.js";
import { feesSince, type Pool } from "./quote.js";

// Loaded through require: vitest 2's Vite doesn't know node:sqlite is a
// built-in (it's newer than its list) and fails to resolve a static import.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export type SnapshotStatus = "ok" | "error" | "skipped";

export type SnapshotRow = {
  id: number;
  takenAt: string;
  status: SnapshotStatus;
  error: string | null;
  poolCount: number;
  skippedCount: number;
  durationMs: number;
};

/** A pool as the API serves it: JSON-safe, bigints as strings, prices derived. */
export type PoolRow = {
  snapshotId: number;
  takenAt: string;
  poolId: string;
  lpUnit: string;
  outRef: string;
  address: string;
  assetA: string;
  assetB: string;
  reserveA: string;
  reserveB: string;
  totalLiquidity: string;
  baseFeeANumerator: number;
  baseFeeBNumerator: number;
  feeSharingNumerator: number | null;
  allowDynamicFee: boolean;
  lovelace: string;
  priceAInB: string | null;
  priceBInA: string | null;
  datumCbor: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS snapshots (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  taken_at      TEXT    NOT NULL,
  status        TEXT    NOT NULL CHECK (status IN ('ok', 'error', 'skipped')),
  error         TEXT,
  pool_count    INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  duration_ms   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pool_states (
  snapshot_id       INTEGER NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
  pool_id           TEXT    NOT NULL,
  lp_unit           TEXT    NOT NULL,
  out_ref           TEXT    NOT NULL,
  address           TEXT    NOT NULL,
  asset_a           TEXT    NOT NULL,
  asset_b           TEXT    NOT NULL,
  reserve_a         TEXT    NOT NULL,
  reserve_b         TEXT    NOT NULL,
  total_liquidity   TEXT    NOT NULL,
  base_fee_a        INTEGER NOT NULL,
  base_fee_b        INTEGER NOT NULL,
  fee_sharing       INTEGER,
  allow_dynamic_fee INTEGER NOT NULL,
  lovelace          TEXT    NOT NULL,
  datum_cbor        TEXT    NOT NULL,
  PRIMARY KEY (snapshot_id, out_ref)
);
CREATE INDEX IF NOT EXISTS pool_states_by_pool ON pool_states (pool_id, snapshot_id);
-- Each time that a vault was in a pool, as decisions saw it. left_at is null while it's there.
CREATE TABLE IF NOT EXISTS vault_stays (
  vault      TEXT NOT NULL,
  pool_id    TEXT NOT NULL,
  entered_at TEXT NOT NULL,
  left_at    TEXT,
  -- What it had at the latest look, the pool's growth index then, and the lovelace of fees
  -- that the liquidity which is still there had earned.
  lp         TEXT NOT NULL,
  growth     TEXT NOT NULL,
  earned     TEXT NOT NULL DEFAULT '0',
  PRIMARY KEY (vault, pool_id, entered_at)
);
`;

type RawPool = {
  snapshot_id: number;
  taken_at: string;
  pool_id: string;
  lp_unit: string;
  out_ref: string;
  address: string;
  asset_a: string;
  asset_b: string;
  reserve_a: string;
  reserve_b: string;
  total_liquidity: string;
  base_fee_a: number;
  base_fee_b: number;
  fee_sharing: number | null;
  allow_dynamic_fee: number;
  lovelace: string;
  datum_cbor: string;
};

type RawSnapshot = {
  id: number;
  taken_at: string;
  status: SnapshotStatus;
  error: string | null;
  pool_count: number;
  skipped_count: number;
  duration_ms: number;
};

/** A pool that was just read, as if it had been stored. */
export const rowOf = (p: PoolState, takenAt: Date): PoolRow => ({
  snapshotId: 0,
  takenAt: takenAt.toISOString(),
  poolId: p.poolId,
  lpUnit: p.lpUnit,
  outRef: p.outRef,
  address: p.address,
  assetA: assetUnit(p.assetA),
  assetB: assetUnit(p.assetB),
  reserveA: p.reserveA.toString(),
  reserveB: p.reserveB.toString(),
  totalLiquidity: p.totalLiquidity.toString(),
  baseFeeANumerator: Number(p.baseFeeANumerator),
  baseFeeBNumerator: Number(p.baseFeeBNumerator),
  feeSharingNumerator: p.feeSharingNumerator === null ? null : Number(p.feeSharingNumerator),
  allowDynamicFee: p.allowDynamicFee,
  lovelace: p.lovelace.toString(),
  ...prices(p),
  datumCbor: p.datumCbor,
});

const toSnapshot = (r: RawSnapshot): SnapshotRow => ({
  id: r.id,
  takenAt: r.taken_at,
  status: r.status,
  error: r.error,
  poolCount: r.pool_count,
  skippedCount: r.skipped_count,
  durationMs: r.duration_ms,
});

const toPool = (r: RawPool): PoolRow => ({
  snapshotId: r.snapshot_id,
  takenAt: r.taken_at,
  poolId: r.pool_id,
  lpUnit: r.lp_unit,
  outRef: r.out_ref,
  address: r.address,
  assetA: r.asset_a,
  assetB: r.asset_b,
  reserveA: r.reserve_a,
  reserveB: r.reserve_b,
  totalLiquidity: r.total_liquidity,
  baseFeeANumerator: r.base_fee_a,
  baseFeeBNumerator: r.base_fee_b,
  feeSharingNumerator: r.fee_sharing,
  allowDynamicFee: r.allow_dynamic_fee === 1,
  lovelace: r.lovelace,
  ...prices({ reserveA: BigInt(r.reserve_a), reserveB: BigInt(r.reserve_b) }),
  datumCbor: r.datum_cbor,
});

const POOL_SELECT = `SELECT p.*, s.taken_at FROM pool_states p JOIN snapshots s ON s.id = p.snapshot_id`;

/** A vault's liquidity in a pool, and the pool as it is now, if it could be read. */
export type Held = { lp: bigint; pool?: Pool };
export type Stays = { entries: Map<string, number>; earned: Map<string, bigint> };

export class Store {
  readonly db: DatabaseSyncType;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  /** Record one poll run and, for a successful one, every pool it found. Atomic. */
  recordSnapshot(s: {
    takenAt: Date;
    status: SnapshotStatus;
    error?: string;
    pools?: PoolState[];
    skippedCount?: number;
    durationMs: number;
  }): number {
    const pools = s.pools ?? [];
    const insertPool = this.db.prepare(
      `INSERT INTO pool_states (snapshot_id, pool_id, lp_unit, out_ref, address, asset_a, asset_b,
         reserve_a, reserve_b, total_liquidity, base_fee_a, base_fee_b, fee_sharing, allow_dynamic_fee,
         lovelace, datum_cbor)
       VALUES ($snapshotId, $poolId, $lpUnit, $outRef, $address, $assetA, $assetB,
         $reserveA, $reserveB, $totalLiquidity, $baseFeeA, $baseFeeB, $feeSharing, $allowDynamicFee,
         $lovelace, $datumCbor)`,
    );

    this.db.exec("BEGIN");
    try {
      const { id } = this.db
        .prepare(
          `INSERT INTO snapshots (taken_at, status, error, pool_count, skipped_count, duration_ms)
           VALUES ($takenAt, $status, $error, $poolCount, $skippedCount, $durationMs) RETURNING id`,
        )
        .get({
          takenAt: s.takenAt.toISOString(),
          status: s.status,
          error: s.error ?? null,
          poolCount: pools.length,
          skippedCount: s.skippedCount ?? 0,
          durationMs: s.durationMs,
        }) as { id: number };
      for (const p of pools) {
        const row: Record<string, SQLInputValue> = {
          snapshotId: id,
          poolId: p.poolId,
          lpUnit: p.lpUnit,
          outRef: p.outRef,
          address: p.address,
          assetA: assetUnit(p.assetA),
          assetB: assetUnit(p.assetB),
          reserveA: p.reserveA.toString(),
          reserveB: p.reserveB.toString(),
          totalLiquidity: p.totalLiquidity.toString(),
          baseFeeA: Number(p.baseFeeANumerator),
          baseFeeB: Number(p.baseFeeBNumerator),
          feeSharing: p.feeSharingNumerator === null ? null : Number(p.feeSharingNumerator),
          allowDynamicFee: p.allowDynamicFee ? 1 : 0,
          lovelace: p.lovelace.toString(),
          datumCbor: p.datumCbor,
        };
        insertPool.run(row);
      }
      this.db.exec("COMMIT");
      return id;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  snapshot(id: number): SnapshotRow | null {
    const r = this.db.prepare(`SELECT * FROM snapshots WHERE id = ?`).get(id) as RawSnapshot | undefined;
    return r ? toSnapshot(r) : null;
  }

  latestSnapshot(status?: SnapshotStatus): SnapshotRow | null {
    const r = (
      status
        ? this.db.prepare(`SELECT * FROM snapshots WHERE status = ? ORDER BY id DESC LIMIT 1`).get(status)
        : this.db.prepare(`SELECT * FROM snapshots ORDER BY id DESC LIMIT 1`).get()
    ) as RawSnapshot | undefined;
    return r ? toSnapshot(r) : null;
  }

  snapshots(limit: number): SnapshotRow[] {
    return (this.db.prepare(`SELECT * FROM snapshots ORDER BY id DESC LIMIT ?`).all(limit) as RawSnapshot[]).map(
      toSnapshot,
    );
  }

  /** Pools in the latest successful snapshot. */
  latestPools(): { snapshot: SnapshotRow | null; pools: PoolRow[] } {
    const snapshot = this.latestSnapshot("ok");
    if (!snapshot) return { snapshot: null, pools: [] };
    const rows = this.db
      .prepare(`${POOL_SELECT} WHERE p.snapshot_id = ? ORDER BY p.pool_id`)
      .all(snapshot.id) as RawPool[];
    return { snapshot, pools: rows.map(toPool) };
  }

  /** A pool's first state at or after a time. */
  poolSince(poolId: string, since: Date): PoolRow | null {
    const r = this.db
      .prepare(`${POOL_SELECT} WHERE p.pool_id = ? AND s.taken_at >= ? ORDER BY p.snapshot_id LIMIT 1`)
      .get(poolId.toLowerCase(), since.toISOString()) as RawPool | undefined;
    return r ? toPool(r) : null;
  }

  /** A pool's price of B in A at each snapshot since a time, oldest first. */
  pricesSince(poolId: string, since: Date): number[] {
    const rows = this.db
      .prepare(
        `SELECT p.reserve_a, p.reserve_b FROM pool_states p JOIN snapshots s ON s.id = p.snapshot_id
         WHERE p.pool_id = ? AND s.taken_at >= ? ORDER BY p.snapshot_id`,
      )
      .all(poolId.toLowerCase(), since.toISOString()) as Pick<RawPool, "reserve_a" | "reserve_b">[];
    return rows.map((r) => Number(r.reserve_a) / Number(r.reserve_b));
  }

  /**
   * Note which liquidity a vault (its token's unit) has now, by pool id. Returns how often it
   * entered each pool since a time, and the fees that its liquidity there has earned. Only
   * looks: what happens between two of them isn't seen.
   */
  recordStays(vault: string, held: ReadonlyMap<string, Held>, now: Date, since: Date): Stays {
    const open = this.db.prepare(`SELECT pool_id, lp, growth, earned FROM vault_stays WHERE vault = ? AND left_at IS NULL`).all(vault) as { pool_id: string; lp: string; growth: string; earned: string }[];
    const was = new Map(open.map((r) => [r.pool_id, { lp: BigInt(r.lp), growth: BigInt(r.growth), earned: BigInt(r.earned) }]));
    const at = now.toISOString();
    const earned = new Map<string, bigint>();
    for (const [id, { lp, pool }] of held) {
      // Without the pool, what is known stays as it is until the next look
      if (!pool) continue;
      const before = was.get(id);
      const growth = growthIndex(pool);
      if (!before) {
        this.db.prepare(`INSERT OR IGNORE INTO vault_stays (vault, pool_id, entered_at, lp, growth) VALUES (?, ?, ?, ?, ?)`).run(vault, id, at, String(lp), String(growth));
        earned.set(id, 0n);
        continue;
      }
      // What was added since hasn't earned yet, and what was sold took its part along
      const all = before.earned + feesSince(pool, before.lp, before.growth);
      const kept = lp < before.lp ? (all * lp) / before.lp : all;
      this.db.prepare(`UPDATE vault_stays SET lp = ?, growth = ?, earned = ? WHERE vault = ? AND pool_id = ? AND left_at IS NULL`).run(String(lp), String(growth), String(kept), vault, id);
      earned.set(id, kept);
    }
    for (const id of was.keys()) {
      if (!held.has(id)) this.db.prepare(`UPDATE vault_stays SET left_at = ? WHERE vault = ? AND pool_id = ? AND left_at IS NULL`).run(at, vault, id);
    }
    const counts = this.db
      .prepare(`SELECT pool_id, COUNT(*) AS n FROM vault_stays WHERE vault = ? AND entered_at >= ? GROUP BY pool_id`)
      .all(vault, since.toISOString()) as { pool_id: string; n: number }[];
    return { entries: new Map(counts.map((r) => [r.pool_id, r.n])), earned };
  }

  /** One pool's states over time, newest first. */
  poolHistory(poolId: string, limit: number): PoolRow[] {
    const rows = this.db
      .prepare(`${POOL_SELECT} WHERE p.pool_id = ? ORDER BY p.snapshot_id DESC LIMIT ?`)
      .all(poolId.toLowerCase(), limit) as RawPool[];
    return rows.map(toPool);
  }
}
