// The Minswap DEX V2 deployment transactions, built with Evolution SDK.
//
// Each builder returns an unsigned, balanced transaction; the caller signs and
// submits it. The rules each one must satisfy are in spec/minswap-deployment.md
// and come from vendor/minswap-dex-v2 (amm-v2-docs/amm-v2-specs.md section 3.4.1,
// validators/authen_minting_policy.ak).
//
//   buildInitTx               DEX initialisation: mint MSF + MSGS, create the
//                             factory and global-setting UTxOs
//   buildReferenceScriptTx    publish one script as a reference script
//   buildStakeRegistrationTx  register script stake credentials (legacy cert;
//                             sign and submit with signAndSubmitTx)
//   buildCreatePoolTx         create a liquidity pool (any wallet; spec 3.4.2 and
//                             spec/minswap-create-pool.md)
//   buildOrderTx              place a swap, deposit or withdraw order (any wallet)
//   buildCancelOrdersTx       cancel the wallet's own orders
//   buildBatchTx              apply orders to a pool (whitelisted batcher only)
//                             (spec 3.4.3, 3.4.4 and spec/minswap-liquidity.md)
//   buildUpdatePoolFeeTx,     a pool's fee admin, each signed by its GlobalSetting
//   buildUpdateDynamicFeeTx,  role (spec 3.4.5, 3.4.6 and spec/minswap-lp-fees.md)
//   buildWithdrawFeeSharingTx
import {
  Address,
  Assets,
  Certificate,
  Client,
  Data,
  InlineDatum,
  KeyHash,
  NativeScripts,
  ScriptHash,
  Transaction,
  TransactionBody,
  TransactionHash,
  type UTxO,
} from "@evolution-sdk/evolution";

import {
  AuthenRedeemer,
  decodeFactoryDatum,
  decodeGlobalSetting,
  decodeGlobalSettingBatchers,
  decodeOrderDatum,
  decodePoolDatum,
  FACTORY_HEAD,
  FACTORY_TAIL,
  factoryDatum,
  factoryRedeemer,
  globalSetting,
  orderDatum,
  OrderRedeemer,
  poolBatchingRedeemer,
  poolDatum,
  PoolRedeemer,
  type Asset,
  type CredentialHash,
  type GlobalSetting,
  type OrderDatum,
  type OrderExpiry,
  type OrderStep,
  type PlutusAddress,
  type PoolAuthorizationMethod,
  type PoolDatum,
  type UpdatePoolParametersAction,
} from "./data.js";
import {
  planUpdateDynamicFee,
  planUpdatePoolFee,
  planWithdrawFeeSharing,
  type PoolFeeSettings,
} from "./fees.js";
import {
  applyOrders,
  batchTimeApproximation,
  orderInputIndexes,
  viewPool,
  type AppliedOrder,
  type PoolView,
  type Value,
} from "./liquidity.js";
import { factoryCovers, isAda, MAX_INT64, type PoolPlan } from "./pool.js";
import type { MinswapDeployment, ScriptName } from "./scripts.js";

/** Lovelace locked in the factory and global-setting outputs (topped up to min-UTxO if short). */
export const INIT_OUTPUT_LOVELACE = 5_000_000n;

type Unit = { policyId: string; tokenName: string };
const single = (lovelace: bigint, a: Unit) =>
  Assets.addByHex(Assets.fromLovelace(lovelace), a.policyId, a.tokenName, 1n);

// ---------------------------------------------------------------------------
// 1. DEX initialisation
// ---------------------------------------------------------------------------

/**
 * DEX initialisation (spec 3.4.1, AuthenRedeemer `DexInitialization`).
 *
 * Inputs:  the seed UTxO named by the authen script's `out_ref` parameter
 *          (plus whatever the wallet adds for fees).
 * Mint:    +1 MSF and +1 MSGS under the authen policy; nothing else.
 * Outputs: factory UTxO        factory script address, ADA + MSF only,
 *                              inline FactoryDatum { head: #00, tail: #ff…ff00 }
 *          global setting UTxO authen script address, ADA + MSGS only,
 *                              inline GlobalSetting
 *          change              back to the wallet
 *
 * The policy also requires that no other output holds exactly MSF and that
 * only one output sits at the authen script address; the builder adds neither.
 */
export async function buildInitTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  opts: { seed: UTxO.UTxO; globalSetting: GlobalSetting },
) {
  const { factory: msf, globalSetting: msgs } = d.assets;
  const mint = Assets.addByHex(
    Assets.addByHex(Assets.fromLovelace(0n), msf.policyId, msf.tokenName, 1n),
    msgs.policyId,
    msgs.tokenName,
    1n,
  );

  return client
    .newTx()
    .collectFrom({ inputs: [opts.seed] })
    .attachScript({ script: d.scripts.authen })
    .mintAssets({
      assets: mint,
      redeemer: AuthenRedeemer.DexInitialization(),
      label: "authen: DexInitialization",
    })
    .payToAddress({
      address: Address.fromBech32(d.addresses.factory),
      assets: single(INIT_OUTPUT_LOVELACE, msf),
      datum: new InlineDatum.InlineDatum({ data: factoryDatum(FACTORY_HEAD, FACTORY_TAIL) }),
      autoMinUtxo: true,
    })
    .payToAddress({
      address: Address.fromBech32(d.addresses.globalSetting),
      assets: single(INIT_OUTPUT_LOVELACE, msgs),
      datum: new InlineDatum.InlineDatum({ data: globalSetting(opts.globalSetting) }),
      autoMinUtxo: true,
    })
    .build();
}

