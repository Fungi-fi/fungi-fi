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
//
// buildCreatePoolTx, buildOrderTx and buildCancelOrdersTx also take an
// optional OwnerFunds: a script (script-owner.ts) owns the funds and the key
// wallet only builds, signs and pays the fee (spec/minswap-script-owner.md).
// The batch and expired-order cancel attach the datum a script receiver needs.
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
  Redeemers,
  ScriptDataHash,
  ScriptHash,
  Transaction,
  TransactionBody,
  TransactionHash,
  TransactionWitnessSet,
  TxOut,
  type UTxO,
} from "@evolution-sdk/evolution";
import * as CostModel from "@evolution-sdk/evolution/CostModel";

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
  type ExtraOrderDatum,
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
import { factoryCovers, isAda, lpAssetName, MAX_INT64, type PoolPlan } from "./pool.js";
import {
  addValues,
  datumHashHex,
  OWNER_SPEND_REDEEMER,
  receiverOutputDatum,
  selectOwnerUtxos,
  spendDatum,
  type DatumResolver,
  type ScriptOwner,
} from "./script-owner.js";
import type { MinswapDeployment, ScriptName } from "./scripts.js";

/** Lovelace locked in the factory and global-setting outputs (topped up to min-UTxO if short). */
export const INIT_OUTPUT_LOVELACE = 5_000_000n;

type Unit = { policyId: string; tokenName: string };
const single = (lovelace: bigint, a: Unit) =>
  Assets.addByHex(Assets.fromLovelace(lovelace), a.policyId, a.tokenName, 1n);

// ---------------------------------------------------------------------------
// 0. A script as the owner of a transaction's funds (spec/minswap-script-owner.md)
// ---------------------------------------------------------------------------

/** What the CLIs use of a built transaction, whether the SDK's or patched here. */
export type BuiltTx = {
  toTransaction(): Promise<Transaction.Transaction>;
  signAndSubmit(): Promise<TransactionHash.TransactionHash>;
  /** The SDK's chaining result (spent and new UTxOs), when the SDK built it unpatched. */
  chainResult?: () => { consumed: readonly UTxO.UTxO[]; available: readonly UTxO.UTxO[]; txHash: string };
};

/**
 * A script that owns the funds of a transaction a key wallet builds: the
 * wallet signs, pays the fee and gives the collateral; the script's UTxOs
 * pay for the rest and what they don't spend goes back to the script.
 */
export type OwnerFunds = {
  owner: ScriptOwner;
  /** The script's UTxOs (at owner.address). */
  utxos: readonly UTxO.UTxO[];
  /** Full datums by hash: for spending datum-hash UTxOs and for InlineDatum receivers. */
  datums: DatumResolver;
};

type TxBuilder = ReturnType<Client.SigningClient["newTx"]>;
/** Options for the SDK's build, e.g. `availableUtxos` to chain on outputs not yet confirmed. */
export type BuildOptions = NonNullable<Parameters<TxBuilder["build"]>[0]>;
type Evaluator = NonNullable<NonNullable<Parameters<TxBuilder["build"]>[0]>["evaluator"]>;

const canSpend = (funds: OwnerFunds) => (u: UTxO.UTxO) => {
  const s = spendDatum(u, funds.datums);
  return !s.needed || s.datum !== undefined;
};

/**
 * Spend the script's UTxOs that cover `need` (plus any `always` ones), with
 * the txValidator attached. Returns the full datums of the spent datum-hash
 * UTxOs (the ledger wants them in the witness set) and what is left over.
 */
function spendFromOwner(tx: TxBuilder, funds: OwnerFunds, need: Value, always: readonly UTxO.UTxO[] = []) {
  const sel = selectOwnerUtxos(funds.utxos, need, { spendable: canSpend(funds), always });
  const witnessDatums = sel.selected.flatMap((u) => {
    const s = spendDatum(u, funds.datums);
    return s.needed ? [s.datum!] : [];
  });
  const next = tx
    .collectFrom({ inputs: sel.selected, redeemer: OWNER_SPEND_REDEEMER, label: "fungi-fi: txValidator" })
    .attachScript({ script: funds.owner.script });
  return { tx: next, ...sel, witnessDatums };
}

