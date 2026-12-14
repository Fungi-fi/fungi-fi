// The vault's operations, each read → build → sign → submit, for anything that can reach
// a chain: cli.ts runs them on the devnet, and the tests on the emulator.
import { Address, KeyHash, Transaction, type Client, type UTxO } from "@evolution-sdk/evolution";

import type { Asset } from "../minswap/data.js";
import type { PoolView } from "../minswap/liquidity.js";
import { ADA, lpAssetName, unitOf } from "../minswap/pool.js";
import type { MinswapDeployment } from "../minswap/scripts.js";
import {
  buildBatchTx,
  findGlobalSetting,
  findPool,
  fromAssets,
  walletKeyHash,
  type BatchPlan,
} from "../minswap/txs.js";
import { MAX_POOLS, percent, poolConfig } from "./config.js";
import type { ParamsDatum, Rational, UserOrder } from "./data.js";
import {
  DEFAULT_ORDER_OPTIONS,
  poolsHeld,
  type DexAction,
  type Fill,
  type OrderOptions,
  type PlannedOrder,
  type PricedPool,
} from "./plan.js";
import type { VaultScripts, WITHDRAW_SCRIPTS } from "./scripts.js";
import {
  buildAddPoolsTx,
  buildCancelDexTx,
  buildCancelOrderTx,
  buildExitTx,
  buildGenesisTx,
  buildPlaceOrderTx,
  buildPublishPricesTx,
  buildRebalanceTx,
  buildRegisterTx,
  buildSettleTx,
  buildUpdateParamsTx,
  buildVaultRefsTx,
  deskAddress,
  findDeskToken,
  findVaultRefs,
  readPools,
  readUserOrders,
  readVault,
  refOf,
  vaultDexOrders,
  vaultIdentity,
  vaultRefGroups,
  type VaultCtx,
  type VaultRefs,
} from "./txs.js";
import { DEFAULT_VAULT, VAULTS } from "./vaults.js";

export type Wallet = Client.SigningClient;

/** A transaction that was submitted and confirmed, and what it cost. */
export type Receipt = { label: string; txHash: string; fee: bigint; size: number; mem: bigint; steps: bigint };

/** Signs, submits, waits until the chain shows the result, and reports. */
export type Submit = (label: string, wallet: Wallet, tx: Transaction.Transaction) => Promise<Receipt>;

/**
 * A transaction of the manager, for who has to agree to it. `on` is what it spends of the
 * vault, the users and the feeds, so two that are on the same can't both go through.
 */
export type Step = { on: string[] } & (
  | { type: "prices"; feeds: { pool: PricedPool; after: Rational }[] }
  | { type: "rebalance"; collected: number; orders: PlannedOrder[]; /** Performance fee. */ fee: bigint; feeLeft?: string }
  | { type: "settle"; nav: bigint; fills: Fill[]; skipped: string[] }
  | { type: "cancel"; orders: number }
);

/** Called with each transaction of the manager once it's built, before it's signed. Throwing stops it. */
export type Review = (step: Step, receipt: Receipt) => Promise<void>;

export type SessionConfig = {
  read: Client.ReadClient;
  /** The protocol's wallet: manager and admin, and publisher of the devnet's prices. */
  manager: Wallet;
  scripts: VaultScripts;
  d: MinswapDeployment;
  /** Minswap's reference scripts. */
  minswapRefs: { pool: UTxO.UTxO; order: UTxO.UTxO; poolBatching: UTxO.UTxO };
  submit: Submit;
  review?: Review;
  /** Now, in POSIX ms. */
  clock: () => bigint;
  horizonMs?: bigint;
  /** When the latest block was made, in POSIX ms: for networks where that can be a while ago. */
  tip?: () => Promise<bigint>;
};