// ---------------------------------------------------------------------------
// 2. Reference scripts
// ---------------------------------------------------------------------------

/**
 * Publish one script as a reference script: a single output to `holder`
 * carrying the script, with the min-UTxO the ledger asks for its size.
 *
 * One script per transaction: pool_batching alone is about 15.6 KB, close to a
 * 16 KB max transaction size.
 */
export async function buildReferenceScriptTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  name: ScriptName,
  holder: Address.Address,
) {
  return client
    .newTx()
    .payToAddress({
      address: holder,
      assets: Assets.fromLovelace(0n),
      script: d.scripts[name],
      autoMinUtxo: true,
    })
    .build();
}

// ---------------------------------------------------------------------------
// 3. Stake registration
// ---------------------------------------------------------------------------

/** The script stake credentials the DEX needs registered. */
export const stakeScripts = (d: MinswapDeployment) => [
  // Every batch withdraws 0 ADA from the pool-batching reward address.
  d.hashes.poolBatchingHash,
  // Every expired-order cancellation withdraws from this reward address.
  d.hashes.expiredOrderCancelHash,
];

/**
 * Register script stake credentials with the legacy certificate (CDDL tag 0,
 * `stake_registration`). The ledger requires no witness for it, which matters
 * because these are Plutus V2 scripts: V2 cannot see Conway certificates, so
 * the Conway `reg_cert` (tag 7, which must be witnessed) is not an option.
 *
 * Evolution SDK 0.5.19 can't build this directly. Its `registerStakeLegacy`
 * insists on a redeemer for a script credential, and a redeemer would make the
 * ledger run the script on a certificate. Its balancer also counts no deposit
 * for a legacy registration, although the ledger charges `keyDeposit` for one
 * (devnet run: "ValueNotConservedUTxO", 4 ADA short for two certificates).
 *
 * So the transaction is built with Conway `reg_cert` placeholders on key-hash
 * credentials carrying the same 28 bytes: a key-hash `reg_cert` needs no
 * redeemer, and the balancer reserves its `coin`, the same `keyDeposit` the
 * legacy certificate costs. Before signing, each placeholder is replaced by a
 * legacy `stake_registration` of the script hash. That certificate is a few
 * bytes shorter (no coin field), so the fee is overpaid by a few hundred
 * lovelace and stays valid; inputs, outputs and the deposit total don't change.
 *
 * Returns the patched transaction; sign and submit it with `signAndSubmitTx`.
 */
export async function buildStakeRegistrationTx(
  client: Client.SigningClient,
  scriptHashes: readonly string[],
) {
  let builder = client.newTx();
  for (const h of scriptHashes) {
    builder = builder.registerStake({ stakeCredential: KeyHash.fromHex(h) });
  }
  const tx = await (await builder.build()).toTransaction();

  const certs = tx.body.certificates;
  if (!certs) throw new Error("stake registration: the built transaction has no certificates");
  const wanted = new Set(scriptHashes.map((h) => h.toLowerCase()));
  let switched = 0;
  const patched = certs.map((c) => {
    if (c._tag !== "RegCert" || c.stakeCredential._tag !== "KeyHash") return c;
    const hex = KeyHash.toHex(c.stakeCredential);
    if (!wanted.has(hex)) return c;
    switched++;
    return new Certificate.StakeRegistration({ stakeCredential: ScriptHash.fromHex(hex) });
  });
  if (switched !== scriptHashes.length) {
    throw new Error(
      `stake registration: expected ${scriptHashes.length} placeholder certificates, found ${switched}`,
    );
  }

  return new Transaction.Transaction({
    ...tx,
    body: new TransactionBody.TransactionBody({
      ...tx.body,
      certificates: patched as unknown as typeof certs,
    }),
  });
}

// ---------------------------------------------------------------------------
// 4. Create a liquidity pool (any wallet)
// ---------------------------------------------------------------------------

/** A factory linked-list element on chain. */
export type FactoryUtxo = { utxo: UTxO.UTxO; head: string; tail: string };

/**
 * Every factory UTxO: the MSF token under the factory script's payment
 * credential, whatever stake part the address carries (the validator only
 * matches the payment credential). Queried by credential first, which
 * Blockfrost-style indexers serve; the enterprise factory address is also
 * queried, for indexers that only answer by address. Results are merged.
 */