/** `value` back to the script (no datum), unless it is empty. */
const payBackToOwner = (tx: TxBuilder, funds: OwnerFunds, value: Value) =>
  Object.values(value).some((q) => q > 0n)
    ? tx.payToAddress({ address: funds.owner.address, assets: toAssets(value), autoMinUtxo: true })
    : tx;

const withPlutusData = (tx: Transaction.Transaction, datums: readonly Data.Data[]) =>
  new Transaction.Transaction({
    ...tx,
    witnessSet: new TransactionWitnessSet.TransactionWitnessSet({
      ...tx.witnessSet,
      plutusData: [...(tx.witnessSet.plutusData ?? []), ...datums],
    }),
  });

/**
 * Add the full datums of spent datum-hash UTxOs to a built transaction.
 * Evolution SDK 0.5.19 leaves them out (txBuilder.js: "datum resolution not
 * yet implemented"), and the ledger refuses the transaction without them
 * (MissingRequiredDatums). Adding them changes the script data hash, which is
 * recomputed with the same cost models (found by reproducing the SDK's hash),
 * and the size, so the fee goes up by the extra bytes and the change output
 * (the wallet's, last) pays it.
 */
export async function addWitnessDatums(
  client: Client.SigningClient,
  tx: Transaction.Transaction,
  datums: readonly Data.Data[],
): Promise<Transaction.Transaction> {
  const pp = await client.getProtocolParameters();
  const redeemers = tx.witnessSet.redeemers;
  const original = tx.body.scriptDataHash;
  if (!redeemers || !original) throw new Error("addWitnessDatums: the transaction runs no script");
  const costs = (lang: keyof typeof pp.costModels, on: boolean) =>
    new CostModel.CostModel({ costs: on ? Object.values(pp.costModels[lang]).map((v) => BigInt(v)) : [] });
  let models: CostModel.CostModels | undefined;
  for (let mask = 0; mask < 8 && !models; mask++) {
    const m = new CostModel.CostModels({
      PlutusV1: costs("PlutusV1", (mask & 1) !== 0),
      PlutusV2: costs("PlutusV2", (mask & 2) !== 0),
      PlutusV3: costs("PlutusV3", (mask & 4) !== 0),
    });
    if (ScriptDataHash.toHex(Redeemers.toScriptDataHash(redeemers, m)) === ScriptDataHash.toHex(original)) models = m;
  }
  if (!models) throw new Error("addWitnessDatums: could not reproduce the transaction's script data hash");

  const withData = withPlutusData(tx, datums);
  const scriptDataHash = Redeemers.toScriptDataHash(redeemers, models, withData.witnessSet.plutusData);
  const grown = Transaction.toCBORBytes(withData).length - Transaction.toCBORBytes(tx).length;
  // 16 bytes' margin: the fee and change fields can each grow a byte or two.
  const extra = BigInt(pp.minFeeA) * BigInt(grown + 16);

  const outputs = [...tx.body.outputs];
  const change = outputs[outputs.length - 1];
  if (!change) throw new Error("addWitnessDatums: no change output to pay the extra fee from");
  outputs[outputs.length - 1] = new TxOut.TransactionOutput({ ...change, assets: Assets.subtractLovelace(change.assets, extra) });
  return new Transaction.Transaction({
    ...withData,
    body: new TransactionBody.TransactionBody({
      ...tx.body,
      outputs: outputs as unknown as typeof tx.body.outputs,
      fee: tx.body.fee + extra,
      scriptDataHash,
    }),
  });
}

/**
 * Build, adding the witness datums when there are any: the provider's
 * evaluator gets them too (it runs the scripts on the transaction as given).
 */
