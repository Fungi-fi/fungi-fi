// Plain-text reports from Porcini's database: no server needed.
//
//   npx tsx src/report-cli.ts backtest --ada 10000 --since 1h [--strategy conservative|balanced|aggressive|all] [--window 1h]
//   npx tsx src/report-cli.ts position --pool <poolId> --lp <n> --deposited <lovelace> --since <ISO time | 30m>
//   npx tsx src/report-cli.ts vault [--vault conservative|balanced|aggressive] [--window 24h] [--exit-window 7d]   (what its manager should do now, and why)
//   npx tsx src/report-cli.ts pools                      (pool ids, with their tokens and depth)
//
// Reads DB_PATH (default ./porcini.sqlite, as the server writes it). `vault` also reads the chain.
import { makeAdvisor, printDecision } from "./advisor.js";
import { loadConfig } from "./config.js";
import { Store } from "./db.js";
import { settingsFor } from "./decide.js";
import { poolFromRow } from "./quote.js";
import { backtest, fmtAda, parseSince, positionReport } from "./scorecard.js";
import { entryRow } from "./server.js";
import { DEFAULT_STRATEGY, isStrategyId, STRATEGIES, STRATEGY_IDS, type StrategyId } from "./strategies.js";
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
  console.error(`error: ${msg}\n\nusage:\n  report backtest --ada 10000 --since 1h [--strategy <id>|all] [--window 1h]\n  report position --pool <poolId> --lp <n> --deposited <lovelace> --since <ISO time | 30m>\n  report vault [--vault <id>] [--window 24h] [--exit-window 7d]\n  report pools\n\n<id> is ${STRATEGY_IDS.join(", ")}`);
  process.exit(1);
}
const strategyOf = (raw: string | undefined): StrategyId => {
  const id = raw ?? DEFAULT_STRATEGY;
  return isStrategyId(id) ? id : fail(`unknown strategy ${id}`);
};
const table = (rows: Record<string, string>) => {
  const w = Math.max(...Object.keys(rows).map((k) => k.length));
  for (const [k, v] of Object.entries(rows)) console.log(`  ${k.padEnd(w)}  ${v}`);
};

const config = loadConfig();
const store = new Store(config.dbPath);
try {
  const latest = store.latestPools();
  if (!latest.snapshot) fail("no snapshots yet: start Porcini (just -f porcini/Justfile dev) and let it poll");

  if (cmd === "vault") {
    const strategy = strategyOf(flag("vault"));
    const windowMs = parseWindow(flag("window") ?? null, config.paces[strategy].windowMs);
    const exitWindowMs = parseWindow(flag("exit-window") ?? null, config.paces[strategy].exitWindowMs);
    const a = await makeAdvisor({ config, store })({ strategy, windowMs, exitWindowMs });
    console.log(`The ${STRATEGIES[strategy].label} vault, at ${a.at}:\n`);
    table({
      NAV: a.worth ? `${fmtAda(a.worth.nav)} ADA` : a.problem!,
      ADA: fmtAda(a.vault.value.lovelace ?? 0n),
      ...Object.fromEntries((a.worth?.holdings ?? []).map((h) => [`pool ${h.index}'s ${h.kind === "lp" ? "LP" : "token"}`, `${h.amount}, worth ${fmtAda(h.value)} ADA`])),
      "orders in flight": String(a.vault.datum.pending.length),
      "user orders": String(a.vault.orders.length),
    });
    const span = (ms: number) => (ms < 7_200_000 ? `${ms / 60_000} min` : `${ms / 3_600_000} h`);
    console.log(`\nPools are entered on their last ${span(windowMs)}, and left on their last ${span(exitWindowMs)}.`);
    console.log(`Porcini's decision: ${printDecision(a.decision).join("\n")}`);
  } else if (cmd === "pools") {
    for (const p of latest.pools) {
      console.log(`${p.poolId}  ${p.assetA === "lovelace" ? "ADA" : p.assetA.slice(0, 12) + "…"} / ${p.assetB.slice(0, 12)}…  ${fmtAda(BigInt(p.reserveA))} ${p.assetA === "lovelace" ? "ADA" : "A"} a side`);
    }
  } else if (cmd === "backtest") {
    const since = parseSince(need("since"));
    const capital = BigInt(need("ada")) * 1_000_000n;
    const rows = new Map(latest.pools.map((p) => [p.poolId, store.poolHistory(p.poolId, 5000)]));
    for (const id of flag("strategy") === "all" ? STRATEGY_IDS : [strategyOf(flag("strategy"))]) {
      const s = settingsFor(config.paces[id], id);
      const b = backtest(rows, capital, since, parseWindow(flag("window") ?? null, config.paces[id].windowMs), s, s.exitWindowMs);
      console.log(`\n${STRATEGIES[id].label}: had we followed its advice at ${b.since}, by ${b.now}:\n`);
      table(b.summary);
      for (const p of b.positions) {
        console.log(`\n  pool ${p.poolId.slice(0, 16)}…`);
        table(Object.fromEntries(Object.entries(p.summary).map(([k, v]) => [`  ${k}`, v])));
      }
      if (b.skipped.length) {
        console.log("\n  not used:");
        for (const x of b.skipped) console.log(`    ${x.poolId.slice(0, 16)}…  ${x.reason}`);
      }
    }
    console.log("\nEvery stored pool could be used, not only those of the vaults.");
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
