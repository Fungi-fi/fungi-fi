// The vault's transactions (spec/vault.md), built with Evolution SDK.
//
// Each builder returns an unsigned, balanced transaction; the caller signs and submits.
//
//   buildVaultRefsTxs     publish the scripts as reference scripts
//   buildGenesisTx        mint the state tokens, and lock the params, the vault and the
//                         devnet's price feeds
//   buildRegisterTx       register the scripts that run by withdrawing
//   buildPublishPricesTx  publish prices (devnet: the oracle is a placeholder)
//   buildRebalanceTx      collect what Minswap returned, and send orders to it
//   buildCancelDexTx      cancel the vault's orders on Minswap
//   buildPlaceOrderTx     a user's order to deposit or withdraw
//   buildCancelOrderTx    a user cancels their order
//   buildSettleTx         value the vault, and fill users' orders
//   buildExitTx           burn shares for their part of everything, once the manager is gone
//   buildUpdateParamsTx   the admin changes the params
//   buildAddPoolsTx       the admin lists more pools, each with a new price feed
//
// The vault's scripts find everything by its position among the sorted inputs. So every
// input is chosen here, including the wallet's one for the fee, and `buildExact` refuses
// a transaction to which the SDK added another.
//
// The admin's and the manager's tokens, the price feeds and the reference scripts are
// kept at the enterprise address of the protocol's key (`deskAddress`). Its wallet can
// sign for them, but never picks them to pay for something: it only looks at its base
// address.
import {
  Address,
  Assets,
  type Client,
  Data,
  InlineDatum,
  KeyHash,
  ScriptHash,
  TransactionHash,
  TransactionInput,
  type UTxO,
} from "@evolution-sdk/evolution";

import { orderDatum, OrderRedeemer, type Asset, type OrderDatum } from "../minswap/data.js";
import { floorDiv, type Value } from "../minswap/liquidity.js";
import { unitOf } from "../minswap/pool.js";
import { addValues, subtractValue } from "../minswap/script-owner.js";
import type { MinswapDeployment } from "../minswap/scripts.js";
import {
  addressFromPlutus,
  BATCH_VALIDITY_MS,
  batchValidity,
  buildStakeRegistrationTx,
  decodeOrders,
  findPool,
  fromAssets,
  plutusAddressOf,
  toAssets,
  walletKeyHash,
  type OrderUtxo,
  type UtxoReader,
} from "../minswap/txs.js";
import {
  decodeOracleDatum,
  decodeParamsDatum,
  decodeUserOrder,
  decodeVaultDatum,
  exitRedeemer,
  oracleDatum,
  paramsDatum,
  rebalanceRedeemer,
  settleRedeemer,
  UNIT,
  userOrderDatum,
  UserOrderRedeemer,
  vaultDatum,
  vaultRedeemer,
  type OracleView,
  type ParamsDatum,
  type Rational,
  type UserOrder,
  type VaultDatum,
} from "./data.js";
import { remaining } from "./math.js";
import {
  matchReturns,
  netAssetValue,
  planFill,
  planRebalance,
  takeIn,
  valueHoldings,
  type DexAction,
  type Fill,
  type HoldingValue,
  type OrderOptions,
  type PricedPool,
} from "./plan.js";
import { ACTIONS, WITHDRAW_SCRIPTS, type VaultScriptName, type VaultScripts } from "./scripts.js";

type Wallet = Client.SigningClient;
type TxBuilder = ReturnType<Wallet["newTx"]>;
export type VaultRefs = Record<VaultScriptName, UTxO.UTxO>;

export const refOf = (u: { transactionId: TransactionHash.TransactionHash; index: bigint }) =>
  `${TransactionHash.toHex(u.transactionId)}#${u.index}`;
const inline = (data: Data.Data) => new InlineDatum.InlineDatum({ data });
const valueOf = (u: UTxO.UTxO) => fromAssets(u.assets);
const has = (u: UTxO.UTxO, a: Asset) => Assets.getByUnit(u.assets, unitOf(a)) > 0n;

/** The ledger's order of inputs and reference inputs: by transaction id, then index. */
export function sortUtxos(utxos: readonly UTxO.UTxO[]): UTxO.UTxO[] {
  return [...utxos].sort((x, y) => {
    const [a, b] = [TransactionHash.toHex(x.transactionId), TransactionHash.toHex(y.transactionId)];
    return a !== b ? (a < b ? -1 : 1) : Number(x.index - y.index);
  });
}

function positions(utxos: readonly UTxO.UTxO[], what: string) {
  const unique = [...new Map(utxos.map((u) => [refOf(u), u])).values()];
  const sorted = sortUtxos(unique);
  const at = new Map(sorted.map((u, i) => [refOf(u), i]));
  return {
    sorted,
    of(u: UTxO.UTxO): number {
      const i = at.get(refOf(u));
      if (i === undefined) throw new Error(`${refOf(u)} isn't one of the ${what}`);
      return i;
    },
  };
}

// ---------------------------------------------------------------------------
// Wallet, time
// ---------------------------------------------------------------------------

/** The enterprise address of a wallet's payment key. */
export const deskAddress = (wallet: Address.Address) =>
  new Address.Address({ networkId: wallet.networkId, paymentCredential: walletKeyHash(wallet) });

/** Ada for fees and for the min Ada of the outputs that the transaction tops up. */
const FEE_INPUT = 10_000_000n;

