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
//   buildStakeRegistrationTx  register script stake credentials (legacy cert)
//   buildCreatePoolTx         create a liquidity pool (any wallet; spec 3.4.2 and
//                             spec/minswap-create-pool.md)
import {
  Address,
  Assets,
  Certificate,
  Client,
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
  FACTORY_HEAD,
  FACTORY_TAIL,
  factoryDatum,
  factoryRedeemer,
  globalSetting,
  poolDatum,
  type GlobalSetting,
} from "./data.js";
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
 * Evolution SDK 0.5.19's `registerStakeLegacy` insists on a redeemer for a
 * script credential, and a redeemer would make the ledger run the script on a
 * certificate. So the transaction is built with key-hash placeholders carrying
 * the same 28 bytes, then the credentials are switched to script hashes before
 * signing. Only the credential's tag changes: the size, deposit and fee are the
 * same, and neither kind of legacy registration needs a witness.
 *
 * Returns the patched transaction; sign it with `client.signTx` and submit it
 * (see `signAndSubmitTx`).
 */
export async function buildStakeRegistrationTx(
  client: Client.SigningClient,
  scriptHashes: readonly string[],
) {
  let builder = client.newTx();
  for (const h of scriptHashes) {
    builder = builder.registerStakeLegacy({ stakeCredential: KeyHash.fromHex(h) });
  }
  const tx = await (await builder.build()).toTransaction();

  const certs = tx.body.certificates;
  if (!certs) throw new Error("stake registration: the built transaction has no certificates");
  const wanted = new Set(scriptHashes.map((h) => h.toLowerCase()));
  let switched = 0;
  const patched = certs.map((c) => {
    if (c._tag !== "StakeRegistration" || c.stakeCredential._tag !== "KeyHash") return c;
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

/** Sign a raw transaction with the client's wallet and submit it. */
export async function signAndSubmitTx(client: Client.SigningClient, tx: Transaction.Transaction) {
  const witnesses = await client.signTx(tx);
  const signed = Transaction.addVKeyWitnesses(tx, witnesses.vkeyWitnesses ?? []);
  return client.submitTx(signed);
}