export async function listFactoryUtxos(
  client: Client.SigningClient,
  d: MinswapDeployment,
): Promise<FactoryUtxo[]> {
  const unit = d.assets.factory.policyId + d.assets.factory.tokenName;
  const queries = [
    client.getUtxosWithUnit(ScriptHash.fromHex(d.hashes.factoryHash), unit),
    client.getUtxosWithUnit(Address.fromBech32(d.addresses.factory), unit),
  ];
  const seen = new Map<string, UTxO.UTxO>();
  for (const r of await Promise.allSettled(queries)) {
    if (r.status !== "fulfilled") continue;
    for (const u of r.value) seen.set(`${TransactionHash.toHex(u.transactionId)}#${u.index}`, u);
  }

  const out: FactoryUtxo[] = [];
  for (const u of seen.values()) {
    const pay = u.address.paymentCredential;
    if (pay._tag !== "ScriptHash" || ScriptHash.toHex(pay) !== d.hashes.factoryHash) continue;
    if (Assets.getByUnit(u.assets, unit) !== 1n) continue;
    if (u.datumOption?._tag !== "InlineDatum") continue;
    const f = decodeFactoryDatum(u.datumOption.data);
    if (f) out.push({ utxo: u, ...f });
  }
  return out;
}

/**
 * The factory element whose (head, tail) brackets `lpName`. Exactly one
 * exists unless the pool already exists, in which case `lpName` is some
 * element's head or tail.
 */
export function selectFactory(factories: readonly FactoryUtxo[], lpName: string): FactoryUtxo {
  if (factories.some((f) => f.head === lpName || f.tail === lpName)) {
    throw new Error(`a pool with LP token ${lpName} already exists`);
  }
  const hits = factories.filter((f) => factoryCovers(f, lpName));
  if (hits.length === 0) {
    throw new Error(`no factory UTxO covers LP token ${lpName} (${factories.length} factory UTxOs found)`);
  }
  if (hits.length > 1) throw new Error(`${hits.length} factory UTxOs cover ${lpName}: the linked list is broken`);
  return hits[0]!;
}

/**
 * Create a liquidity pool (spec 3.4.2). Any wallet can do this; no admin
 * signature is involved. Scripts come from reference inputs, as on mainnet,
 * where the factory and authen scripts are too large to attach.
 *
 * Inputs:     the factory UTxO whose (head, tail) brackets the new LP name,
 *             redeemer FactoryRedeemer { asset_a, asset_b }; plus the
 *             wallet's UTxOs holding the initial reserves and fees
 * Reference:  the authen and factory reference-script UTxOs
 * Mint:       +1 MSF, +1 MSP, +MAX_INT64 LP under the authen policy,
 *             redeemer CreatePool
 * Outputs:    factory (head, lp)  same address as the spent factory, ADA + MSF
 *             factory (lp, tail)  same address as the spent factory, ADA + MSF
 *             pool                pool creation address, exactly 4.5 ADA (+ reserve A
 *                                 if A is ADA), reserve A, reserve B, 1 MSP and
 *                                 MAX_INT64 - (total_liquidity - 10) LP;
 *                                 inline PoolDatum
 *             change              to the wallet, carrying total_liquidity - 10 LP
 */
export async function buildCreatePoolTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  refScripts: { authen: UTxO.UTxO; factory: UTxO.UTxO },
  plan: PoolPlan,
  factory: FactoryUtxo,
) {
  const policy = d.hashes.authenPolicyId;
  const { factory: msf, poolAuthen: msp } = d.assets;

  const mint = [
    [msf.tokenName, 1n],
    [msp.tokenName, 1n],
    [plan.lpName, MAX_INT64],
  ] as const;
  const mintAssets = mint.reduce(
    (acc, [name, q]) => Assets.addByHex(acc, policy, name, q),
    Assets.fromLovelace(0n),
  );

  // The pool value must equal the expected value exactly, so no autoMinUtxo.
  let poolValue = Assets.fromLovelace(plan.poolLovelace);
  if (!isAda(plan.assetA)) {
    poolValue = Assets.addByHex(poolValue, plan.assetA.policyId, plan.assetA.tokenName, plan.amountA);
  }
  poolValue = Assets.addByHex(poolValue, plan.assetB.policyId, plan.assetB.tokenName, plan.amountB);
  poolValue = Assets.addByHex(poolValue, policy, plan.lpName, plan.poolLp);
  poolValue = Assets.addByHex(poolValue, policy, msp.tokenName, 1n);

  const factoryOut = (head: string, tail: string) => ({
    address: factory.utxo.address,
    assets: single(0n, msf),
    datum: new InlineDatum.InlineDatum({ data: factoryDatum(head, tail) }),
    autoMinUtxo: true,
  });

  return client
    .newTx()
    .readFrom({ referenceInputs: [refScripts.authen, refScripts.factory] })
    .collectFrom({
      inputs: [factory.utxo],
      redeemer: factoryRedeemer(plan.assetA, plan.assetB),
      label: "factory: create pool",
    })
    .mintAssets({
      assets: mintAssets,
      redeemer: AuthenRedeemer.CreatePool(),
      label: "authen: CreatePool",
    })
    .payToAddress(factoryOut(factory.head, plan.lpName))
    .payToAddress(factoryOut(plan.lpName, factory.tail))
    .payToAddress({
      address: Address.fromBech32(d.addresses.poolCreation),
      assets: poolValue,
      datum: new InlineDatum.InlineDatum({ data: poolDatum(plan.datum) }),
      autoMinUtxo: false,
    })
    .build();
}