type Built = { toTransaction(): Promise<Transaction.Transaction> };

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/** Mint and lock everything. `seed` must be the UTxO that the scripts were derived from. */
export async function createVault(
  c: Pick<SessionConfig, "manager" | "scripts" | "submit" | "clock">,
  seed: UTxO.UTxO,
  p: { params: ParamsDatum; seedAda: bigint; prices: readonly Rational[] },
): Promise<Receipt> {
  const built = await buildGenesisTx(c.manager, c.scripts, seed, { ...p, now: c.clock() });
  return c.submit("create the vault", c.manager, await built.toTransaction());
}

/** Publish the reference scripts that aren't there yet, and return them all. */
export async function publishVaultRefs(c: Pick<SessionConfig, "read" | "manager" | "scripts" | "submit">): Promise<VaultRefs> {
  const desk = deskAddress(await c.manager.address());
  const find = async () => findVaultRefs(c.scripts, await c.read.getUtxos(desk));
  for (const group of vaultRefGroups()) {
    const found = await find();
    const missing = group.filter((name) => !found[name]);
    if (missing.length === 0) continue;
    const built = await buildVaultRefsTx(c.manager, c.scripts, missing);
    await c.submit(`reference scripts: ${missing.join(", ")}`, c.manager, await built.toTransaction());
  }
  return requireRefs(await find());
}

function requireRefs(refs: Partial<VaultRefs>): VaultRefs {
  const missing = vaultRefGroups().flat().filter((name) => !refs[name]);
  if (missing.length > 0) throw new Error(`reference scripts not published: ${missing.join(", ")}`);
  return refs as VaultRefs;
}

/** Register the scripts that run by withdrawing. Once: the chain refuses a second time. */
export const registerVault = async (c: Pick<SessionConfig, "manager" | "scripts" | "submit">, names?: (typeof WITHDRAW_SCRIPTS)[number][]) =>
  c.submit(`register the withdrawal scripts${names ? `: ${names.join(", ")}` : ""}`, c.manager, await buildRegisterTx(c.manager, c.scripts, names));

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