/** The wallet's input for the fee: its largest UTxO, with only Ada if possible. */
async function feeInput(wallet: Wallet, exclude: readonly UTxO.UTxO[] = []): Promise<UTxO.UTxO> {
  const taken = new Set(exclude.map(refOf));
  const utxos = (await wallet.getWalletUtxos()).filter(
    (u) => !taken.has(refOf(u)) && u.scriptRef === undefined && Assets.lovelaceOf(u.assets) >= FEE_INPUT,
  );
  const byLovelace = (x: UTxO.UTxO, y: UTxO.UTxO) => (Assets.lovelaceOf(x.assets) < Assets.lovelaceOf(y.assets) ? 1 : -1);
  const plain = utxos.filter((u) => Assets.hasOnlyLovelace(u.assets)).sort(byLovelace);
  const best = plain[0] ?? utxos.sort(byLovelace)[0];
  if (!best) throw new Error(`the wallet has no UTxO with ${FEE_INPUT} lovelace or more to pay the fee from`);
  return best;
}

/** A validity range of which the scripts see the start as exactly `now`. */
export function actionValidity(wallet: Pick<Wallet, "chain">, params: ParamsDatum, at: Pick<VaultCtx, "clock" | "horizonMs" | "tip">) {
  const { zeroTime, slotLength } = wallet.chain.slotConfig;
  const slot = BigInt(slotLength);
  const align = (t: bigint) => zeroTime + floorDiv(t - zeroTime, slot) * slot;
  const range = batchValidity(at.clock, at.horizonMs);
  if (at.tip !== undefined && at.tip < range.from) {
    range.from = at.tip;
    const longest = at.tip + BATCH_VALIDITY_MS;
    if (range.to > longest) range.to = longest;
  }
  const now = align(range.from);
  const widest = now + params.maxRangeWidth;
  return { now, from: now, to: align(range.to < widest ? range.to : widest) };
}

/** Build, and check that the inputs are the ones that the redeemers count on. */
async function buildExact(tx: TxBuilder, inputs: readonly UTxO.UTxO[]) {
  const built = await tx.build();
  const got = (await built.toTransaction()).body.inputs.map(refOf).sort();
  const want = inputs.map(refOf).sort();
  if (got.join() !== want.join()) {
    throw new Error(`the SDK changed the inputs, so the redeemers would point at the wrong ones: wanted ${want}, got ${got}`);
  }
  return built;
}

/**
 * The vault's redeemer: the position of the params among the reference inputs.
 *
 * Given as a function, because Evolution SDK 0.5.19 takes the integer 0 for a missing
 * redeemer (`!params.redeemer` in operations/Collect.js and Mint.js). That position is 0
 * whenever the params' transaction id sorts first. `input` is any input: the SDK wants
 * one to resolve the function with.
 */
const vaultRedeemerArg = (paramsRef: number, input: UTxO.UTxO) => ({ all: () => vaultRedeemer(paramsRef), inputs: [input] });

const withdrawFrom = (tx: TxBuilder, v: VaultScripts, name: (typeof WITHDRAW_SCRIPTS)[number], redeemer: Data.Data) =>
  tx.withdraw({ stakeCredential: ScriptHash.fromHex(v.hashes[name]), amount: 0n, redeemer, label: `vault: ${name}` });

// ---------------------------------------------------------------------------
// Reading the chain
// ---------------------------------------------------------------------------

export type VaultState = {
  params: { utxo: UTxO.UTxO; datum: ParamsDatum };
  vault: { utxo: UTxO.UTxO; datum: VaultDatum; value: Value };
  /** Everything else at the vault's address: what Minswap returned, and donations. */
  returns: UTxO.UTxO[];
};

type Reader = Pick<Client.ReadClient, "getUtxos" | "getUtxosWithUnit">;

const inlineDatum = (u: UTxO.UTxO, what: string): Data.Data => {
  if (u.datumOption?._tag !== "InlineDatum") throw new Error(`the ${what}'s UTxO has no inline datum`);
  return u.datumOption.data;
};

export async function readVault(read: Reader, v: VaultScripts): Promise<VaultState> {
  const [atParams, atVault] = await Promise.all([read.getUtxos(v.addresses.params), read.getUtxos(v.addresses.vault)]);
  const params = atParams.find((u) => has(u, v.tokens.params));
  const vault = atVault.find((u) => has(u, v.tokens.vault));
  if (!params || !vault) throw new Error("the vault isn't on this chain: run its setup first");
  return {
    params: { utxo: params, datum: decodeParamsDatum(inlineDatum(params, "params")) },
    vault: { utxo: vault, datum: decodeVaultDatum(inlineDatum(vault, "vault")), value: valueOf(vault) },
    returns: sortUtxos(atVault.filter((u) => u !== vault && u.datumOption?._tag !== "DatumHash")),
  };
}

/** A pool of the params with its UTxO and its price's. */
export type LivePool = PricedPool & { poolUtxo: UTxO.UTxO; oracleUtxo: UTxO.UTxO; publishedAt: bigint };