// ---------------------------------------------------------------------------
// 5. Devnet helper: a test token to pair with ADA
// ---------------------------------------------------------------------------

/**
 * Mint `quantity` of a token under a native-script policy signed by the
 * wallet's payment key (one policy per wallet, any token name). For giving
 * devnet wallets something to pool; on preprod and mainnet pools pair real
 * tokens, and this is not part of the Minswap protocol.
 */
export async function buildMintTestTokenTx(
  client: Client.SigningClient,
  tokenNameHex: string,
  quantity: bigint,
) {
  const wallet = await client.address();
  const pkh = wallet.paymentCredential;
  if (pkh._tag !== "KeyHash") throw new Error("wallet payment credential is not a key");
  const script = NativeScripts.makeScriptPubKey(pkh.hash);
  const policyId = ScriptHash.toHex(ScriptHash.fromScript(script));
  const tx = await client
    .newTx()
    .attachScript({ script })
    .mintAssets({ assets: Assets.addByHex(Assets.fromLovelace(0n), policyId, tokenNameHex, quantity) })
    .build();
  return { tx, asset: { policyId, tokenName: tokenNameHex } };
}

// ---------------------------------------------------------------------------
// 6. Orders: swap, deposit, withdraw and zap-out (spec 3.4.3, 3.4.4,
//    spec/minswap-liquidity.md, spec/minswap-swap.md, spec/minswap-zap-out.md,
//    spec/minswap-order-expiry.md)
// ---------------------------------------------------------------------------
//
// On Minswap V2 a wallet never touches the pool. It locks an order at the
// order script (swap, deposit, withdraw or zap-out), and a whitelisted batcher
// spends the order and the pool together, paying the result to the order's
// receiver. The order transaction and the cancel transactions are what a
// wallet (or, for an expired order, anyone) signs on every network; the batch
// transaction is what Minswap's batchers sign on preprod and mainnet, and what
// the devnet's batcher (deploy.ts account 1) signs here.

export const toAssets = (v: Value) => Assets.fromRecord(v);
export const fromAssets = (a: Assets.Assets): Value =>
  Object.fromEntries(Assets.getUnits(a).map((u) => [u, Assets.getByUnit(a, u)]));

const credHex = (c: KeyHash.KeyHash | ScriptHash.ScriptHash): CredentialHash =>
  c._tag === "KeyHash" ? { type: "Key", hash: KeyHash.toHex(c) } : { type: "Script", hash: ScriptHash.toHex(c) };
const credOf = (c: CredentialHash) => (c.type === "Key" ? KeyHash.fromHex(c.hash) : ScriptHash.fromHex(c.hash));

/** A ledger address as the Plutus Address an order datum carries. */
export const plutusAddressOf = (a: Address.Address): PlutusAddress => ({
  payment: credHex(a.paymentCredential),
  stake: a.stakingCredential ? credHex(a.stakingCredential) : undefined,
});

/** The ledger address a Plutus Address names on `networkId`. */
export const addressFromPlutus = (p: PlutusAddress, networkId: number) =>
  new Address.Address({
    networkId,
    paymentCredential: credOf(p.payment),
    stakingCredential: p.stake ? credOf(p.stake) : undefined,
  });

/**
 * Where a wallet's orders go: the order script's payment credential with the
 * wallet's own stake credential, so ADA waiting in an order stays delegated to
 * the owner (what Minswap's interface does). A wallet without a stake key uses
 * the enterprise order address. The validators never look at this stake part.
 */
export function orderAddressFor(d: MinswapDeployment, owner: Address.Address) {
  const order = Address.fromBech32(d.addresses.order);
  return new Address.Address({
    networkId: order.networkId,
    paymentCredential: order.paymentCredential,
    stakingCredential: owner.stakingCredential,
  });
}

export function walletKeyHash(a: Address.Address): KeyHash.KeyHash {
  if (a.paymentCredential._tag !== "KeyHash") throw new Error("wallet payment credential is not a key");
  return a.paymentCredential;
}

/** Anything that can query UTxOs by unit: a provider client or a wallet client. */
export type UtxoReader = Pick<Client.SigningClient, "getUtxosWithUnit">;

/** A pool UTxO, read and checked the way the batching validator reads it. */
export type PoolUtxo = { utxo: UTxO.UTxO; view: PoolView };

/**
 * The live pool for `lpName`: the UTxO under the pool script's payment
 * credential holding the pool NFT and that LP token. Queried by credential
 * (pools can carry different stake parts), falling back to the creation
 * address for indexers that only answer by address.
 */
