// A world for the vault's tests: Minswap and the vault on the emulator, with the real
// compiled scripts of both.
import { Address, Assets, InlineDatum, KeyHash, TransactionHash, type UTxO } from "@evolution-sdk/evolution";

import { globalSetting, poolDatum, type Asset } from "../minswap/data.js";
import { amountOut, poolValue } from "../minswap/liquidity.js";
import { ADA, planPool, unitOf } from "../minswap/pool.js";
import { deriveMinswap, loadMinswapBlueprint } from "../minswap/scripts.js";
import { loadProjectBlueprint } from "../minswap/test-tokens.js";
import { fromAssets, signAndSubmitTx, toAssets, walletKeyHash } from "../minswap/txs.js";
import { defaultParams } from "./config.js";
import type { ParamsDatum, Rational } from "./data.js";
import { aikenAvailable, Emulator } from "./emulator.js";
import { deriveVault } from "./scripts.js";
import {
  createVault,
  openVault,
  publishVaultRefs,
  receiptOf,
  registerVault,
  type Receipt,
  type SessionConfig,
  type Submit,
} from "./session.js";
import { refOf } from "./txs.js";

/** BIP-39's own test phrase, which anyone can spend from. */
const MNEMONIC = `${"test ".repeat(23)}sauce`;
const ADA_UNIT = 1_000_000n;

/** The scripts of both protocols and aiken are needed. Undefined if one is missing. */
export function worldParts() {
  const minswap = loadMinswapBlueprint();
  const project = loadProjectBlueprint();
  return minswap && project?.validators.some((v) => v.title.startsWith("enoki/")) && aikenAvailable() ? { minswap, project } : undefined;
}

export type TestPool = { token: Asset; ada: bigint; amount: bigint; fee: bigint; feeSharing?: bigint };

export const TOKEN_A: Asset = { policyId: "a1".repeat(28), tokenName: "" };
export const TOKEN_B: Asset = { policyId: "b2".repeat(28), tokenName: "02" };

/** One like ADA/TKN0 and one like ADA/TKN4 of the devnet, 100 times smaller. */
export const POOLS: readonly TestPool[] = [
  { token: TOKEN_A, ada: 52_806_108_413n, amount: 170_499_338_552n, fee: 30n, feeSharing: 1666n },
  { token: TOKEN_B, ada: 19_469_221_351n, amount: 7_338_968n, fee: 100n, feeSharing: 3666n },
];

type Parts = NonNullable<ReturnType<typeof worldParts>>;

/** A chain with funded wallets and Minswap, as if its deploy.ts had run. */
export async function makeMinswap(parts: Parts, pools: readonly TestPool[] = POOLS) {
  const chain = new Emulator(1_800_000_000_000n);
  const walletOf = (accountIndex: number) => chain.read.withSeed({ mnemonic: MNEMONIC, accountIndex });
  const [batcher, manager, user, other] = [walletOf(1), walletOf(4), walletOf(5), walletOf(6)];
  for (const [w, ada] of [[batcher, 1_000n], [manager, 5_000n], [user, 10_000n], [other, 5_000n]] as const) {
    const address = await w.address();
    for (const lovelace of [10n, 10n, ada]) chain.seed({ address, assets: Assets.fromLovelace(lovelace * ADA_UNIT) });
  }

  const d = deriveMinswap(
    parts.minswap,
    {
      seedTxIn: `${"11".repeat(32)}#0`,
      factoryNFTName: "MSF",
      poolNFTName: "MSP",
      globalSettingNFTName: "MSGS",
      poolStakeCredential: { type: "Key", hash: "22".repeat(28) },
    },
    0,
  );
  const role = { type: "Signature" as const, hash: "33".repeat(28) };
  const batcherKey = KeyHash.toHex(walletKeyHash(await batcher.address()));
  chain.seed({
    address: Address.fromBech32(d.addresses.globalSetting),
    assets: toAssets({ lovelace: 5n * ADA_UNIT, [d.assets.globalSetting.policyId + d.assets.globalSetting.tokenName]: 1n }),
    datumOption: new InlineDatum.InlineDatum({
      data: globalSetting({
        batchers: [{ type: "Signature", hash: batcherKey }],
        poolFeeUpdater: role,
        feeSharingTaker: role,
        poolStakeKeyUpdater: role,
        poolDynamicFeeUpdater: role,
        admin: role,
      }),
    }),
  });
  const holder = new Address.Address({ networkId: 0, paymentCredential: KeyHash.fromHex("44".repeat(28)) });
  const publish = (script: UTxO.UTxO["scriptRef"]) => chain.seed({ address: holder, assets: Assets.fromLovelace(100n * ADA_UNIT), scriptRef: script });
  const minswapRefs = {
    pool: publish(d.scripts.pool),
    order: publish(d.scripts.order),
    poolBatching: publish(d.scripts.poolBatching),
  };
  chain.registered.add(d.hashes.poolBatchingHash);

  const addPool = (p: TestPool) => {
    const plan = planPool(
      { assetA: ADA, amountA: p.ada, assetB: p.token, amountB: p.amount, baseFeeNumerator: p.fee },
      d.hashes.poolBatchingHash,
    );
    const lpAsset = { policyId: d.hashes.authenPolicyId, tokenName: plan.lpName };
    const state = {
      datumReserveA: p.ada,
      datumReserveB: p.amount,
      valueReserveA: p.ada,
      valueReserveB: p.amount,
      totalLiquidity: plan.totalLiquidity,
    };
    chain.seed({
      address: Address.fromBech32(d.addresses.poolCreation),
      assets: toAssets(poolValue({ lpAsset, poolNft: d.assets.poolAuthen, assetA: ADA, assetB: p.token }, state, plan.poolLp)),
      datumOption: new InlineDatum.InlineDatum({ data: poolDatum({ ...plan.datum, feeSharingNumerator: p.feeSharing }) }),
    });
  };
  for (const p of pools) addPool(p);

  return { addPool, chain, walletOf, batcher, manager, user, other, d, minswapRefs };
}