/** Read pools of the params, and their prices from the feeds at `feeds`. */
export async function readPools(
  read: UtxoReader & Reader,
  d: MinswapDeployment,
  params: ParamsDatum,
  feeds: Address.Address,
  indexes: readonly number[],
): Promise<Map<number, LivePool>> {
  const out = new Map<number, LivePool>();
  if (indexes.length === 0) return out;
  const atFeeds = await read.getUtxos(feeds);
  for (const index of new Set(indexes)) {
    const config = params.pools[index];
    if (!config) throw new Error(`there is no pool ${index} in the params (${params.pools.length} pools)`);
    const pool = await findPool(read, d, config.lpAsset.tokenName);
    if (!pool) throw new Error(`pool ${index}: no Minswap pool with LP ${config.lpAsset.tokenName}`);
    const oracleUtxo = atFeeds.find((u) => has(u, config.oracleFeed));
    if (!oracleUtxo) throw new Error(`pool ${index}: its price feed isn't at ${Address.toBech32(feeds)}`);
    const { price, timestamp } = decodeOracleDatum(inlineDatum(oracleUtxo, "price feed"));
    out.set(index, { index, config, view: pool.view, price, poolUtxo: pool.utxo, oracleUtxo, publishedAt: timestamp });
  }
  return out;
}

function checkFresh(pools: Iterable<LivePool>, params: ParamsDatum, now: bigint) {
  for (const p of pools) {
    if (p.publishedAt < now - params.oracleMaxAge) {
      throw new Error(`pool ${p.index}: its price is ${(now - p.publishedAt) / 1000n} s old, over the limit of ${params.oracleMaxAge / 1000n} s. Publish it again.`);
    }
  }
}

/** Find the token that its holder signs with: it's spent, and given back. */
export async function findDeskToken(read: Reader, desk: Address.Address, token: Asset, who: string): Promise<UTxO.UTxO> {
  const u = (await read.getUtxosWithUnit(desk, unitOf(token)))[0];
  if (!u) throw new Error(`the ${who}'s token isn't at ${Address.toBech32(desk)}: only its holder can do this`);
  return u;
}

/** What most transactions of the vault need. */
export type VaultCtx = {
  wallet: Wallet;
  scripts: VaultScripts;
  refs: VaultRefs;
  state: VaultState;
  /** POSIX ms. */
  clock: bigint;
  /** How far ahead the chain can tell the time (forecastHorizonMs). */
  horizonMs?: bigint;
  /** When the latest block was made, where that can be a while ago: no range may start after it. */
  tip?: bigint;
};

const giveBack = (tx: TxBuilder, u: UTxO.UTxO) =>
  tx.payToAddress({ address: u.address, assets: u.assets, datum: u.datumOption, autoMinUtxo: true });

const payVault = (tx: TxBuilder, ctx: VaultCtx, value: Value, datum: VaultDatum) =>
  tx.payToAddress({
    address: ctx.state.vault.utxo.address,
    assets: toAssets(value),
    datum: inline(vaultDatum(datum)),
    autoMinUtxo: false, // the script checks the value exactly
  });

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

/** Grouped so that each transaction stays under the 16 kB limit. */
const REF_GROUPS: readonly (readonly VaultScriptName[])[] = [
  ["rebalance"],
  ["settle", "dexOwner", "exit"],
  ["params", "vault", "order"],
];

/** One transaction at a time: each is built after the previous one is confirmed. */
export const vaultRefGroups = () => REF_GROUPS;

export async function buildVaultRefsTx(wallet: Wallet, v: VaultScripts, names: readonly VaultScriptName[]) {
  const desk = deskAddress(await wallet.address());
  let tx = wallet.newTx();
  for (const name of names) {
    tx = tx.payToAddress({ address: desk, assets: Assets.fromLovelace(0n), script: v.scripts[name], autoMinUtxo: true });
  }
  return tx.build();
}

/** The vault's reference scripts among some UTxOs, each checked by its hash. */
export function findVaultRefs(v: VaultScripts, utxos: readonly UTxO.UTxO[]): Partial<VaultRefs> {
  const out: Partial<VaultRefs> = {};
  for (const u of utxos) {
    if (!u.scriptRef) continue;
    const hash = ScriptHash.toHex(ScriptHash.fromScript(u.scriptRef));
    for (const [name, h] of Object.entries(v.hashes) as [VaultScriptName, string][]) if (h === hash) out[name] ??= u;
  }
  return out;
}

/** The scripts and addresses of the params, which follow from the vault's own. */
export const vaultIdentity = (v: VaultScripts) => ({
  actions: ACTIONS.map((a) => v.hashes[a]),
  adminAt: v.tokens.admin,
  managerAt: v.tokens.manager,
  dexOwner: { type: "Script" as const, hash: v.hashes.dexOwner },
});

/** Whether the params let these scripts run the vault, and not those of another build. */
export const runsWith = (v: VaultScripts, params: ParamsDatum) => {
  const { actions, dexOwner } = vaultIdentity(v);
  return params.actions.join() === actions.join() && params.dexOwner?.type === "Script" && params.dexOwner.hash === dexOwner.hash;
};

/** The Ada that carries a token with its datum. */
const TOKEN_ADA = 3_000_000n;

/**
 * Mint the state tokens and put everything in place at once, so that none of them is
 * ever loose: params, vault, the admin's and the manager's tokens, and the price feeds.
 *
 * `seedAda` stays in the vault for good: nobody gets its shares. Without it, the first
 * `settle` would divide by zero.
 */