async function buildWithDatums(
  client: Client.SigningClient,
  tx: TxBuilder,
  datums: readonly Data.Data[],
  options?: BuildOptions,
): Promise<BuiltTx> {
  const unique = [...new Map(datums.map((d) => [datumHashHex(d), d])).values()];
  if (unique.length === 0) return tx.build(options);
  const evaluator = {
    evaluate: (t: Transaction.Transaction, additional: readonly UTxO.UTxO[] | undefined) =>
      client.effect.evaluateTx(withPlutusData(t, unique), additional ? [...additional] : undefined),
  } as unknown as Evaluator;
  const built = await tx.build({ ...options, evaluator });
  const patched = await addWitnessDatums(client, await built.toTransaction(), unique);
  return { toTransaction: async () => patched, signAndSubmit: () => signAndSubmitTx(client, patched) };
}

/**
 * Give the script funds from the wallet (the protocol wallet): one output at
 * the script's address holding `value`, with no datum. The txValidator is
 * PlutusV3, so it can spend a UTxO without a datum.
 */
export async function buildFundOwnerTx(client: Client.SigningClient, owner: ScriptOwner, value: Value): Promise<BuiltTx> {
  return client.newTx().payToAddress({ address: owner.address, assets: toAssets(value), autoMinUtxo: true }).build();
}

/**
 * Return everything the script can spend here to the wallet (as change): every
 * UTxO with no datum or an inline datum, and every datum-hash UTxO whose datum
 * is known. The txValidator approves each.
 */
export async function buildOwnerSweepTx(client: Client.SigningClient, funds: OwnerFunds): Promise<BuiltTx> {
  const spendable = funds.utxos.filter(canSpend(funds));
  if (spendable.length === 0) throw new Error(`script ${funds.owner.hash} holds nothing spendable here`);
  const spent = spendFromOwner(client.newTx(), funds, {}, spendable);
  return buildWithDatums(client, spent.tx, spent.witnessDatums);
}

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
 *
 * With `funds`, a script owns the pool: its UTxOs pay the pool's value
 * (reserves and 4.5 ADA) and the creator's LP goes to the script in an
 * output of its own (the factory doesn't constrain where it goes); the
 * wallet pays the fee and the new factory output's ADA.
 */
export async function buildCreatePoolTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  refScripts: { authen: UTxO.UTxO; factory: UTxO.UTxO },
  plan: PoolPlan,
  factory: FactoryUtxo,
  funds?: OwnerFunds,
): Promise<BuiltTx> {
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

  let tx = client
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
    });
  if (!funds) return tx.build();

  // The pool's value less what the transaction mints into it.
  const need: Value = addValues(
    { lovelace: plan.poolLovelace },
    isAda(plan.assetA) ? {} : { [plan.assetA.policyId + plan.assetA.tokenName]: plan.amountA },
    { [plan.assetB.policyId + plan.assetB.tokenName]: plan.amountB },
  );
  const spent = spendFromOwner(tx, funds, need);
  tx = payBackToOwner(spent.tx, funds, addValues(spent.leftover, { [policy + plan.lpName]: plan.creatorLp }));
  return buildWithDatums(client, tx, spent.witnessDatums);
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
    // LP tokens can be traded like any other: a pool that has them as an asset isn't theirs
    if (lpAssetName(datum.assetA, datum.assetB) !== lpName) continue;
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
 *
 * With `funds` the script is the owner: the order's value comes from the
 * script's UTxOs (the rest goes back to the script, after the order), the
 * canceller is OAMSpendScript(script hash) and both receivers are the
 * script's address with `receiverDatum`. No Minswap script runs here, so
 * nothing checks these choices on chain until fungi-fi's own validator does.
 */