export async function findPool(
  client: UtxoReader,
  d: MinswapDeployment,
  lpName: string,
): Promise<PoolUtxo | undefined> {
  const lpAsset = { policyId: d.hashes.authenPolicyId, tokenName: lpName };
  const msp = d.assets.poolAuthen;
  const lpUnit = lpAsset.policyId + lpAsset.tokenName;
  const queries = [
    client.getUtxosWithUnit(ScriptHash.fromHex(d.hashes.poolHash), lpUnit),
    client.getUtxosWithUnit(Address.fromBech32(d.addresses.poolCreation), lpUnit),
  ];
  const seen = new Map<string, UTxO.UTxO>();
  for (const r of await Promise.allSettled(queries)) {
    if (r.status !== "fulfilled") continue;
    for (const u of r.value) seen.set(`${TransactionHash.toHex(u.transactionId)}#${u.index}`, u);
  }
  const pools: PoolUtxo[] = [];
  for (const u of seen.values()) {
    const pay = u.address.paymentCredential;
    if (pay._tag !== "ScriptHash" || ScriptHash.toHex(pay) !== d.hashes.poolHash) continue;
    if (Assets.getByUnit(u.assets, msp.policyId + msp.tokenName) !== 1n) continue;
    if (u.datumOption?._tag !== "InlineDatum") continue;
    const datum = decodePoolDatum(u.datumOption.data);
    pools.push({ utxo: u, view: viewPool(datum, fromAssets(u.assets), lpAsset, msp) });
  }
  if (pools.length > 1) throw new Error(`${pools.length} pool UTxOs hold LP ${lpName}: expected one`);
  return pools[0];
}

/** An order UTxO with its datum decoded. */
export type OrderUtxo = { utxo: UTxO.UTxO; datum: OrderDatum };

/** Decode the order UTxOs among `utxos` (those under the order script with an OrderDatum). */
export function decodeOrders(d: MinswapDeployment, utxos: readonly UTxO.UTxO[]): OrderUtxo[] {
  const out: OrderUtxo[] = [];
  for (const u of utxos) {
    const pay = u.address.paymentCredential;
    if (pay._tag !== "ScriptHash" || ScriptHash.toHex(pay) !== d.hashes.orderHash) continue;
    if (u.datumOption?._tag !== "InlineDatum") continue;
    try {
      out.push({ utxo: u, datum: decodeOrderDatum(u.datumOption.data) });
    } catch {
      // not an order datum: not ours to touch
    }
  }
  return out;
}

/**
 * Place a swap, deposit, withdraw or zap-out order (spec 3.4.3). Any wallet;
 * no script runs.
 *
 * Outputs: order  order script address (with the owner's stake key), inline
 *                 OrderDatum { canceller: owner's key, refund and success
 *                 receiver: the owner's address with no datum, lp_asset,
 *                 step, max_batcher_fee, expiry (optional) }; value: the swap
 *                 input, the deposit or the LP, plus max batcher fee, plus ADA
 *                 to carry the result
 *          change back to the wallet
 */
export async function buildOrderTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  order: { lpAsset: Asset; step: OrderStep; maxBatcherFee: bigint; value: Value; expiry?: OrderExpiry },
) {
  if (order.expiry && order.expiry.maxTip > (order.value.lovelace ?? 0n)) {
    throw new Error(`max tip ${order.expiry.maxTip} is more than the ${order.value.lovelace ?? 0n} lovelace the order holds`);
  }
  const owner = await client.address();
  const me = plutusAddressOf(owner);
  const datum: OrderDatum = {
    canceller: { type: "Signature", hash: KeyHash.toHex(walletKeyHash(owner)) },
    refundReceiver: me,
    refundReceiverDatum: { type: "NoDatum" },
    successReceiver: me,
    successReceiverDatum: { type: "NoDatum" },
    lpAsset: order.lpAsset,
    step: order.step,
    maxBatcherFee: order.maxBatcherFee,
    expiry: order.expiry,
  };
  return client
    .newTx()
    .payToAddress({
      address: orderAddressFor(d, owner),
      assets: toAssets(order.value),
      datum: new InlineDatum.InlineDatum({ data: orderDatum(datum) }),
      autoMinUtxo: true,
    })
    .build();
}

/**
 * Cancel the wallet's own orders (redeemer CancelOrderByOwner). The order
 * validator only checks the canceller: for an OAMSignature canceller, that
 * the transaction is signed by that key. The funds return as change.
 */
export async function buildCancelOrdersTx(
  client: Client.SigningClient,
  refScripts: { order: UTxO.UTxO },
  orders: readonly OrderUtxo[],
) {
  if (orders.length === 0) throw new Error("no orders to cancel");
  const me = KeyHash.toHex(walletKeyHash(await client.address()));
  for (const o of orders) {
    if (o.datum.canceller.type !== "Signature" || o.datum.canceller.hash !== me) {
      throw new Error(`order ${TransactionHash.toHex(o.utxo.transactionId)}#${o.utxo.index} is not cancellable by this wallet`);
    }
  }
  return client
    .newTx()
    .readFrom({ referenceInputs: [refScripts.order] })
    .collectFrom({
      inputs: orders.map((o) => o.utxo),
      redeemer: OrderRedeemer.CancelOrderByOwner(),
      label: "order: CancelOrderByOwner",
    })
    .addSigner({ keyHash: KeyHash.fromHex(me) })
    .build();
}

/**
 * The refunds an expired-order cancel pays, in ledger input order (tx hash,
 * then index), which is the order validate_cancel_expired_orders pairs inputs
 * with outputs. Each refund keeps every token and gives up at most the
 * order's max tip in lovelace. `from` is the validity lower bound to use.
 */