export async function buildGenesisTx(
  wallet: Wallet,
  v: VaultScripts,
  seed: UTxO.UTxO,
  p: { params: ParamsDatum; seedAda: bigint; prices: readonly Rational[]; now: bigint },
) {
  if (refOf(seed) !== v.seed) throw new Error(`the vault's scripts were derived from ${v.seed}, not ${refOf(seed)}`);
  if (p.prices.length !== p.params.pools.length) throw new Error("one price for each pool is needed");
  if (p.seedAda <= 0n) throw new Error("the vault needs some Ada to start with");
  const desk = deskAddress(await wallet.address());
  const feeds = p.prices.map((_, i) => v.oracleFeed(i));
  const one = (a: Asset, lovelace = TOKEN_ADA) => toAssets({ lovelace, [unitOf(a)]: 1n });
  const datum: VaultDatum = {
    totalShares: p.seedAda,
    nav: p.seedAda,
    invested: 0n,
    cost: 0n,
    pending: [],
    lastActivity: p.now,
  };
  const all = [...Object.values(v.tokens), ...feeds];
  let tx = wallet
    .newTx()
    .collectFrom({ inputs: [seed] })
    .attachScript({ script: v.oneShot })
    .mintAssets({
      assets: all.reduce((a, t) => Assets.addByHex(a, t.policyId, t.tokenName, 1n), Assets.fromLovelace(0n)),
      redeemer: UNIT,
      label: "one_shot_token",
    })
    .payToAddress({ address: v.addresses.params, assets: one(v.tokens.params), datum: inline(paramsDatum(p.params)), autoMinUtxo: true })
    .payToAddress({ address: v.addresses.vault, assets: one(v.tokens.vault, p.seedAda), datum: inline(vaultDatum(datum)) })
    .payToAddress({ address: desk, assets: one(v.tokens.admin), autoMinUtxo: true })
    .payToAddress({ address: desk, assets: one(v.tokens.manager), autoMinUtxo: true });
  for (const [i, feed] of feeds.entries()) {
    tx = tx.payToAddress({
      address: desk,
      assets: one(feed),
      datum: inline(oracleDatum({ price: p.prices[i]!, timestamp: p.now })),
      autoMinUtxo: true,
    });
  }
  return tx.build();
}

/**
 * Register the scripts that run by withdrawing 0, in the way that Minswap's are: with
 * the certificate that needs no witness, so none of them runs. Sign and submit it with
 * `signAndSubmitTx`.
 */
export const buildRegisterTx = (wallet: Wallet, v: VaultScripts, names: typeof WITHDRAW_SCRIPTS | (typeof WITHDRAW_SCRIPTS)[number][] = WITHDRAW_SCRIPTS) =>
  buildStakeRegistrationTx(wallet, names.map((name) => v.hashes[name]));

// ---------------------------------------------------------------------------
// Prices (devnet)
// ---------------------------------------------------------------------------

/** Publish prices for some of the feeds, which the protocol's key holds. */
export async function buildPublishPricesTx(wallet: Wallet, feeds: readonly { utxo: UTxO.UTxO; view: OracleView }[]) {
  let tx = wallet.newTx().collectFrom({ inputs: feeds.map((f) => f.utxo) });
  for (const f of feeds) {
    tx = tx.payToAddress({ address: f.utxo.address, assets: f.utxo.assets, datum: inline(oracleDatum(f.view)), autoMinUtxo: true });
  }
  return tx.build();
}

// ---------------------------------------------------------------------------
// Minswap: collect and send
// ---------------------------------------------------------------------------

/** The datum of an order of the vault: whatever happens to it, it pays the vault, without a datum. */
export function vaultOrderDatum(ctx: Pick<VaultCtx, "scripts" | "state">, lpAsset: Asset, step: OrderDatum["step"], maxBatcherFee: bigint): OrderDatum {
  const receiver = plutusAddressOf(ctx.state.vault.utxo.address);
  return {
    canceller: { type: "WithdrawScript", hash: ctx.scripts.hashes.dexOwner },
    refundReceiver: receiver,
    refundReceiverDatum: { type: "NoDatum" },
    successReceiver: receiver,
    successReceiverDatum: { type: "NoDatum" },
    lpAsset,
    step,
    maxBatcherFee,
  };
}

/** The vault's orders among some UTxOs at Minswap's order address. */
export const vaultDexOrders = (d: MinswapDeployment, v: VaultScripts, utxos: readonly UTxO.UTxO[]) =>
  decodeOrders(d, utxos).filter(
    (o) =>
      o.datum.canceller.type === "WithdrawScript" &&
      o.datum.canceller.hash === v.hashes.dexOwner &&
      o.datum.successReceiver.payment.hash === v.hashes.vault,
  );

/**
 * Run `rebalance`: take in what Minswap returned, pay the performance fee, and send
 * orders. Either part can be left out, but orders can't be sent while others are in
 * flight, and all of them are collected at once.
 *
 * Without `manager`, anyone can collect once the manager has been gone for
 * `escape_timeout`.
 *
 * Reference:  params; the pool and price feed of each order, and to pay the fee, of
 *             each asset that the vault holds; `vault`, `rebalance`
 * Inputs:     the vault, the returns, the manager's token, the wallet's
 * Withdrawal: 0 from `rebalance`
 * Outputs:    the DEX orders, the vault, the manager's token, the treasury's fee, change
 */
