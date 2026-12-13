// Plain-text reports from Porcini's database: no server needed.
//
//   npx tsx src/report-cli.ts backtest --ada 10000 --since 1h [--window 1h]
//   npx tsx src/report-cli.ts position --pool <poolId> --lp <n> --deposited <lovelace> --since <ISO time | 30m>
//   npx tsx src/report-cli.ts pools                      (pool ids, with their tokens and depth)
//
// Reads DB_PATH (default ./porcini.sqlite, as the server writes it).
import { loadConfig } from "./config.js";
import { Store } from "./db.js";
import { poolFromRow } from "./quote.js";
import { backtest, fmtAda, parseSince, positionReport } from "./scorecard.js";
import { entryRow } from "./server.js";
import { parseWindow } from "./yield.js";

const [cmd, ...args] = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const need = (name: string) => {
  const v = flag(name);
  if (v === undefined) fail(`missing --${name}`);
  return v!;
};
function fail(msg: string): never {
  console.error(`error: ${msg}\n\nusage:\n  report backtest --ada 10000 --since 1h [--window 1h]\n  report position --pool <poolId> --lp <n> --deposited <lovelace> --since <ISO time | 30m>\n  report pools`);
  process.exit(1);
}
const table = (rows: Record<string, string>) => {
  const w = Math.max(...Object.keys(rows).map((k) => k.length));
  for (const [k, v] of Object.entries(rows)) console.log(`  ${k.padEnd(w)}  ${v}`);
};

const store = new Store(loadConfig().dbPath);
try {
  const latest = store.latestPools();
  if (!latest.snapshot) fail("no snapshots yet: start Porcini (just -f porcini/Justfile dev) and let it poll");

  if (cmd === "pools") {
    for (const p of latest.pools) {
      console.log(`${p.poolId}  ${p.assetA === "lovelace" ? "ADA" : p.assetA.slice(0, 12) + "…"} / ${p.assetB.slice(0, 12)}…  ${fmtAda(BigInt(p.reserveA))} ${p.assetA === "lovelace" ? "ADA" : "A"} a side`);
    }
  } else if (cmd === "backtest") {
    const since = parseSince(need("since"));
    const b = backtest(
      new Map(latest.pools.map((p) => [p.poolId, store.poolHistory(p.poolId, 5000)])),
      BigInt(need("ada")) * 1_000_000n,
      since,
      parseWindow(flag("window") ?? "1h"),
    );
    console.log(`Backtest: had we followed Porcini's advice at ${b.since}, by ${b.now}:\n`);
    table(b.summary);
    for (const p of b.positions) {
      console.log(`\n  pool ${p.poolId.slice(0, 16)}…`);
      table(Object.fromEntries(Object.entries(p.summary).map(([k, v]) => [`  ${k}`, v])));
    }
    if (b.skipped.length) {
      console.log("\n  not used:");
      for (const s of b.skipped) console.log(`    ${s.poolId.slice(0, 16)}…  ${s.reason}`);
    }
  } else if (cmd === "position") {
    const id = need("pool").toLowerCase();
    const now = latest.pools.find((p) => p.poolId === id || p.lpUnit === id);
    if (!now) fail(`pool ${id} isn't in the latest snapshot (see: report pools)`);
    const since = parseSince(need("since"));
    const entry = entryRow(store.poolHistory(now.poolId, 5000), since);
    if (!entry) fail(`no snapshot of that pool at or after ${new Date(since).toISOString()}`);
    const r = positionReport({ pool: poolFromRow(entry), at: entry.takenAt }, { pool: poolFromRow(now), at: now.takenAt }, BigInt(need("lp")), BigInt(need("deposited")));
    console.log(`Position in pool ${r.poolId.slice(0, 16)}…, from ${r.entryAt} to ${r.nowAt} (${(r.elapsedMs / 60_000).toFixed(1)} min), in ADA:\n`);
    table(r.summary);
  } else {
    fail(cmd ? `unknown command ${cmd}` : "no command");
  }
} finally {
  store.close();
}