export function planExpiredRefunds(orders: readonly OrderUtxo[], now: bigint) {
  if (orders.length === 0) throw new Error("no orders to cancel");
  // The ledger turns `from` into the start of its slot, up to a slot (1 s)
  // earlier; the validator wants that start after each order's expiry.
  const from = now - 1_000n;
  const sorted = [...orders].sort((x, y) => {
    const [a, b] = [TransactionHash.toHex(x.utxo.transactionId), TransactionHash.toHex(y.utxo.transactionId)];
    return a !== b ? (a < b ? -1 : 1) : Number(x.utxo.index - y.utxo.index);
  });
  const refunds = sorted.map((o) => {
    const id = `${TransactionHash.toHex(o.utxo.transactionId)}#${o.utxo.index}`;
    const e = o.datum.expiry;
    if (!e) throw new Error(`order ${id} has no expiry: only its owner can cancel it`);
    if (!(e.time < from - 1_000n)) throw new Error(`order ${id} expires at ${e.time}: not yet expired`);
    if (o.datum.refundReceiverDatum.type !== "NoDatum") {
      throw new Error(`order ${id} refunds with a datum, which this canceller does not attach`);
    }
    const value = fromAssets(o.utxo.assets);
    const lovelace = value.lovelace ?? 0n;
    const tip = e.maxTip < lovelace ? e.maxTip : lovelace;
    return { order: o, value: { ...value, lovelace: lovelace - tip }, tip };
  });
  return { from, refunds };
}

/**
 * Return expired orders to their refund receivers (redeemer
 * CancelExpiredOrderByAnyone). Anyone may sign this; the canceller keeps up to
 * each order's max tip. The checks run in the expired-order-cancel withdrawal
 * script (order_validator.validate_expired_order_cancel):
 *
 * Reference:  order and expired-order-cancel scripts
 * Inputs:     the expired orders (redeemer CancelExpiredOrderByAnyone), and
 *             the canceller's own key UTxOs. No other script input: the
 *             validator takes every script input to be an order.
 * Withdrawal: 0 ADA from the expired-order-cancel script's reward address
 * Validity:   a finite lower bound after every order's expiry
 * Outputs:    first, one per order in ledger input order (sorted by tx hash,
 *             then index): to its refund receiver, with its datum rule, all of
 *             its tokens and at least its lovelace minus max tip; then change
 */
export async function buildCancelExpiredOrdersTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  ctx: { refScripts: { order: UTxO.UTxO; expiredOrderCancel: UTxO.UTxO }; networkId: number; now?: bigint },
  orders: readonly OrderUtxo[],
) {
  const { from, refunds } = planExpiredRefunds(orders, ctx.now ?? BigInt(Date.now()));
  let tx = client
    .newTx()
    .readFrom({ referenceInputs: [ctx.refScripts.order, ctx.refScripts.expiredOrderCancel] })
    .collectFrom({
      inputs: refunds.map((r) => r.order.utxo),
      redeemer: OrderRedeemer.CancelExpiredOrderByAnyone(),
      label: "order: CancelExpiredOrderByAnyone",
    })
    .withdraw({
      stakeCredential: ScriptHash.fromHex(d.hashes.expiredOrderCancelHash),
      amount: 0n,
      redeemer: Data.constr(0n, []), // the script ignores its redeemer
      label: "expired order cancel",
    })
    .setValidity({ from });
  for (const r of refunds) {
    tx = tx.payToAddress({
      address: addressFromPlutus(r.order.datum.refundReceiver, ctx.networkId),
      assets: toAssets(r.value),
      // Raising lovelace to the ledger minimum only shrinks the tip, which the validator allows.
      autoMinUtxo: true,
    });
  }
  return { built: await tx.build(), refunds };
}

/** The GlobalSetting UTxO (authen script address, MSGS), its batchers list and its roles. */
export async function findGlobalSetting(client: UtxoReader, d: MinswapDeployment) {
  const unit = d.assets.globalSetting.policyId + d.assets.globalSetting.tokenName;
  const [utxo] = await client.getUtxosWithUnit(Address.fromBech32(d.addresses.globalSetting), unit);
  if (!utxo || utxo.datumOption?._tag !== "InlineDatum") throw new Error("global setting UTxO not found");
  return {
    utxo,
    batchers: decodeGlobalSettingBatchers(utxo.datumOption.data),
    setting: decodeGlobalSetting(utxo.datumOption.data),
  };
}

export type BatchPlan = {
  results: { order: OrderUtxo; applied: AppliedOrder; fee: bigint }[];
  inputIndexes: number[];
  poolOut: { value: Value; datum: PoolDatum };
};

/**
 * Work out a batch: each order's output, the input indexes and the pool's next
 * state. `currentTime` is the batch's time approximation (needed when an order
 * has an expiry).
 */
export function planBatch(pool: PoolUtxo, orders: readonly OrderUtxo[], currentTime?: bigint, volFee?: bigint): BatchPlan {
  const applied = applyOrders(
    pool.view,
    orders.map((o) => ({ datum: o.datum, value: fromAssets(o.utxo.assets) })),
    currentTime,
    volFee,
  );
  return {
    results: applied.results.map((r, i) => ({ order: orders[i]!, ...r })),
    inputIndexes: orderInputIndexes(
      orders.map((o) => ({ txHash: TransactionHash.toHex(o.utxo.transactionId), outputIndex: Number(o.utxo.index) })),
    ),
    poolOut: applied.poolOut,
  };
}

