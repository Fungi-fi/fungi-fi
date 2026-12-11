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
import {
  Address,
  Assets,
  Certificate,
  Client,
  InlineDatum,
  KeyHash,
  ScriptHash,
  Transaction,
  TransactionBody,
  type UTxO,
} from "@evolution-sdk/evolution";

import {
  AuthenRedeemer,
  FACTORY_HEAD,
  FACTORY_TAIL,
  factoryDatum,
  globalSetting,
  type GlobalSetting,
} from "./data.js";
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

/** Sign a raw transaction with the client's wallet and submit it. */
export async function signAndSubmitTx(client: Client.SigningClient, tx: Transaction.Transaction) {
  const witnesses = await client.signTx(tx);
  const signed = Transaction.addVKeyWitnesses(tx, witnesses.vkeyWitnesses ?? []);
  return client.submitTx(signed);
}