export async function buildRebalanceTx(
  ctx: VaultCtx,
  p: {
    actions: readonly DexAction[];
    pools: ReadonlyMap<number, LivePool>;
    options: OrderOptions;
    manager?: UTxO.UTxO;
    /** Also take in what completes no order. */
    donations?: boolean;
    /**
     * Every pool that the vault will hold something of, to pay the performance fee. If
     * it's left out, or a price can't be used, no fee is paid: it stays due.
     */
    held?: ReadonlyMap<number, LivePool>;
  },
) {
  const { wallet, scripts, refs, state } = ctx;
  const { datum: params } = state.params;
  const validity = actionValidity(wallet, params, ctx);
  const isManager = p.manager !== undefined;
  if (!isManager && validity.now <= state.vault.datum.lastActivity + params.escapeTimeout) {
    throw new Error("the manager was active too recently for anyone else to do this");
  }
  if (!isManager && p.actions.length > 0) throw new Error("only the manager can send orders");
  const used = p.actions.map((a) => p.pools.get(a.pool)).filter((x) => x !== undefined);
  checkFresh(used, params, validity.now);

  const matches = matchReturns(state.returns.map(valueOf), state.vault.datum.pending, params);
  if (!matches) {
    throw new Error(`${state.vault.datum.pending.length} order(s) in flight, and not all of them are back: wait for the batcher, or cancel them`);
  }
  const returned = state.returns
    .map((utxo, i) => ({ utxo, value: valueOf(utxo), order: matches[i] }))
    .filter((r) => r.order !== undefined || p.donations);

  const planWith = (holdings?: readonly HoldingValue[]) =>
    planRebalance({
      params,
      datum: state.vault.datum,
      value: state.vault.value,
      returned,
      actions: p.actions,
      pools: p.pools,
      options: p.options,
      holdings,
      now: isManager ? validity.now : undefined,
    });
  let plan = planWith();
  let holdings: HoldingValue[] | undefined;
  let feeLeft: string | undefined;
  const { collected, received } = takeIn(state.vault.value, returned, state.vault.datum);
  if (p.held && received > 0n) {
    try {
      const valued = valueHoldings(collected, scripts.tokens.vault, p.held, params);
      checkFresh(valued.map((h) => p.held!.get(h.pool.index)!), params, validity.now);
      const withFee = planWith(valued);
      // Valuing costs more, and is only needed to pay
      if (withFee.fee > 0n) [plan, holdings] = [withFee, valued];
    } catch (e) {
      feeLeft = (e as Error).message;
    }
  }

  const fee = await feeInput(wallet);
  const inputs = [state.vault.utxo, ...returned.map((r) => r.utxo), ...(p.manager ? [p.manager] : []), fee];
  const ins = positions(inputs, "inputs");
  const sentTo = plan.orders.map((o) => p.pools.get(o.pool.index)!);
  const valuedAt = (holdings ?? []).map((h) => p.held!.get(h.pool.index)!);
  const references = positions(
    [state.params.utxo, refs.vault, refs.rebalance, ...[...sentTo, ...valuedAt].flatMap((x) => [x.poolUtxo, x.oracleUtxo])],
    "reference inputs",
  );
  const paramsRef = references.of(state.params.utxo);
  const vaultOut = plan.orders.length;
  const treasuryOut = vaultOut + 1 + (p.manager ? 1 : 0);

  let tx = wallet
    .newTx()
    .readFrom({ referenceInputs: references.sorted })
    .collectFrom({
      inputs: [state.vault.utxo, ...returned.map((r) => r.utxo)],
      redeemer: vaultRedeemerArg(paramsRef, state.vault.utxo),
      label: "vault",
    })
    .collectFrom({ inputs: [...(p.manager ? [p.manager] : []), fee] })
    .setValidity({ from: validity.from, to: validity.to });
  tx = withdrawFrom(
    tx,
    scripts,
    "rebalance",
    rebalanceRedeemer({
      indices: { paramsRef, vaultIn: ins.of(state.vault.utxo), vaultOut },
      managerIn: p.manager && ins.of(p.manager),
      treasuryOut,
      returns: plan.returns,
      orders: plan.orders.map((o, i) => ({
        poolIdx: o.pool.index,
        poolRef: references.of(sentTo[i]!.poolUtxo),
        oracleRef: references.of(sentTo[i]!.oracleUtxo),
        position: o.position,
      })),
      valuations: holdings?.map((h, i) => ({
        poolIdx: h.pool.index,
        poolRef: references.of(valuedAt[i]!.poolUtxo),
        oracleRef: references.of(valuedAt[i]!.oracleUtxo),
        value: h.value,
      })),
    }),
  );
  for (const o of plan.orders) {
    tx = tx.payToAddress({
      address: addressFromPlutus(o.pool.config.orderAddress, scripts.networkId),
      assets: toAssets(o.value),
      datum: inline(orderDatum(vaultOrderDatum(ctx, o.pool.config.lpAsset, o.step, p.options.maxBatcherFee))),
      autoMinUtxo: false, // the vault's datum says exactly what was sent
    });
  }
  tx = payVault(tx, ctx, plan.value, plan.datum);
  if (p.manager) tx = giveBack(tx, p.manager);
  if (plan.fee > 0n) {
    tx = tx.payToAddress({
      address: addressFromPlutus(params.treasury, scripts.networkId),
      assets: Assets.fromLovelace(plan.fee),
      autoMinUtxo: true, // the wallet adds what is missing
    });
  }
  return { built: await buildExact(tx, inputs), plan, collected: returned.length, feeLeft };
}

