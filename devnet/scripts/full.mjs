// A fresh devnet with everything on it, running: `just -f devnet/Justfile full`.
//
//   node scripts/full.mjs [--replace] [--vaults conservative,balanced,aggressive]
//                         [--pools TKN0,TKN1,TKN2,TKN3] [--rate N] [--deposit 10000]
//
//   --replace    don't ask before a running devnet is replaced
//   --vaults     which vaults there are (yieldStrategies.md): all three, or fewer
//   --pools      the ADA pools that the balanced vault may use (10 at most). The others have
//                their own (off-chain/vault/vaults.ts). All of them are traded on
//   --rate       orders per minute, on all pools together (10 for each pool by default)
//   --deposit    what a first user puts into each vault, in ADA (0: nothing)
//
// It starts a new chain, funds the wallets, deploys Minswap, mints and hands out the test
// tokens, creates the pools, and deploys the vaults. Then it runs Porcini, the keeper (which
// agrees to everything that Porcini decides) and the simulated traders, until Ctrl-C. The
// chain is gone after that.
//
// It only runs the other components' `just` commands, and shares no code with them
// (AGENTS.md, golden rule 5). No dependencies.
import { spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const at = (...p) => resolve(ROOT, ...p);
const show = (p) => relative(ROOT, p);
const LOGS = at("devnet/logs/full");
const DEPLOYED = at("off-chain/minswap/deployed");
const SERVICE = join(DEPLOYED, "devnet/simulator/service.json");
/** The npm `yaci-devkit` wrapper writes it, and a later run kills the process that it names. */
const YACI_PID = join(homedir(), ".yaci-cli/yaci-cli.pid");
const CHAIN_PORTS = [8080, 10000];
const READY_S = 300;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bold = (s) => (process.stdout.isTTY ? `\x1b[1;36m${s}\x1b[0m` : s);
const say = (s) => console.log(bold(`▶ ${s}`));

// ---------- arguments ----------

function usage(msg) {
  if (msg) console.error(msg);
  console.error("usage: just -f devnet/Justfile full [--replace] [--vaults conservative,balanced,aggressive] [--pools TKN0,TKN1,TKN2,TKN3] [--rate N] [--deposit 10000]");
  process.exit(1);
}
/** Each vault's id, and the file in off-chain/minswap/deployed/devnet/ that says where it is. */
const VAULTS = { conservative: "vault-conservative.json", balanced: "vault.json", aggressive: "vault-aggressive.json" };
const opts = { replace: false, vaults: Object.keys(VAULTS).join(","), pools: "TKN0,TKN1,TKN2,TKN3", rate: undefined, deposit: "10000" };
for (let i = 2; i < process.argv.length; i++) {
  const name = process.argv[i].replace(/^--/, "");
  if (name === "replace") opts.replace = true;
  else if (process.argv[i].startsWith("--") && name in opts) opts[name] = process.argv[++i] ?? usage(`--${name} needs a value`);
  else usage(`unknown argument ${process.argv[i]}`);
}
if (!/^TKN\d+(,TKN\d+)*$/.test(opts.pools)) usage(`bad --pools "${opts.pools}"`);
if (opts.pools.split(",").length > 10) usage("the vault has 10 pools at most");
const vaults = [...new Set(opts.vaults.split(","))];
for (const id of vaults) if (!Object.hasOwn(VAULTS, id)) usage(`unknown vault "${id}": they are ${Object.keys(VAULTS).join(", ")}`);
if (opts.rate !== undefined && !(Number(opts.rate) > 0)) usage(`bad --rate "${opts.rate}"`);
if (!/^\d+$/.test(opts.deposit)) usage(`bad --deposit "${opts.deposit}": whole ADA`);

const PORT = process.env.PORT?.trim() || "3000";
/** Said to each of them, so that nothing in this shell can point them at another chain, port or database. */
const env = {
  ...process.env,
  INDEXER_URL: "http://localhost:8080/api/v1/",
  YACI_ADMIN_URL: "http://localhost:10000",
  PORT,
  LISTEN_HOST: "127.0.0.1",
  DB_PATH: "./porcini.sqlite",
};

// ---------- processes ----------

/** Everything that runs, each the leader of its own process group: Ctrl-C reaches only this script. */
const running = new Map();
let simulator = false;
let stopping = false;
class Stopped extends Error {}

function signal(pid, sig) {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** Run something, with its output in a log file. `line` gets each line of it. */
function launch(name, cmd, args, { log = name, line, flags = "w" } = {}) {
  const out = createWriteStream(join(LOGS, `${log}.log`), { flags });
  const child = spawn(cmd, args, { cwd: ROOT, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const last = [];
  for (const stream of [child.stdout, child.stderr]) {
    stream.pipe(out, { end: false });
    createInterface({ input: stream }).on("line", (l) => {
      last.push(l);
      if (last.length > 15) last.shift();
      line?.(l);
    });
  }
  const p = { name, pid: child.pid, last, ended: undefined };
  p.end = new Promise((done) => {
    child.once("error", (e) => {
      last.push(String(e));
      p.ended = "couldn't be started";
      done();
    });
    child.once("close", (code, sig) => {
      p.ended = sig ?? `exit ${code}`;
      p.ok = code === 0;
      out.end();
      done();
    });
  });
  if (child.pid) running.set(child.pid, p);
  return p;
}

/** Stop a process and all that it started: ask, wait, and then don't ask. */
async function stop(p, sig, seconds) {
  signal(p.pid, sig);
  for (let i = 0; i < seconds * 5 && signal(p.pid, 0); i++) await sleep(200);
  if (signal(p.pid, 0)) signal(p.pid, "SIGKILL");
  running.delete(p.pid);
}

const just = (component, ...args) => ["just", ["-f", at(component, "Justfile"), ...args]];

/** One step of the setup, to its end. */
async function step(title, [cmd, args], { even = false } = {}) {
  if (stopping && !even) throw new Stopped();
  say(title);
  const started = Date.now();
  const p = launch(title, cmd, args, { log: "setup", flags: "a", line: (l) => console.log(`  ${l}`) });
  await p.end;
  running.delete(p.pid);
  if (stopping && !even) throw new Stopped();
  if (!p.ok) throw new Error(`"${title}" failed (${p.ended}). Its output is above, and in ${show(join(LOGS, "setup.log"))}`);
  console.log(`  done in ${Math.round((Date.now() - started) / 1_000)} s`);
}

// ---------- before anything is changed ----------

const inPath = (cmd) =>
  (process.env.PATH ?? "").split(delimiter).some((dir) => {
    try {
      accessSync(join(dir, cmd), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

const listens = (port) =>
  new Promise((done) => {
    const s = connect({ port: Number(port), host: "localhost" });
    const end = (yes) => (s.destroy(), done(yes));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
    s.setTimeout(2_000, () => end(false));
  });
const chainPorts = async () => {
  const used = [];
  for (const p of CHAIN_PORTS) if (await listens(p)) used.push(p);
  return used;
};

function problems() {
  const found = [];
  // Only looked up: every `yaci-devkit` command, even --version, stops the devnet that runs
  for (const [cmd, how] of [["just", "https://just.systems"], ["aiken", "https://aiken-lang.org"], ["yaci-devkit", "npm install -g @bloxbean/yaci-devkit"]]) {
    if (!inPath(cmd)) found.push(`${cmd} isn't installed: ${how}`);
  }
  if (!existsSync(at("vendor/minswap-dex-v2/plutus.json"))) {
    found.push("Minswap's contracts are missing: clone https://github.com/minswap/minswap-dex-v2 to vendor/minswap-dex-v2, at commit c3293ad");
  }
  const has = (file) => existsSync(at(file)) && /^\s*MNEMONIC\s*=\s*\S/m.test(readFileSync(at(file), "utf8"));
  if (!process.env.MNEMONIC?.trim() && !has(".env") && !has("off-chain/.env.local") && !has("off-chain/.env")) {
    found.push("MNEMONIC isn't set: put it in off-chain/.env.local (see off-chain/.env.example)");
  }
  return found;
}

async function confirm(question) {
  if (opts.replace) return true;
  if (!process.stdin.isTTY) {
    console.error("There's no terminal to ask on: give --replace to go on.");
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((done) => {
    rl.on("close", () => done(""));
    rl.question(`${question} [y/N] `, done);
  });
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

// ---------- the devnet ----------

/**
 * Records of another chain: each tool would take them for this one's. Porcini's history has
 * to go as well, since a pool has the same id on every devnet.
 */
function putAside() {
  const backup = join(DEPLOYED, `backup-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  const old = [
    [join(DEPLOYED, "devnet"), "devnet"],
    ...["", "-shm", "-wal"].map((x) => [at(`porcini/porcini.sqlite${x}`), `porcini.sqlite${x}`]),
  ].filter(([from]) => existsSync(from));
  if (old.length === 0) return;
  mkdirSync(backup, { recursive: true });
  for (const [from, name] of old) renameSync(from, join(backup, name));
  say(`the last chain's records are in ${show(backup)}`);
}

async function startChain() {
  if (stopping) throw new Stopped();
  say("start a new chain (its output is in devnet/logs/full/chain.log)");
  const chain = launch("chain", ...just("devnet", "dev"));
  const ready = launch("wait", process.execPath, [at("devnet/scripts/wait-ready.mjs"), String(READY_S)]);
  await Promise.race([ready.end, chain.end]);
  if (stopping) throw new Stopped();
  if (chain.ended) throw new Error(`the chain stopped (${chain.ended}):\n${chain.last.join("\n")}`);
  running.delete(ready.pid);
  if (!ready.ok) throw new Error(`the chain isn't ready after ${READY_S} s: ${ready.last.join(" ")}\n${chain.last.join("\n")}`);
  console.log("  it makes blocks, and the faucet works");
  return chain;
}

/** Porcini or the keeper: its lines are shown, and the rest goes on without it. */
function serve(name, command) {
  if (stopping) throw new Stopped();
  const p = launch(name, ...command, { line: (l) => l.trim() !== "" && console.log(l.startsWith(`[${name}]`) ? l : `[${name}] ${l}`) });
  void p.end.then(() => {
    if (!stopping) say(`${name} stopped by itself (${p.ended}); everything else goes on. Its log: ${show(join(LOGS, `${name}.log`))}`);
  });
  return p;
}

async function porciniAnswers() {
  for (let i = 0; i < 60 && !stopping; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(2_000) })).ok) return;
    } catch {
      // not yet
    }
    await sleep(1_000);
  }
  if (stopping) throw new Stopped();
  throw new Error(`Porcini doesn't answer on port ${PORT}; its log is ${show(join(LOGS, "porcini.log"))}`);
}

const byName = (name) => [...running.values()].find((p) => p.name === name);

async function tearDown() {
  const keeper = byName("keeper");
  if (keeper) {
    say("stop the keeper");
    await stop(keeper, "SIGTERM", 30);
  }
  if (simulator) {
    // Without a chain there are no orders to finish
    if (byName("chain")?.ended === undefined) {
      await step("stop the traders, who finish their orders first", just("off-chain", "minswap-simulate", "stop"), { even: true }).catch((e) => console.error(e.message));
    }
    killSimulator();
  }
  const chain = byName("chain");
  for (const p of [...running.values()]) {
    if (p !== chain) await stop(p, "SIGTERM", 10);
  }
  if (chain) {
    say("stop the chain");
    await stop(chain, "SIGTERM", 15);
    // It stays if yaci-cli had to be killed, and the next run would kill whatever has that PID then
    try {
      process.kill(Number(readFileSync(YACI_PID, "utf8")), 0);
    } catch {
      rmSync(YACI_PID, { force: true });
    }
  }
}

/** The service that `minswap-simulate start` left running, if it still does. */
function killSimulator() {
  if (!simulator) return;
  simulator = false;
  try {
    signal(JSON.parse(readFileSync(SERVICE, "utf8")).pid, "SIGKILL");
  } catch {
    // it removed the file, so it stopped
  }
}

/** Whatever happens, nothing stays behind. */
process.on("exit", () => {
  killSimulator();
  for (const pid of running.keys()) signal(pid, "SIGKILL");
});
let wake = () => {};
let interruptedAt = 0;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    // `just` may pass the same Ctrl-C on
    if (Date.now() - interruptedAt < 1_000) return;
    interruptedAt = Date.now();
    if (stopping) {
      console.log("\nstopping at once");
      process.exit(130);
    }
    stopping = true;
    console.log("\nstopping everything (again to not wait)");
    for (const p of running.values()) if (!["chain", "porcini", "keeper"].includes(p.name)) signal(p.pid, "SIGTERM");
    wake();
  });
}
// The terminal may be closed before everything has stopped
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

async function main() {
  const found = problems();
  if (await listens(PORT)) found.push(`port ${PORT} is used, probably by another Porcini: stop it first`);
  if (found.length > 0) throw new Error(`Not started:\n  - ${found.join("\n  - ")}`);
  const used = await chainPorts();
  if (used.length > 0 && !(await confirm(`A devnet runs already (port ${used.join(", ")}). Stop it and lose its chain?`))) {
    console.log("nothing was changed");
    return 1;
  }
  if (stopping) throw new Stopped();

  const started = Date.now();
  rmSync(LOGS, { recursive: true, force: true });
  mkdirSync(LOGS, { recursive: true });

  await step("build the contracts", just("on-chain", "build"));
  // It copies the blueprint into a generated module, which every off-chain command imports
  await step("build the off-chain code", just("off-chain", "build"));
  if (existsSync(SERVICE)) await step("stop the traders of the last chain", just("off-chain", "minswap-simulate", "stop"));
  if (used.length > 0) {
    await step("stop the devnet that runs", just("devnet", "clean"));
    for (let i = 0; i < 30 && (await chainPorts()).length > 0; i++) await sleep(1_000);
    const left = await chainPorts();
    if (left.length > 0) throw new Error(`port ${left.join(", ")} is still used: by the Docker version of Yaci DevKit, or by something else? Stop it first`);
  }
  putAside();

  const chain = await startChain();
  await step("fund the deployment's wallets", just("off-chain", "minswap", "wallets"));
  await step("deploy Minswap, mint the tokens and create the pools", just("off-chain", "minswap", "all"));
  await step("hand out tokens to the traders", just("off-chain", "minswap-traders", "distribute", "--submit"));
  for (const id of vaults) {
    const pools = id === "balanced" ? ["--pools", opts.pools] : [];
    await step(`deploy the ${id} vault`, just("off-chain", "vault", "setup", "--vault", id, ...pools, "--escape-minutes", "120"));
  }
  const pools = [...new Set(vaults.flatMap((id) => JSON.parse(readFileSync(join(DEPLOYED, "devnet", VAULTS[id]), "utf8")).pools))];
  const rate = opts.rate ?? String(10 * pools.length);
  // Before the trading: the user is one of the traders
  if (opts.deposit !== "0") {
    for (const id of vaults) await step(`a user orders a deposit into the ${id} vault, which the keeper will fill`, just("off-chain", "vault", "deposit", opts.deposit, "--vault", id));
  }

  say("start Porcini, the keeper and the traders");
  serve("porcini", just("porcini", "dev"));
  await porciniAnswers();
  simulator = true;
  await step("start the traders", just("off-chain", "minswap-simulate", "start", "--token", pools.join(","), "--rate", rate));
  serve("keeper", just("off-chain", "vault", "keeper", "--yes", "--porcini", `http://127.0.0.1:${PORT}`));

  say(`everything runs, after ${Math.round((Date.now() - started) / 1_000)} s. Ctrl-C stops all of it, and the chain is gone then.
    Porcini    http://127.0.0.1:${PORT}/vaults/${vaults[0]}/decision   (also /vaults, /strategies, /pools, /health)
    chain      http://localhost:8080/api/v1/
    the vaults just -f off-chain/Justfile vault status --vault ${vaults[0]}   (or: ${vaults.slice(1).join(", ") || "no others"})
    trades     just -f off-chain/Justfile minswap-simulate status   (or: logs -f)
    logs       ${show(LOGS)}/
  The vaults invest once Porcini has seen the pools for a few minutes.`);
  await Promise.race([chain.end, new Promise((done) => (wake = done, stopping && done()))]);
  if (!stopping) throw new Error(`the chain stopped (${chain.ended}):\n${chain.last.join("\n")}`);
  return 0;
}

let code;
try {
  code = await main();
} catch (e) {
  if (!(e instanceof Stopped)) console.error(`\n✗ ${e.message}`);
  code = e instanceof Stopped ? 130 : 1;
}
stopping = true;
const left = running.size > 0 || simulator;
await tearDown();
if (left) say("everything stopped");
process.exit(code);