/**
 * The batch's validity range: finite both ends and at most 10 minutes wide
 * (must_get_current_time_approximation). Minswap's mainnet batcher uses a
 * 540-slot (9 minute) range that starts when it builds the batch: in a sample
 * of 34 mainnet batches the start was 12 to 94 s (median 24 s) before the
 * block (spec/minswap-lp-fees.md, calibration). We do the same, starting 20 s
 * before `now` so a node clock a little behind ours still accepts it. The
 * midpoint, now + 250 s, is the time the validator checks order expiries against.
 */
export const BATCH_VALIDITY_MS = 540_000n;
export const batchValidity = (now: bigint) => ({ from: now - 20_000n, to: now - 20_000n + BATCH_VALIDITY_MS });

/**
 * Apply swap, deposit, withdraw and zap-out orders to one pool (spec 3.4.4, single pool).
 * Only a batcher listed in the GlobalSetting can sign this.
 *
 * Reference:  GlobalSetting UTxO; pool, order and pool-batching scripts
 * Inputs:     pool UTxO (redeemer Batching), each order (redeemer ApplyOrder),
 *             the batcher's own UTxOs for the fee
 * Withdrawal: 0 ADA from the pool-batching script's reward address, redeemer
 *             PoolBatchingRedeemer { batcher_index, orders_fee, input_indexes,
 *             None, [vol fee or None] }; this is where the batching rules run
 * Signer:     the batcher's key (PAMSignature)
 * Validity:   a finite range no longer than 10 minutes; its midpoint must
 *             not be after any order's expiry
 * Outputs:    one output per order, in processing order and first in the
 *             transaction, to the order's success (or, if killed, refund)
 *             receiver with exactly the computed value; then the pool output
 *             at the same address with the new value and datum; then change
 */
export async function buildBatchTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  ctx: {
    refScripts: { pool: UTxO.UTxO; order: UTxO.UTxO; poolBatching: UTxO.UTxO };
    globalSetting: UTxO.UTxO;
    batcherIndex: number;
    networkId: number;
    /** The batch's vol fee; undefined sends None, as Minswap's mainnet batcher does. */
    volFee?: bigint;
  },
  pool: PoolUtxo,
  orders: readonly OrderUtxo[],
) {
  const batcher = walletKeyHash(await client.address());
  const now = BigInt(Date.now());
  const { from, to } = batchValidity(now);
  const plan = planBatch(pool, orders, batchTimeApproximation(from, to), ctx.volFee);

  let tx = client
    .newTx()
    .readFrom({
      referenceInputs: [ctx.globalSetting, ctx.refScripts.pool, ctx.refScripts.order, ctx.refScripts.poolBatching],
    })
    .collectFrom({ inputs: [pool.utxo], redeemer: PoolRedeemer.Batching(), label: "pool: Batching" })
    .collectFrom({ inputs: orders.map((o) => o.utxo), redeemer: OrderRedeemer.ApplyOrder(), label: "order: ApplyOrder" })
    .withdraw({
      stakeCredential: ScriptHash.fromHex(d.hashes.poolBatchingHash),
      amount: 0n,
      redeemer: poolBatchingRedeemer({
        batcherIndex: BigInt(ctx.batcherIndex),
        ordersFee: plan.results.map((r) => r.fee),
        inputIndexes: plan.inputIndexes,
        volFee: ctx.volFee,
      }),
      label: "pool batching",
    })
    .addSigner({ keyHash: batcher })
    .setValidity({ from, to });

  for (const r of plan.results) {
    const receiver = r.applied.receiver === "success" ? r.order.datum.successReceiver : r.order.datum.refundReceiver;
    const receiverDatum =
      r.applied.receiver === "success" ? r.order.datum.successReceiverDatum : r.order.datum.refundReceiverDatum;
    if (receiver.payment.type === "Script" && receiverDatum.type !== "NoDatum") {
      throw new Error("orders paying a script receiver with a datum are not handled by this batcher");
    }
    tx = tx.payToAddress({
      address: addressFromPlutus(receiver, ctx.networkId),
      assets: toAssets(r.applied.outputValue),
      autoMinUtxo: false, // the validator checks the value exactly
    });
  }
  tx = tx.payToAddress({
    address: pool.utxo.address,
    assets: toAssets(plan.poolOut.value),
    datum: new InlineDatum.InlineDatum({ data: poolDatum(plan.poolOut.datum) }),
    autoMinUtxo: false,
  });
  return { built: await tx.build(), plan };
}

// ---------------------------------------------------------------------------
// Pool fee admin (pool_validator.validate_pool: UpdatePoolParameters,
// WithdrawFeeSharing; spec/minswap-lp-fees.md)
// ---------------------------------------------------------------------------

/**
 * The key that must sign for `role`, if it is this wallet's. On mainnet and
 * preprod every fee role is a Minswap key (calibration), so a fungi-fi wallet
 * is refused here instead of failing at the validator.
 */
