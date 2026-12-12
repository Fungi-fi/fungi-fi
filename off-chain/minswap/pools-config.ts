// The devnet's starting pool list (spec/devnet-pools.md): make it from the
// mainnet calibration snapshot, or show it. Offline: no devnet, no .env.
//
//   npx tsx minswap/pools-config.ts show                (default; or `just minswap-pools-config …`)
//   npx tsx minswap/pools-config.ts generate [--force]
//
// generate reads calibration/mainnet.json (calibrate.ts mainnet --save) and
// writes devnet-pools.json; tokens the pools need beyond devnet-tokens.json are
// added there (the deploy `tokens` step mints them). It refuses to replace an
// existing devnet-pools.json without --force: the list is meant to stay fixed
// while devnets come and go.
import { readFileSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";

import { calibrationPath, loadCalibration } from "./calibration.js";
import { argParser } from "./cli-common.js";
import {
  appendTokens,
  formatPoolConfig,
  generatePoolConfig,
  loadPoolConfig,
  POOL_CONFIG,
  type PoolConfig,
} from "./devnet-pools.js";
import { MIN_POOL_ADA } from "./pool.js";
import { formatQuantity, loadTokenConfig, TOKEN_CONFIG, type TokenConfig } from "./test-tokens.js";

const argv = process.argv.slice(2);
const { has } = argParser(argv);
const force = has("force");
const [command = "show"] = argv;

function usage(msg?: string): never {
  if (msg) console.error(msg);
  console.error("usage: npx tsx minswap/pools-config.ts [show | generate [--force]]");
  process.exit(1);
}

const ada = (lovelace: bigint) => formatQuantity(lovelace, 6);

function show(c: PoolConfig, tokens: TokenConfig) {
  const label = (r: "ada" | number) => (r === "ada" ? "ADA" : (tokens.tokens.find((t) => t.index === r)?.label ?? `#${r}`));
  console.log(`copied from ${c.source.network} (${c.source.snapshot}, fetched ${c.source.fetchedAt})\n`);
  console.log("tokens");
  for (const t of c.tokens) {
    const spec = tokens.tokens.find((x) => x.index === t.index);
    console.log(`  ${label(t.index).padEnd(6)} copies ${t.mirrors.label.padEnd(18)} supply ${spec ? spec.initialSupply : "(not in devnet-tokens.json)"}`);
  }
  console.log("\npools (fees /10000: created at → set to; protocol cut)");
  let lovelace = 0n;
  for (const p of c.pools) {
    const [x, y] = p.sides;
    lovelace += MIN_POOL_ADA + (x.asset === "ada" ? x.amount : 0n);
    const amount = (s: typeof x) => (s.asset === "ada" ? `${ada(s.amount)} ADA` : `${s.amount} ${label(s.asset)}`);
    console.log(
      `  ${p.name.padEnd(12)} copies ${p.mirrors.label.padEnd(20)} ${amount(x)} + ${amount(y)}` +
        `  fee ${p.createFee} → ${x.fee}/${y.fee}  cut ${p.feeSharing ?? "None"}${p.allowDynamicFee ? "  dynamic on" : ""}`,
    );
    if (p.mirrors.note) console.log(`  ${"".padEnd(12)} ${p.mirrors.note}`);
  }
  console.log(`\nADA for the pools: ${ada(lovelace)} (reserves plus 4.5 ADA each), from the liquidity provider`);
}

if (command === "show") {
  const c = loadPoolConfig();
  if (!c) usage(`${POOL_CONFIG} does not exist yet: run generate`);
  show(c, loadTokenConfig());
} else if (command === "generate") {
  const existing = loadPoolConfig();
  if (existing && !force) usage(`${POOL_CONFIG} already exists; pass --force to replace it`);
  const cal = loadCalibration("mainnet");
  if (!cal) usage(`no mainnet snapshot: run npx tsx minswap/calibrate.ts mainnet --save`);
  if (!cal.pools.sampledPairs) {
    usage("the mainnet snapshot predates pairs: run npx tsx minswap/calibrate.ts mainnet --save again");
  }
  const g = generatePoolConfig(cal, loadTokenConfig(), relative(fileURLToPath(new URL(".", import.meta.url)), calibrationPath("mainnet")));
  writeFileSync(POOL_CONFIG, formatPoolConfig(g.config));
  console.log(`wrote ${POOL_CONFIG}`);
  if (g.added.length > 0) {
    writeFileSync(TOKEN_CONFIG, appendTokens(readFileSync(TOKEN_CONFIG, "utf-8"), g.added));
    console.log(`added ${g.added.map((t) => t.label).join(", ")} to ${TOKEN_CONFIG}: the deploy tokens step mints them`);
  }
  console.log("");
  show(g.config, g.tokenConfig);
} else {
  usage();
}
