// cli.ts on the emulator: each command runs as the program does, and only what connects
// it to the devnet is replaced. Its state goes to a temporary folder.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Address, Assets } from "@evolution-sdk/evolution";
import { afterEach, expect, it, vi } from "vitest";

import { refOf } from "./txs.js";
import { makeMinswap, TOKEN_A, worldParts, type TestPool } from "./fixture.js";

const parts = worldParts();
const dir = mkdtempSync(join(tmpdir(), "vault-cli-"));
// Test tokens have the empty token name on the devnet.
const pools: TestPool[] = [
  { token: TOKEN_A, ada: 52_806_108_413n, amount: 170_499_338_552n, fee: 30n, feeSharing: 1666n },
  { token: { policyId: "b2".repeat(28), tokenName: "" }, ada: 19_469_221_351n, amount: 7_338_968n, fee: 100n, feeSharing: 3666n },
];

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  for (const m of ["../minswap/cli-common.js", "../minswap/network.js", "../minswap/test-tokens.js"]) vi.doUnmock(m);
  rmSync(dir, { recursive: true, force: true });
});

it.skipIf(!parts)("runs its commands one after the other", async () => {
  const m = await makeMinswap(parts!, pools);
  // The contracts as they were before `rebalance` changed: the code of another script,
  // which doesn't run before the upgrade.
  const other = parts!.project.validators.find((v) => v.title.startsWith("tokens."))!;
  let project = {
    ...parts!.project,
    validators: parts!.project.validators.map((v) => (v.title.startsWith("enoki/rebalance.") ? { ...v, compiledCode: other.compiledCode } : v)),
  };
  vi.doMock("../minswap/cli-common.js", async (original) => ({
    ...(await original<object>()),
    setupMinswap: async () => ({
      env: { provider: { kind: "yaci", baseUrl: "" } },
      network: "devnet",
      loaded: {},
      d: m.d,
      networkId: 0,
      horizonMs: 300_000n,
      read: m.chain.read,
      walletFor: m.walletOf,
    }),
  }));
  vi.doMock("../minswap/network.js", async (original) => ({
    ...(await original<object>()),
    DEVNET_DIR: `${dir}/`,
    fetchReferenceScripts: async () => m.minswapRefs,
  }));
  vi.doMock("../minswap/test-tokens.js", async (original) => ({
    ...(await original<object>()),
    loadProjectBlueprint: () => project,
    loadLedger: () => ({ tokens: Object.fromEntries(pools.map((p, i) => [String(i), { policyId: p.token.policyId }])) }),
  }));
  vi.spyOn(Date, "now").mockImplementation(() => Number(m.chain.now));

  /** What a command prints, and how it ends: 0, or the code that it exits with. */
  const cli = async (...args: string[]) => {
    const out: string[] = [];
    const print = (...x: unknown[]) => void out.push(x.join(" "));
    for (const f of ["log", "warn", "error"] as const) vi.spyOn(console, f).mockImplementation(print);
    vi.spyOn(process.stdout, "write").mockImplementation((x) => (print(String(x)), true));
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw Object.assign(new Error("exit"), { exit: code ?? 0 });
    });
    const argv = process.argv;
    process.argv = ["node", "cli.ts", ...args];
    let code = 0;
    try {
      vi.resetModules();
      await import("./cli.js");
    } catch (e) {
      if (!(e instanceof Error) || !("exit" in e)) throw e;
      code = e.exit as number;
    } finally {
      process.argv = argv;
    }
    return { code, out: out.join("\n") };
  };
  const ok = async (...args: string[]) => {
    const r = await cli(...args);
    expect(r.out).not.toMatch(/doesn't show/);
    expect(r, `${args.join(" ")}: ${r.out}`).toMatchObject({ code: 0 });
    return r.out;
  };
  const saved = () => JSON.parse(readFileSync(join(dir, "vault.json"), "utf8")) as {
    txs: { label: string }[];
    pools: string[];
    registered?: string[];
    onChain?: Record<string, string>;
  };

  expect((await cli("status")).out).toMatch(/no Balanced vault on this devnet yet: run `just vault setup`/);
  const made = await ok("setup", "--pools", "TKN0", "--escape-minutes", "2");
  expect(made).toMatch(/pool 0 +ADA\/TKN0/);
  expect(made).not.toMatch(/pool 1/);
  expect(saved().registered).toBeDefined();
  // Porcini finds the vault with this
  const { onChain } = saved();
  expect(Object.keys(onChain!).sort()).toEqual(
    ["feedsAddress", "orderAddress", "paramsAddress", "paramsToken", "shareToken", "vaultAddress", "vaultToken"],
  );
  for (const [address, token] of [["paramsAddress", "paramsToken"], ["vaultAddress", "vaultToken"]] as const) {
    const there = await m.chain.read.getUtxos(Address.fromBech32(onChain![address]!));
    expect(there.filter((u) => Assets.getByUnit(u.assets, onChain![token]!) === 1n)).toHaveLength(1);
  }
  // Again: it has nothing to do, and says so.
  const before = saved().txs.length;
  expect(await ok("setup")).toMatch(/on this chain already/);
  expect(saved().txs).toHaveLength(before);

  // A new build of the contracts, of which only `rebalance` is different
  project = parts!.project;
  expect((await cli("status")).out).toMatch(/run `just vault setup`, which lets the new scripts/);
  await ok("setup");
  expect(saved().txs.slice(before).map((t) => t.label)).toEqual([
    "reference scripts: rebalance",
    "register the withdrawal scripts: rebalance",
    "upgrade the scripts",
  ]);
  await ok("setup");
  expect(saved().txs).toHaveLength(before + 3);

  expect((await cli("add-pools")).out).toMatch(/takes the token of each pool/);
  expect((await cli("add-pools", "TKN0")).out).toMatch(/already/);
  expect((await cli("add-pools", "TKN1", "--dry-run")).out).toMatch(/pool 1 +ADA\/TKN1: 19469.221351 ADA[\s\S]*fee 1%[\s\S]*dry run: not submitted/);
  expect(saved().pools).toEqual(["TKN0"]);
  expect(await ok("add-pools", "TKN1")).toMatch(/add 1 pool\(s\)[\s\S]*pool 0 +ADA\/TKN0: spot[\s\S]*pool 1 +ADA\/TKN1: spot 0.00%/);
  expect(saved().pools).toEqual(["TKN0", "TKN1"]);
  expect(saved().onChain).toEqual(onChain);

  await ok("flow");
  await ok("deposit", "100.5");
  await ok("cancel-order");
  expect((await cli("send", "zap-in", "TKN0", "50", "--dry-run")).out).toMatch(/dry run: not submitted/);
  expect(await ok("status")).toMatch(/on Minswap +0 order/);
  await ok("send", "zap-in", "TKN0", "50", "zap-in", "TKN1", "20.5", "--slippage", "0.5");
  expect(await ok("status")).toMatch(/in flight 1/);
  expect((await cli("collect")).out).toMatch(/not all of them are back/);
  expect(await ok("batch")).toMatch(/2 batch/);
  expect(await ok("collect")).toMatch(/collected 2/);
  await ok("send", "remove", "TKN0", "all");
  await ok("cancel");
  await ok("collect");
  await ok("prices", "--times", "1.005");
  await ok("settle");
  await ok("params", "--paused", "true");
  expect(await ok("status")).toMatch(/paused/);

  // It can't ask here, so it doesn't start
  expect(await cli("keeper")).toMatchObject({ code: 1, out: expect.stringMatching(/has to run in a terminal/) });
  expect(await cli("keeper", "--dry-run")).toMatchObject({ code: 1, out: expect.stringMatching(/no --dry-run/) });
  expect((await cli("settle", "--yes")).out).toMatch(/--yes is for the keeper/);
  // With --yes nobody has to be there. Porcini is played by this: it's on
  // another network at first, which is refused; then one transaction, and then it's stopped
  const settles = () => saved().txs.filter((t) => t.label.startsWith("settle")).length;
  const settled = settles();
  let looks = 0;
  vi.stubGlobal("fetch", async () => {
    const utxos = await m.chain.read.getUtxos(Address.fromBech32(onChain!.vaultAddress!));
    const vault = utxos.find((u) => Assets.getByUnit(u.assets, onChain!.vaultToken!) === 1n)!;
    if (looks++ > 1) process.emit("SIGTERM");
    return Response.json({
      network: looks === 1 ? "preprod" : "devnet", strategy: "balanced",
      vault: refOf(vault), action: looks <= 2 ? "settle" : "hold", reason: "because", stalePrices: [], trades: [], notes: [],
    });
  });
  const had = (["SIGINT", "SIGTERM"] as const).map((s) => [s, process.listeners(s)] as const);
  const kept = await cli("keeper", "--yes", "--every", "1");
  vi.unstubAllGlobals();
  for (const [s, before] of had) for (const l of process.listeners(s)) if (!before.includes(l as never)) process.off(s, l as never);
  expect(kept.out).toMatch(/without asking[\s\S]*is on preprod, and this vault is on devnet[\s\S]*value the vault at[\s\S]*Sending it \(--yes\)[\s\S]*the keeper stopped/);
  expect(settles()).toBe(settled + 1);

  // Another vault next to it, with its own params, record and funds
  const balanced = readFileSync(join(dir, "vault.json"), "utf8");
  const aggressiveRecord = () => JSON.parse(readFileSync(join(dir, "vault-aggressive.json"), "utf8")) as ReturnType<typeof saved>;
  expect((await cli("setup", "--vault", "reckless")).out).toMatch(/unknown vault "reckless"/);
  expect((await cli("settle", "--vault")).out).toMatch(/--vault needs a name/);
  expect((await cli("status", "--vault", "aggressive")).out).toMatch(/no Aggressive vault[\s\S]*setup --vault aggressive/);
  expect((await cli("setup", "--pools", "TKN0", "--stakes", "TKN1")).out).toMatch(/no small stakes/);
  expect((await cli("setup", "--vault", "aggressive", "--pools", "TKN0", "--stakes", "TKN0")).out).toMatch(/same pool twice/);
  const aggressive = ["--vault", "aggressive"];
  expect(await ok("setup", "--pools", "TKN0", "--stakes", "TKN1", ...aggressive)).toMatch(
    /strategy +Aggressive; at least 10% in ADA, at most 2% lost[\s\S]*pool 0 +ADA\/TKN0: .*at most 30%[\s\S]*pool 1 +ADA\/TKN1: .*at most 8%/,
  );
  expect(aggressiveRecord().onChain!.vaultAddress).not.toBe(onChain!.vaultAddress);
  expect((await cli("add-pools", "--stakes", "TKN1", ...aggressive)).out).toMatch(/already/);
  // The limit of a small stake is the contract's as well
  expect((await cli("send", "zap-in", "TKN1", "100", ...aggressive)).out).toMatch(/over 8% of the NAV/);
  await ok("send", "zap-in", "TKN1", "50", ...aggressive);
  await ok("batch", ...aggressive);
  await ok("collect", ...aggressive);
  expect(readFileSync(join(dir, "vault.json"), "utf8")).toBe(balanced);
  expect(await ok("status")).toMatch(/strategy +Balanced/);

  // One keeper for both: each is asked about by its name, and what it says is marked
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    const id = /vaults\/(\w+)\/decision$/.exec(url)![1]!;
    asked.push(id);
    if (asked.length > 3) process.emit("SIGTERM");
    const on = (id === "balanced" ? saved() : aggressiveRecord()).onChain!;
    const utxos = await m.chain.read.getUtxos(Address.fromBech32(on.vaultAddress!));
    const vault = utxos.find((u) => Assets.getByUnit(u.assets, on.vaultToken!) === 1n)!;
    // The third answer is about the wrong vault
    return Response.json({ network: "devnet", strategy: asked.length === 3 ? "conservative" : id, vault: refOf(vault), action: asked.length <= 3 ? "settle" : "hold", reason: "because", stalePrices: [], trades: [], notes: [] });
  });
  const listened = (["SIGINT", "SIGTERM"] as const).map((s) => [s, process.listeners(s)] as const);
  const both = await cli("keeper", "--yes", "--every", "1");
  vi.unstubAllGlobals();
  for (const [s, before] of listened) for (const l of process.listeners(s)) if (!before.includes(l as never)) process.off(s, l as never);
  expect(asked.slice(0, 4)).toEqual(["balanced", "aggressive", "balanced", "aggressive"]);
  expect(both.out).toMatch(/for the balanced, aggressive vaults, in turns/);
  expect(both.out).toMatch(/\[balanced\] settle: because[\s\S]*\[aggressive\] settle: because[\s\S]*\[balanced\] Porcini answered for the conservative vault/);
  expect(settles()).toBe(settled + 2);
  expect(aggressiveRecord().txs.filter((t) => t.label.startsWith("settle"))).toHaveLength(1);

  expect((await cli("exit", "all")).out).toMatch(/the manager is active/);
  m.chain.advance(150_000n);
  await ok("exit", "all");
  expect((await cli("send", "zap-in", "TKN7", "50")).code).toBe(1);
}, 180_000);