export function requireRoleKey(role: PoolAuthorizationMethod, roleName: string, wallet: Address.Address): KeyHash.KeyHash {
  if (role.type !== "Signature") {
    throw new Error(`the GlobalSetting's ${roleName} is a ${role.type} role; only key roles are supported`);
  }
  const me = walletKeyHash(wallet);
  if (KeyHash.toHex(me) !== role.hash) {
    throw new Error(`this wallet's key is not the GlobalSetting's ${roleName} (${role.hash})`);
  }
  return me;
}

type AdminCtx = {
  refScripts: { pool: UTxO.UTxO };
  globalSetting: UTxO.UTxO;
};

/**
 * One pool, spent with an admin redeemer and recreated at the same address
 * with an inline datum.
 *
 * Reference:  GlobalSetting UTxO; pool script
 * Inputs:     the pool UTxO and the signer's own (key-address) UTxOs only:
 *             has_only_pool_and_author refuses any other script input
 * Signer:     the role's key (PAMSignature)
 * Mint:       none
 * Outputs:    the pool output (exact value, inline datum), then change
 */
async function buildPoolAdminTx(
  client: Client.SigningClient,
  ctx: AdminCtx,
  signer: KeyHash.KeyHash,
  pool: PoolUtxo,
  redeemer: Data.Data,
  label: string,
  out: { datum: PoolDatum; value: Value },
) {
  return client
    .newTx()
    .readFrom({ referenceInputs: [ctx.globalSetting, ctx.refScripts.pool] })
    .collectFrom({ inputs: [pool.utxo], redeemer, label })
    .addSigner({ keyHash: signer })
    .payToAddress({
      address: pool.utxo.address,
      assets: toAssets(out.value),
      datum: new InlineDatum.InlineDatum({ data: poolDatum(out.datum) }),
      autoMinUtxo: false, // the validator checks the value exactly
    })
    .build();
}

const UPDATE_ROLES: Record<Exclude<UpdatePoolParametersAction, "UpdatePoolStakeCredential">, keyof GlobalSetting> = {
  UpdatePoolFee: "poolFeeUpdater",
  UpdateDynamicFee: "poolDynamicFeeUpdater",
};

/** UpdatePoolFee (spec 3.4.5): new base fees and fee sharing; value unchanged. */
export async function buildUpdatePoolFeeTx(
  client: Client.SigningClient,
  ctx: AdminCtx & { setting: GlobalSetting },
  pool: PoolUtxo,
  settings: PoolFeeSettings,
) {
  const signer = requireRoleKey(ctx.setting.poolFeeUpdater, UPDATE_ROLES.UpdatePoolFee, await client.address());
  const datum = planUpdatePoolFee(pool.view.datum, settings);
  const value = fromAssets(pool.utxo.assets);
  const built = await buildPoolAdminTx(client, ctx, signer, pool, PoolRedeemer.UpdatePoolParameters("UpdatePoolFee"), "pool: UpdatePoolFee", { datum, value });
  return { built, datum };
}

/** UpdateDynamicFee (spec 3.4.5): only allow_dynamic_fee changes; value unchanged. */
export async function buildUpdateDynamicFeeTx(
  client: Client.SigningClient,
  ctx: AdminCtx & { setting: GlobalSetting },
  pool: PoolUtxo,
  allow: boolean,
) {
  const signer = requireRoleKey(ctx.setting.poolDynamicFeeUpdater, UPDATE_ROLES.UpdateDynamicFee, await client.address());
  const datum = planUpdateDynamicFee(pool.view.datum, allow);
  const value = fromAssets(pool.utxo.assets);
  const built = await buildPoolAdminTx(client, ctx, signer, pool, PoolRedeemer.UpdatePoolParameters("UpdateDynamicFee"), "pool: UpdateDynamicFee", { datum, value });
  return { built, datum };
}

/**
 * WithdrawFeeSharing (spec 3.4.6): the pool keeps its datum and loses the
 * whole protocol balance, which goes to the signer as change.
 */
export async function buildWithdrawFeeSharingTx(
  client: Client.SigningClient,
  ctx: AdminCtx & { setting: GlobalSetting },
  pool: PoolUtxo,
) {
  const signer = requireRoleKey(ctx.setting.feeSharingTaker, "feeSharingTaker", await client.address());
  const plan = planWithdrawFeeSharing(pool.view, fromAssets(pool.utxo.assets));
  const built = await buildPoolAdminTx(client, ctx, signer, pool, PoolRedeemer.WithdrawFeeSharing(), "pool: WithdrawFeeSharing", {
    datum: pool.view.datum,
    value: plan.poolOutValue,
  });
  return { built, plan };
}

/**
 * Sign a raw transaction with the client's wallet and submit it. A seed wallet
 * adds its payment-key witness only for inputs it finds in `utxos`, so the
 * wallet's UTxOs are passed in (without them: "MissingVKeyWitnessesUTXOW").
 */
export async function signAndSubmitTx(client: Client.SigningClient, tx: Transaction.Transaction) {
  const witnesses = await client.signTx(tx, { utxos: await client.getWalletUtxos() });
  const signed = Transaction.addVKeyWitnesses(tx, witnesses.vkeyWitnesses ?? []);
  return client.submitTx(signed);
}