/**
 * Cancel the vault's orders on Minswap. What they hold goes back to the vault's address,
 * each in its own output without a datum, for `rebalance` to collect.
 *
 * The manager can do this at any time, and anyone once the manager is gone. Minswap
 * accepts because `dex_owner`, the orders' canceller, is withdrawn from.
 */
export async function buildCancelDexTx(
  ctx: VaultCtx,
  p: { orders: readonly OrderUtxo[]; orderScript: UTxO.UTxO; manager?: UTxO.UTxO },
) {
  const { wallet, scripts, refs, state } = ctx;
  if (p.orders.length === 0) throw new Error("no orders to cancel");
  const { datum: params } = state.params;
  const validity = actionValidity(wallet, params, ctx);
  if (!p.manager && validity.now <= state.vault.datum.lastActivity + params.escapeTimeout) {
    throw new Error("the manager was active too recently for anyone else to do this");
  }
  let tx = wallet
    .newTx()
    .readFrom({
      referenceInputs: [state.params.utxo, p.orderScript, refs.dexOwner, ...(p.manager ? [] : [state.vault.utxo])],
    })
    .collectFrom({
      inputs: p.orders.map((o) => o.utxo),
      redeemer: OrderRedeemer.CancelOrderByOwner(),
      label: "order: CancelOrderByOwner",
    })
    .setValidity({ from: validity.from, to: validity.to });
  if (p.manager) tx = tx.collectFrom({ inputs: [p.manager] });
  tx = withdrawFrom(tx, scripts, "dexOwner", UNIT);
  for (const o of p.orders) {
    tx = tx.payToAddress({
      address: addressFromPlutus(o.datum.refundReceiver, scripts.networkId),
      assets: o.utxo.assets,
      autoMinUtxo: false,
    });
  }
  if (p.manager) tx = giveBack(tx, p.manager);
  return tx.build();
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export type UserOrderUtxo = { utxo: UTxO.UTxO; order: UserOrder };

/** Orders waiting at the vault's order address. Anything that isn't one is left out. */
export async function readUserOrders(read: Reader, v: VaultScripts): Promise<UserOrderUtxo[]> {
  const out: UserOrderUtxo[] = [];
  for (const utxo of sortUtxos(await read.getUtxos(v.addresses.order))) {
    if (utxo.datumOption?._tag !== "InlineDatum") continue;
    try {
      out.push({ utxo, order: decodeUserOrder(utxo.datumOption.data) });
    } catch {
      // Anyone can pay to this address
    }
  }
  return out;
}

/** Ada that goes through an order and back to the user, carrying the shares. */
export const ORDER_ADA = 2_000_000n;

export async function buildPlaceOrderTx(wallet: Wallet, v: VaultScripts, p: Pick<UserOrder, "action" | "fee" | "minOut">) {
  const me = await wallet.address();
  const order: UserOrder = { ...p, owner: KeyHash.toHex(walletKeyHash(me)), payout: plutusAddressOf(me) };
  const value: Value =
    p.action.type === "Deposit"
      ? { lovelace: p.action.lovelace + p.fee + ORDER_ADA }
      : { lovelace: p.fee + ORDER_ADA, [unitOf(v.shares)]: p.action.shares };
  return wallet
    .newTx()
    .payToAddress({ address: v.addresses.order, assets: toAssets(value), datum: inline(userOrderDatum(order)), autoMinUtxo: true })
    .build();
}

export async function buildCancelOrderTx(wallet: Wallet, refs: Pick<VaultRefs, "order">, orders: readonly UserOrderUtxo[]) {
  const me = walletKeyHash(await wallet.address());
  for (const o of orders) {
    if (o.order.owner !== KeyHash.toHex(me)) throw new Error(`order ${refOf(o.utxo)} belongs to another wallet`);
  }
  return wallet
    .newTx()
    .readFrom({ referenceInputs: [refs.order] })
    .collectFrom({ inputs: orders.map((o) => o.utxo), redeemer: UserOrderRedeemer.Cancel(), label: "order: Cancel" })
    .addSigner({ keyHash: me })
    .build();
}

// ---------------------------------------------------------------------------
// Settling
// ---------------------------------------------------------------------------

/**
 * Run `settle`: value everything in the vault, and fill users' orders at that price.
 * Only the manager can, with nothing in flight. With no orders, it only updates the NAV.
 *
 * Orders that can't be filled now are left where they are, and returned with the reason.
 *
 * Reference:  params; for each asset held, its pool and price feed; `vault`, `settle`,
 *             and `order` if there are any
 * Inputs:     the vault, the orders, the manager's token, the wallet's
 * Withdrawal: 0 from `settle`
 * Mint:       shares for the deposits, minus those of the withdrawals
 * Outputs:    one payout for each order in the order of the inputs, the vault, the
 *             manager's token, change (with the orders' fees)
 */
export async function buildSettleTx(
  ctx: VaultCtx,
  p: { orders: readonly UserOrderUtxo[]; pools: ReadonlyMap<number, LivePool>; manager: UTxO.UTxO },
) {
  const { wallet, scripts, refs, state } = ctx;
  const { datum: params } = state.params;
  const { datum: old, value } = state.vault;
  if (old.pending.length > 0) throw new Error(`${old.pending.length} order(s) in flight: collect or cancel them first`);
  const validity = actionValidity(wallet, params, ctx);
  const holdings = valueHoldings(value, scripts.tokens.vault, p.pools, params);
  const held = holdings.map((h) => p.pools.get(h.pool.index)!);
  checkFresh(held, params, validity.now);
  const { nav, invested } = netAssetValue(value, holdings, old, params);
  if (nav <= 0n) throw new Error(`the NAV is ${nav}: nothing can be settled at that price`);

  const shareUnit = unitOf(scripts.shares);
  const at = { nav, totalShares: old.totalShares, paused: params.paused };
  const fills: { utxo: UTxO.UTxO; fill: Fill }[] = [];
  const skipped: { utxo: UTxO.UTxO; why: string }[] = [];
  let lovelace = 0n;
  for (const o of sortUtxos(p.orders.map((x) => x.utxo))) {
    const { order } = p.orders.find((x) => refOf(x.utxo) === refOf(o))!;
    const fill = planFill(order, valueOf(o), shareUnit, at);
    if ("skip" in fill) {
      skipped.push({ utxo: o, why: fill.skip });
    } else if ((value.lovelace ?? 0n) + lovelace + fill.lovelace < MIN_VAULT_ADA) {
      skipped.push({ utxo: o, why: "the vault doesn't have enough Ada: turn liquidity into Ada first" });
    } else {
      lovelace += fill.lovelace;
      fills.push({ utxo: o, fill });
    }
  }
  const shares = fills.reduce((s, f) => s + f.fill.shares, 0n);

  const fee = await feeInput(wallet);
  const inputs = [state.vault.utxo, ...fills.map((f) => f.utxo), p.manager, fee];
  const ins = positions(inputs, "inputs");
  const references = positions(
    [
      state.params.utxo,
      refs.vault,
      refs.settle,
      ...(fills.length > 0 ? [refs.order] : []),
      ...held.flatMap((x) => [x.poolUtxo, x.oracleUtxo]),
    ],
    "reference inputs",
  );
  const paramsRef = references.of(state.params.utxo);
  const vaultOut = fills.length;

  let tx = wallet
    .newTx()
    .readFrom({ referenceInputs: references.sorted })
    .collectFrom({ inputs: [state.vault.utxo], redeemer: vaultRedeemerArg(paramsRef, state.vault.utxo), label: "vault" })
    .collectFrom({ inputs: [p.manager, fee] })
    .setValidity({ from: validity.from, to: validity.to });
  if (fills.length > 0) {
    tx = tx.collectFrom({ inputs: fills.map((f) => f.utxo), redeemer: UserOrderRedeemer.Fill(), label: "order: Fill" });
  }
  if (shares !== 0n) {
    tx = tx.mintAssets({
      assets: Assets.addByHex(Assets.fromLovelace(0n), scripts.shares.policyId, scripts.shares.tokenName, shares),
      redeemer: vaultRedeemerArg(paramsRef, state.vault.utxo),
      label: "vault: shares",
    });
  }
  tx = withdrawFrom(
    tx,
    scripts,
    "settle",
    settleRedeemer({
      indices: { paramsRef, vaultIn: ins.of(state.vault.utxo), vaultOut },
      managerIn: ins.of(p.manager),
      valuations: holdings.map((h, i) => ({
        poolIdx: h.pool.index,
        poolRef: references.of(held[i]!.poolUtxo),
        oracleRef: references.of(held[i]!.oracleUtxo),
        value: h.value,
      })),
    }),
  );
  for (const { fill } of fills) {
    tx = tx.payToAddress({
      address: addressFromPlutus(fill.order.payout, scripts.networkId),
      assets: toAssets(fill.payout),
      autoMinUtxo: true,
    });
  }
  const datum: VaultDatum = {
    totalShares: old.totalShares + shares,
    nav: nav + lovelace,
    invested,
    cost: old.cost,
    pending: [],
    lastActivity: validity.now,
  };
  tx = payVault(tx, ctx, addValues(value, { lovelace }), datum);
  tx = giveBack(tx, p.manager);
  return { built: await buildExact(tx, inputs), fills, skipped, nav, datum };
}

/** Left in the vault by `settle`: its output needs its min Ada, which grows with the datum. */
const MIN_VAULT_ADA = 5_000_000n;

// ---------------------------------------------------------------------------
// Exit
// ---------------------------------------------------------------------------

/**
 * Run `exit`: burn the wallet's shares for their part of every asset in the vault. Only
 * once the manager has been gone for `escape_timeout`. What is in flight on Minswap
 * isn't counted: cancel and collect it first.
 */
export async function buildExitTx(ctx: VaultCtx, shares: bigint) {
  const { wallet, scripts, refs, state } = ctx;
  const { datum: params } = state.params;
  const { datum: old, value } = state.vault;
  const validity = actionValidity(wallet, params, ctx);
  if (validity.now <= old.lastActivity + params.escapeTimeout) {
    throw new Error(`the manager is active: exits are only possible ${params.escapeTimeout / 1000n} s after its latest transaction`);
  }
  if (shares <= 0n) throw new Error("the shares to burn must be positive");
  const shareUnit = unitOf(scripts.shares);
  const held: UTxO.UTxO[] = [];
  let total = 0n;
  for (const u of (await wallet.getWalletUtxos()).filter((x) => has(x, scripts.shares))) {
    if (total >= shares) break;
    held.push(u);
    total += Assets.getByUnit(u.assets, shareUnit);
  }
  if (total < shares) throw new Error(`the wallet has ${total} shares, not ${shares}`);

  const taken: Value = Object.fromEntries(
    Object.entries(value)
      .filter(([unit]) => unit !== unitOf(scripts.tokens.vault))
      .map(([unit, q]) => [unit, q - remaining(q, shares, old.totalShares)]),
  );
  // A UTxO with shares can also pay the fee, and may be all that the wallet has.
  const heldAda = held.reduce((s, u) => s + Assets.lovelaceOf(u.assets), 0n);
  const own = heldAda >= FEE_INPUT ? held : [...held, await feeInput(wallet, held)];
  const inputs = [state.vault.utxo, ...own];
  const ins = positions(inputs, "inputs");
  const references = positions([state.params.utxo, refs.vault, refs.exit], "reference inputs");
  const paramsRef = references.of(state.params.utxo);

  let tx = wallet
    .newTx()
    .readFrom({ referenceInputs: references.sorted })
    .collectFrom({ inputs: [state.vault.utxo], redeemer: vaultRedeemerArg(paramsRef, state.vault.utxo), label: "vault" })
    .collectFrom({ inputs: own })
    .mintAssets({
      assets: Assets.addByHex(Assets.fromLovelace(0n), scripts.shares.policyId, scripts.shares.tokenName, -shares),
      redeemer: vaultRedeemerArg(paramsRef, state.vault.utxo),
      label: "vault: shares",
    })
    .setValidity({ from: validity.from, to: validity.to });
  tx = withdrawFrom(
    tx,
    scripts,
    "exit",
    exitRedeemer({ indices: { paramsRef, vaultIn: ins.of(state.vault.utxo), vaultOut: 0 }, shares }),
  );
  const left = (x: bigint) => remaining(x, shares, old.totalShares);
  tx = payVault(tx, ctx, subtractValue(value, taken), {
    ...old,
    totalShares: old.totalShares - shares,
    nav: left(old.nav),
    invested: left(old.invested),
    cost: left(old.cost),
  });
  return { built: await buildExact(tx, inputs), taken };
}

// ---------------------------------------------------------------------------
// Params
// ---------------------------------------------------------------------------

/** The admin changes the params. The script only checks that they're well formed. */
export async function buildUpdateParamsTx(ctx: VaultCtx, admin: UTxO.UTxO, next: ParamsDatum) {
  const { utxo } = ctx.state.params;
  const tx = ctx.wallet
    .newTx()
    .readFrom({ referenceInputs: [ctx.refs.params] })
    .collectFrom({ inputs: [utxo], redeemer: UNIT, label: "params" })
    .collectFrom({ inputs: [admin] })
    .payToAddress({ address: utxo.address, assets: utxo.assets, datum: inline(paramsDatum(next)), autoMinUtxo: true });
  return giveBack(tx, admin).build();
}

/**
 * The admin lists more pools, after those that are there: the vault's datum, its orders and
 * Porcini know a pool by its position. The same transaction mints their price feeds and
 * publishes the first prices, so no pool is ever listed without one.
 *
 * `listed` makes a pool's entry in the params, given its feed.
 */
export async function buildAddPoolsTx(
  ctx: VaultCtx,
  admin: UTxO.UTxO,
  added: readonly { price: Rational; listed: (oracleFeed: Asset) => ParamsDatum["pools"][number] }[],
) {
  if (added.length === 0) throw new Error("there is no pool to add");
  const { utxo, datum } = ctx.state.params;
  const seed = await feeInput(ctx.wallet);
  const { oneShot, oracleFeed } = ctx.scripts.laterFeeds(refOf(seed));
  const desk = deskAddress(await ctx.wallet.address());
  const feeds = added.map((_, i) => oracleFeed(datum.pools.length + i));
  const next: ParamsDatum = { ...datum, pools: [...datum.pools, ...added.map((p, i) => p.listed(feeds[i]!))] };
  let tx = ctx.wallet
    .newTx()
    .readFrom({ referenceInputs: [ctx.refs.params] })
    .collectFrom({ inputs: [utxo], redeemer: UNIT, label: "params" })
    .collectFrom({ inputs: [admin, seed] })
    .attachScript({ script: oneShot })
    .mintAssets({
      assets: feeds.reduce((a, t) => Assets.addByHex(a, t.policyId, t.tokenName, 1n), Assets.fromLovelace(0n)),
      redeemer: UNIT,
      label: "one_shot_token",
    })
    .payToAddress({ address: utxo.address, assets: utxo.assets, datum: inline(paramsDatum(next)), autoMinUtxo: true });
  for (const [i, feed] of feeds.entries()) {
    tx = tx.payToAddress({
      address: desk,
      assets: toAssets({ lovelace: TOKEN_ADA, [unitOf(feed)]: 1n }),
      datum: inline(oracleDatum({ price: added[i]!.price, timestamp: ctx.clock })),
      autoMinUtxo: true,
    });
  }
  return giveBack(tx, admin).build();
}

/** Output references as the SDK wants them. */
export const toInput = (ref: string) => {
  const [txHash, index] = ref.split("#");
  return new TransactionInput.TransactionInput({ transactionId: TransactionHash.fromHex(txHash!), index: BigInt(index!) });
};