export async function openVault(c: SessionConfig) {
  const { read, manager, scripts: v, d } = c;
  const desk = deskAddress(await manager.address());
  const refs = requireRefs(findVaultRefs(v, await read.getUtxos(desk)));
  const orderAddress = Address.fromBech32(d.addresses.order);

  const run = async (label: string, wallet: Wallet, built: Built, step?: Step) => {
    const tx = await built.toTransaction();
    if (step && wallet === manager) await c.review?.(step, receiptOf(label, "", Transaction.toCBORBytes(tx).length, tx));
    return c.submit(label, wallet, tx);
  };
  const state = () => readVault(read, v);
  const ctx = async (wallet: Wallet): Promise<VaultCtx> => ({
    wallet,
    scripts: v,
    refs,
    state: await state(),
    clock: c.clock(),
    horizonMs: c.horizonMs,
    tip: await c.tip?.(),
  });
  const managerToken = () => findDeskToken(read, desk, v.tokens.manager, "manager");
  const adminToken = () => findDeskToken(read, desk, v.tokens.admin, "admin");
  /** Pools of the params with their prices: all of them, or some. */
  const pools = async (indexes?: readonly number[]) => {
    const { datum } = (await state()).params;
    return readPools(read, d, datum, desk, indexes ?? datum.pools.map((_, i) => i));
  };
  const dexOrders = async () => vaultDexOrders(d, v, await read.getUtxos(orderAddress));

  /**
   * Minswap's pools of Ada and these tokens, if the vault can list them all as well. Their
   * spot prices are the first that are published for them.
   */
  const newPools = async (tokens: readonly Asset[]) => {
    const { pools: listed } = (await state()).params.datum;
    if (listed.length + tokens.length > MAX_POOLS) throw new Error(`the vault has ${listed.length} pool(s), and can't have more than ${MAX_POOLS}`);
    const known = new Set(listed.map((p) => p.lpAsset.tokenName));
    const out: { assetB: Asset; view: PoolView }[] = [];
    for (const assetB of tokens) {
      const lp = lpAssetName(ADA, assetB);
      if (known.has(lp)) throw new Error(`the vault has ADA/${unitOf(assetB)} already, or it's named twice`);
      known.add(lp);
      const pool = await findPool(read, d, lp);
      if (!pool) throw new Error(`Minswap has no pool of ADA and ${unitOf(assetB)}`);
      out.push({ assetB, view: pool.view });
    }
    return out;
  };

  return {
    scripts: v,
    refs,
    desk,
    state,
    ctx,
    pools,
    managerToken,
    adminToken,
    dexOrders,
    newPools,
    userOrders: () => readUserOrders(read, v),

    /** Collect what Minswap returned, then send orders. `as` is anyone, without the manager. */
    async rebalance(
      actions: readonly DexAction[],
      o: { options?: Partial<OrderOptions>; as?: Wallet; donations?: boolean } = {},
    ) {
      const wallet = o.as ?? manager;
      const x = await ctx(wallet);
      const { vault, returns, params } = x.state;
      // Only the manager pays the performance fee, so that others never need the prices.
      const held = new Set([vault.utxo, ...returns].flatMap((u) => poolsHeld(fromAssets(u.assets), params.datum)));
      const r = await buildRebalanceTx(x, {
        held: o.as ? undefined : await pools([...held]),
        actions,
        pools: await pools(actions.map((a) => a.pool)),
        options: { ...DEFAULT_ORDER_OPTIONS, ...o.options },
        manager: o.as ? undefined : await managerToken(),
        donations: o.donations,
      });
      const what = [...(r.collected > 0 ? ["collect"] : []), ...actions.map((a) => a.type)].join(" + ");
      const step: Step = {
        type: "rebalance",
        on: [vault.utxo, ...returns].map(refOf),
        collected: r.collected,
        orders: r.plan.orders,
        fee: r.plan.fee,
        feeLeft: r.feeLeft,
      };
      return { ...r, receipt: await run(`rebalance: ${what}`, wallet, r.built, step) };
    },

    /** Fill the vault's orders, one batch for each pool. Only a batcher that Minswap lists can. */
    async batch(batcher: Wallet) {
      const gs = await findGlobalSetting(read, d);
      const me = KeyHash.toHex(walletKeyHash(await batcher.address()));
      const batcherIndex = gs.batchers.findIndex((b) => b.type === "Signature" && b.hash === me);
      if (batcherIndex < 0) throw new Error("this wallet isn't one of Minswap's batchers");
      const orders = await dexOrders();
      const done: { receipt: Receipt; plan: BatchPlan }[] = [];
      for (const lpName of new Set(orders.map((x) => x.datum.lpAsset.tokenName))) {
        const pool = await findPool(read, d, lpName);
        if (!pool) throw new Error(`no Minswap pool with LP ${lpName}`);
        const { built, plan } = await buildBatchTx(
          batcher,
          d,
          {
            refScripts: c.minswapRefs,
            globalSetting: gs.utxo,
            batcherIndex,
            networkId: v.networkId,
            horizonMs: c.horizonMs,
            now: c.clock(),
          },
          pool,
          orders.filter((x) => x.datum.lpAsset.tokenName === lpName),
        );
        done.push({ receipt: await run("Minswap batch", batcher, built), plan });
      }
      return done;
    },

    /** Cancel all of the vault's orders on Minswap. They're refunds to collect then. */
    async cancelDex(as?: Wallet) {
      const orders = await dexOrders();
      const wallet = as ?? manager;
      const built = await buildCancelDexTx(await ctx(wallet), {
        orders,
        orderScript: c.minswapRefs.order,
        manager: as ? undefined : await managerToken(),
      });
      const step: Step = { type: "cancel", on: orders.map((o) => refOf(o.utxo)), orders: orders.length };
      return { orders, receipt: await run("cancel Minswap orders", wallet, built, step) };
    },

    async placeOrder(user: Wallet, order: Pick<UserOrder, "action" | "fee" | "minOut">) {
      return run(`user order: ${order.action.type}`, user, await buildPlaceOrderTx(user, v, order));
    },

    /** Cancel all the orders of this user. */
    async cancelOrders(user: Wallet) {
      const me = KeyHash.toHex(walletKeyHash(await user.address()));
      const mine = (await readUserOrders(read, v)).filter((o) => o.order.owner === me);
      if (mine.length === 0) throw new Error("this wallet has no order to cancel");
      return { orders: mine, receipt: await run("cancel user orders", user, await buildCancelOrderTx(user, refs, mine)) };
    },

    /** Value the vault, and fill the users' orders that can be. */
    async settle() {
      const x = await ctx(manager);
      const r = await buildSettleTx(x, {
        orders: await readUserOrders(read, v),
        pools: await pools(),
        manager: await managerToken(),
      });
      const step: Step = {
        type: "settle",
        on: [x.state.vault.utxo, ...r.fills.map((f) => f.utxo)].map(refOf),
        nav: r.nav,
        fills: r.fills.map((f) => f.fill),
        skipped: r.skipped.map((o) => `${refOf(o.utxo)}: ${o.why}`),
      };
      return { ...r, receipt: await run(`settle: ${r.fills.length} order(s)`, manager, r.built, step) };
    },

    async exit(user: Wallet, shares: bigint) {
      const r = await buildExitTx(await ctx(user), shares);
      return { ...r, receipt: await run("exit", user, r.built) };
    },

    /** Let the scripts of a new build run the vault, instead of those that did. */
    async upgrade() {
      const { actions, dexOwner } = vaultIdentity(v);
      const old = (await state()).params.datum.dexOwner;
      // `dexOwner` is the only one that can cancel the orders that name it
      if (old?.type === "Script" && old.hash !== dexOwner.hash && (await dexOrders()).length > 0) {
        throw new Error("the vault has orders on Minswap that only the old scripts can cancel: have them filled first");
      }
      const built = await buildUpdateParamsTx(await ctx(manager), await adminToken(), { ...(await state()).params.datum, actions, dexOwner });
      return run("upgrade the scripts", manager, built);
    },

    async updateParams(change: Partial<ParamsDatum>) {
      const x = await ctx(manager);
      const built = await buildUpdateParamsTx(x, await adminToken(), { ...x.state.params.datum, ...change });
      return run("update params", manager, built);
    },

    /** List them in the params, with a price feed each, and the most of the NAV that each can have. */
    async addPools(tokens: readonly Asset[], maxWeight: (token: Asset) => Rational = () => percent(VAULTS[DEFAULT_VAULT].maxWeight)) {
      const added = (await newPools(tokens)).map(({ assetB, view }) => ({
        price: { num: view.datum.reserveA, den: view.datum.reserveB },
        listed: (feed: Asset) => poolConfig(d, assetB, feed, maxWeight(assetB)),
      }));
      return run(`add ${added.length} pool(s)`, manager, await buildAddPoolsTx(await ctx(manager), await adminToken(), added));
    },

    /** Publish the spot price of every pool, times `times` (devnet: to play with the oracle). */
    async publishPrices(times: Rational = { num: 1n, den: 1n }) {
      const live = [...(await pools()).values()];
      const timestamp = c.clock();
      const feeds = live.map((p) => ({
        utxo: p.oracleUtxo,
        view: {
          price: { num: p.view.datum.reserveA * times.num, den: p.view.datum.reserveB * times.den },
          timestamp,
        },
      }));
      const step: Step = {
        type: "prices",
        on: feeds.map((f) => refOf(f.utxo)),
        feeds: live.map((pool, i) => ({ pool, after: feeds[i]!.view.price })),
      };
      return { feeds, receipt: await run("publish prices", manager, await buildPublishPricesTx(manager, feeds), step) };
    },
  };
}

export type VaultSession = Awaited<ReturnType<typeof openVault>>;

/** What a signed-off transaction says about itself. */
export function receiptOf(label: string, txHash: string, size: number, tx: Transaction.Transaction): Receipt {
  let [mem, steps] = [0n, 0n];
  for (const r of tx.witnessSet.redeemers?.toArray() ?? []) {
    mem += r.exUnits.mem;
    steps += r.exUnits.steps;
  }
  return { label, txHash, size, fee: tx.body.fee, mem, steps };
}