export async function buildOrderTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  order: { lpAsset: Asset; step: OrderStep; maxBatcherFee: bigint; value: Value; expiry?: OrderExpiry },
  funds?: OwnerFunds & { receiverDatum: ExtraOrderDatum },
  /** Build options; `availableUtxos` chains a wallet's orders without waiting for confirmations. */
  options?: BuildOptions,
): Promise<BuiltTx> {
  if (order.expiry && order.expiry.maxTip > (order.value.lovelace ?? 0n)) {
    throw new Error(`max tip ${order.expiry.maxTip} is more than the ${order.value.lovelace ?? 0n} lovelace the order holds`);
  }
  const owner = funds ? funds.owner.address : await client.address();
  const me = plutusAddressOf(owner);
  const receiverDatum: ExtraOrderDatum = funds?.receiverDatum ?? { type: "NoDatum" };
  const datum: OrderDatum = {
    canceller: funds
      ? { type: "SpendScript", hash: funds.owner.hash }
      : { type: "Signature", hash: KeyHash.toHex(walletKeyHash(owner)) },
    refundReceiver: me,
    refundReceiverDatum: receiverDatum,
    successReceiver: me,
    successReceiverDatum: receiverDatum,
    lpAsset: order.lpAsset,
    step: order.step,
    maxBatcherFee: order.maxBatcherFee,
    expiry: order.expiry,
  };
  let tx = client.newTx();
  let witnessDatums: Data.Data[] = [];
  let leftover: Value = {};
  if (funds) ({ tx, leftover, witnessDatums } = spendFromOwner(tx, funds, order.value));
  // The order is the first output.
  tx = tx.payToAddress({
    address: orderAddressFor(d, owner),
    assets: toAssets(order.value),
    datum: new InlineDatum.InlineDatum({ data: orderDatum(datum) }),
    autoMinUtxo: true,
  });
  if (funds) tx = payBackToOwner(tx, funds, leftover);
  return buildWithDatums(client, tx, witnessDatums, options);
}

/** Whether `funds`' script (or else this wallet's key) may cancel the order. */
export const cancellableBy = (o: OrderUtxo, canceller: { type: "Signature" | "SpendScript"; hash: string }) =>
  o.datum.canceller.type === canceller.type && o.datum.canceller.hash === canceller.hash;

/**
 * Cancel the wallet's own orders (redeemer CancelOrderByOwner). The order
 * validator only checks the canceller: for an OAMSignature canceller, that
 * the transaction is signed by that key. The funds return as change.
 *
 * With `funds`, the orders' canceller is OAMSpendScript(script hash): the
 * validator wants an input from that script, so one of the script's UTxOs is
 * spent too, and it and the orders' funds go back to the script in one
 * output. No signature is needed for the orders (the wallet signs only for
 * its fee input).
 */