/** That, and the vault, made with its own transactions. */
export async function makeWorld(
  parts: Parts,
  opts: { pools?: readonly TestPool[]; /** How many of them the vault starts with: all, if left out. */ listed?: number; seedAda?: bigint; params?: Partial<ParamsDatum> } = {},
) {
  const pools = opts.pools ?? POOLS;
  const listed = pools.slice(0, opts.listed);
  const { addPool, chain, walletOf, batcher, manager, user, other, d, minswapRefs } = await makeMinswap(parts, pools);

  /** Every transaction, with what it cost. */
  const receipts: Receipt[] = [];
  const submit: Submit = async (label, wallet, tx) => {
    const hash = TransactionHash.toHex(await signAndSubmitTx(wallet, tx));
    chain.advance(1_000n); // a block of the devnet
    const receipt = receiptOf(label, hash, chain.lastSize, tx);
    receipts.push(receipt);
    return receipt;
  };
  // The genesis comes first, since the wallet could spend the seed for something else.
  const seed = (await manager.getWalletUtxos())[0]!;
  const scripts = deriveVault(parts.project, refOf(seed), 0);
  const config: SessionConfig = { read: chain.read, manager, scripts, d, minswapRefs, submit, clock: () => chain.now, horizonMs: 300_000n };
  const params = {
    ...defaultParams({
      scripts,
      d,
      treasury: await manager.address(),
      pools: listed.map((p) => p.token),
    }),
    ...opts.params,
  };
  const prices = listed.map((p): Rational => ({ num: p.ada, den: p.amount }));
  await createVault(config, seed, { params, seedAda: opts.seedAda ?? 1_000n * ADA_UNIT, prices });
  await publishVaultRefs(config);
  await registerVault(config);
  const vault = await openVault(config);

  return {
    ...vault,
    /** The same vault, for another way to run it. */
    open: (over: Partial<SessionConfig>) => openVault({ ...config, ...over }),
    addPool,
    chain,
    walletOf,
    d,
    minswapRefs,
    receipts,
    batcher,
    manager,
    user,
    other,
    submit,

    /** Buy a pool's token with `lovelace`, as anyone could, which moves its price. */
    async movePrice(index: number, lovelace: bigint) {
      const p = (await vault.pools([index])).get(index)!;
      const before = p.view.datum;
      const out = amountOut(before.reserveA, before.reserveB, lovelace, before.baseFeeANumerator);
      const value = fromAssets(p.poolUtxo.assets);
      const token = unitOf(pools[index]!.token);
      chain.utxos.delete(refOf(p.poolUtxo));
      chain.seed({
        address: p.poolUtxo.address,
        assets: toAssets({ ...value, lovelace: value.lovelace! + lovelace, [token]: value[token]! - out }),
        datumOption: new InlineDatum.InlineDatum({
          data: poolDatum({ ...before, reserveA: before.reserveA + lovelace, reserveB: before.reserveB - out }),
        }),
      });
    },
  };
}

export type World = Awaited<ReturnType<typeof makeWorld>>;