export async function buildCancelOrdersTx(
  client: Client.SigningClient,
  refScripts: { order: UTxO.UTxO },
  orders: readonly OrderUtxo[],
  funds?: OwnerFunds,
): Promise<BuiltTx> {
  if (orders.length === 0) throw new Error("no orders to cancel");
  if (funds) {
    for (const o of orders) {
      if (!cancellableBy(o, { type: "SpendScript", hash: funds.owner.hash })) {
        throw new Error(`order ${TransactionHash.toHex(o.utxo.transactionId)}#${o.utxo.index} is not cancellable by script ${funds.owner.hash}`);
      }
    }
    // The cheapest authorising input: a spendable UTxO, preferring no datum hash, then the least ADA.
    const auth = funds.utxos
      .filter(canSpend(funds))
      .sort((x, y) => {
        const hx = x.datumOption?._tag === "DatumHash" ? 1 : 0;
        const hy = y.datumOption?._tag === "DatumHash" ? 1 : 0;
        if (hx !== hy) return hx - hy;
        const [ax, ay] = [Assets.getByUnit(x.assets, "lovelace"), Assets.getByUnit(y.assets, "lovelace")];
        return ax < ay ? -1 : ax > ay ? 1 : 0;
      })[0];
    if (!auth) throw new Error(`script ${funds.owner.hash} holds no spendable UTxO to authorise the cancel: fund it first`);
    let tx = client
      .newTx()
      .readFrom({ referenceInputs: [refScripts.order] })
      .collectFrom({
        inputs: orders.map((o) => o.utxo),
        redeemer: OrderRedeemer.CancelOrderByOwner(),
        label: "order: CancelOrderByOwner",
      });
    const spent = spendFromOwner(tx, funds, {}, [auth]);
    tx = payBackToOwner(spent.tx, funds, addValues(spent.total, ...orders.map((o) => fromAssets(o.utxo.assets))));
    return buildWithDatums(client, tx, spent.witnessDatums);
  }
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
 * A script refund receiver gets the datum the order names
 * (validate_cancel_expired_orders: "If sender is script address, the output
 * have to attach the defined datum"); an InlineDatum one comes from `datums`.
 */
export function planExpiredRefunds(orders: readonly OrderUtxo[], now: bigint, datums?: DatumResolver) {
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
    let datum;
    try {
      datum = receiverOutputDatum(o.datum.refundReceiver.payment.type === "Script", o.datum.refundReceiverDatum, datums);
    } catch (err) {
      throw new Error(`order ${id}: ${(err as Error).message}`);
    }
    const value = fromAssets(o.utxo.assets);
    const lovelace = value.lovelace ?? 0n;
    const tip = e.maxTip < lovelace ? e.maxTip : lovelace;
    return { order: o, value: { ...value, lovelace: lovelace - tip }, tip, datum };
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
 *             its tokens and at least its lovelace minus max tip, and for a
 *             script receiver the order's refund datum; then change
 */
export async function buildCancelExpiredOrdersTx(
  client: Client.SigningClient,
  d: MinswapDeployment,
  ctx: {
    refScripts: { order: UTxO.UTxO; expiredOrderCancel: UTxO.UTxO };
    networkId: number;
    now?: bigint;
    /** Full datums for InlineDatum refund receivers. */
    datums?: DatumResolver;
  },
  orders: readonly OrderUtxo[],
) {
  const { from, refunds } = planExpiredRefunds(orders, ctx.now ?? BigInt(Date.now()), ctx.datums);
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
      datum: r.datum,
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
 *
 * The upper bound must also lie within the chain's forecast horizon (3k/f
 * slots past the tip), or the node can't evaluate the scripts ("PastHorizon").
 * That is 36 hours on mainnet and preprod, so it never binds there; on the
 * devnet (k = 100, f = 1) it is 300 s, so with `horizonMs` the bound is capped
 * at now + horizon − 30 s: now + 270 s, a 290 s range with midpoint now + 125 s.
 */
export const BATCH_VALIDITY_MS = 540_000n;
/** Room below the horizon for the node's tip to lag our clock. */
export const HORIZON_MARGIN_MS = 30_000n;
export function batchValidity(now: bigint, horizonMs?: bigint) {
  const from = now - 20_000n;
  const to = from + BATCH_VALIDITY_MS;
  if (horizonMs === undefined) return { from, to };
  const cap = now + horizonMs - HORIZON_MARGIN_MS;
  if (cap <= from) throw new Error(`the chain's forecast horizon (${horizonMs} ms) is too short for a batch`);
  return { from, to: to < cap ? to : cap };
}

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
    /** Full datums for InlineDatum receivers (the order holds only the hash). */
    datums?: DatumResolver;
    /** The chain's forecast horizon: caps the validity range (batchValidity). */
    horizonMs?: bigint;
    /** Now, in POSIX ms; the clock's if left out. */
    now?: bigint;
  },
  pool: PoolUtxo,
  orders: readonly OrderUtxo[],
) {
  const batcher = walletKeyHash(await client.address());
  const { from, to } = batchValidity(ctx.now ?? BigInt(Date.now()), ctx.horizonMs);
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
    let datum;
    try {
      // A script receiver gets the order's datum (validate_order_receiver); a key receiver none.
      datum = receiverOutputDatum(receiver.payment.type === "Script", receiverDatum, ctx.datums);
    } catch (err) {
      throw new Error(`order ${TransactionHash.toHex(r.order.utxo.transactionId)}#${r.order.utxo.index}: ${(err as Error).message}`);
    }
    tx = tx.payToAddress({
      address: addressFromPlutus(receiver, ctx.networkId),
      assets: toAssets(r.applied.outputValue),
      datum,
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
