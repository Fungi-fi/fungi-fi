// A small in-memory ledger for tests: the SDK's own client and builder on top of a
// map of UTxOs, with the compiled scripts run by `aiken tx simulate`. No devnet.
//
// It catches what a devnet would refuse about the vault's transactions: a script that
// fails, inputs that don't exist, a value that isn't conserved, a missing signature, an
// output under the minimum Ada, a validity range that isn't now, a withdrawal from a
// credential that isn't registered, and a transaction that is too big or too costly.
//
// It isn't the ledger. It doesn't check the fee, the collateral, the script data hash
// or the order of redeemers, and only knows about the size of reference scripts through
// the SDK's fee. A run on the devnet is still needed.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Address,
  Assets,
  Bytes,
  type Chain,
  Client,
  KeyHash,
  Redeemer,
  Script,
  ScriptHash,
  ScriptRef,
  Transaction,
  TransactionBody,
  TransactionHash,
  TransactionInput,
  TxOut,
  UTxO,
} from "@evolution-sdk/evolution";
import { Effect } from "effect";

/** Mainnet's parameters, as far as the builder uses them. No cost models: aiken has its own. */
const PROTOCOL_PARAMETERS = {
  minFeeA: 44,
  minFeeB: 155_381,
  maxTxSize: 16_384,
  maxValSize: 5_000,
  keyDeposit: 2_000_000n,
  poolDeposit: 500_000_000n,
  drepDeposit: 500_000_000n,
  govActionDeposit: 100_000_000_000n,
  priceMem: 0.0577,
  priceStep: 0.0000721,
  maxTxExMem: 14_000_000n,
  maxTxExSteps: 10_000_000_000n,
  coinsPerUtxoByte: 4_310n,
  collateralPercentage: 150,
  maxCollateralInputs: 3,
  minFeeRefScriptCostPerByte: 15,
  costModels: { PlutusV1: {}, PlutusV2: {}, PlutusV3: {} },
};

export const aikenAvailable = () => spawnSync("aiken", ["--version"], { stdio: "ignore" }).status === 0;

const refOf = (i: { transactionId: TransactionHash.TransactionHash; index: bigint }) =>
  `${TransactionHash.toHex(i.transactionId)}#${i.index}`;

/** A CBOR array of already encoded items, as hex. */
const cborArray = (items: readonly string[]) => `9f${items.join("")}ff`;

const inputOf = (u: UTxO.UTxO) => new TransactionInput.TransactionInput({ transactionId: u.transactionId, index: u.index });
const outputOf = (u: UTxO.UTxO) =>
  new TxOut.TransactionOutput({
    address: u.address,
    assets: u.assets,
    datumOption: u.datumOption,
    scriptRef: u.scriptRef && ScriptRef.fromBytes(Script.toCBOR(u.scriptRef)),
  });

export class Emulator {
  readonly utxos = new Map<string, UTxO.UTxO>();
  /** Script and key hashes registered for withdrawals. */
  readonly registered = new Set<string>();
  /** Size of the latest transaction, in bytes. */
  lastSize = 0;
  readonly read: Client.ReadClient;
  private genesis = 0n;

  /** `now` in POSIX ms. Slots are 1 s, from `zeroTime`. */
  constructor(
    public now: bigint,
    private readonly zeroTime = now - 1_000_000_000n,
  ) {
    const chain: Chain = {
      id: 0,
      name: "emulator",
      networkMagic: 42,
      epochLength: 432_000,
      slotConfig: { zeroTime: this.zeroTime, zeroSlot: 0n, slotLength: 1_000 },
    };
    this.read = Client.make(chain).withBlockfrost({ baseUrl: "http://emulator.invalid" });
    // Every client made from `read` reaches the chain through this one object, so
    // replacing its methods is enough: nothing goes to the network.
    const attempt = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => e as Error });
    Object.assign(this.read.effect, {
      getProtocolParameters: () => Effect.succeed(PROTOCOL_PARAMETERS),
      getUtxos: (at: Address.Address | ScriptHash.ScriptHash | KeyHash.KeyHash) => attempt(() => this.at(at)),
      getUtxosWithUnit: (at: Address.Address | ScriptHash.ScriptHash | KeyHash.KeyHash, unit: string) =>
        attempt(() => this.at(at).filter((u) => Assets.getByUnit(u.assets, unit) > 0n)),
      getUtxosByOutRef: (refs: readonly TransactionInput.TransactionInput[]) =>
        attempt(() => refs.flatMap((r) => this.utxos.get(refOf(r)) ?? [])),
      awaitTx: () => Effect.succeed(true),
      submitTx: (tx: Transaction.Transaction) => attempt(() => this.submit(tx)),
      evaluateTx: (tx: Transaction.Transaction) => attempt(() => this.evaluate(tx)),
    });
  }

  private at(where: Address.Address | ScriptHash.ScriptHash | KeyHash.KeyHash): UTxO.UTxO[] {
    return [...this.utxos.values()].filter((u) =>
      "hash" in where
        ? Bytes.toHex(u.address.paymentCredential.hash) === Bytes.toHex(where.hash)
        : Address.toBech32(u.address) === Address.toBech32(where),
    );
  }

  /** Create a UTxO from nothing, as a faucet or an earlier transaction would have. */
  seed(u: Omit<ConstructorParameters<typeof UTxO.UTxO>[0], "transactionId" | "index">): UTxO.UTxO {
    const id = (this.genesis++).toString(16).padStart(64, "0");
    const utxo = new UTxO.UTxO({ ...u, transactionId: TransactionHash.fromHex(id), index: 0n });
    this.utxos.set(`${id}#0`, utxo);
    return utxo;
  }

  /** Give a UTxO another transaction id, to choose its position among the sorted inputs. */
  relocate(u: UTxO.UTxO, to: "first" | "last") {
    const n = (this.genesis++).toString(16);
    const id = to === "first" ? n.padStart(64, "0") : n.padStart(64, "f");
    this.utxos.delete(refOf(u));
    const moved = new UTxO.UTxO({ ...u, transactionId: TransactionHash.fromHex(id), index: 0n });
    this.utxos.set(refOf(moved), moved);
  }

  advance(ms: bigint) {
    this.now += ms;
  }

  private resolve(refs: readonly TransactionInput.TransactionInput[]): UTxO.UTxO[] {
    return refs.map((r) => {
      const u = this.utxos.get(refOf(r));
      if (!u) throw new Error(`no such UTxO: ${refOf(r)}`);
      return u;
    });
  }

  /** Run every script: what each redeemer costs, in order. Throws what aiken reports if one fails. */
  private simulate(tx: Transaction.Transaction): { mem: bigint; steps: bigint }[] {
    const all = this.resolve([...tx.body.inputs, ...(tx.body.referenceInputs ?? [])]);
    const dir = mkdtempSync(join(tmpdir(), "vault-emulator-"));
    try {
      const write = (name: string, hex: string) => {
        const path = join(dir, name);
        writeFileSync(path, hex);
        return path;
      };
      const out = execFileSync(
        "aiken",
        [
          "tx",
          "simulate",
          write("tx", Transaction.toCBORHex(tx)),
          write("inputs", cborArray(all.map((u) => TransactionInput.toCBORHex(inputOf(u))))),
          write("outputs", cborArray(all.map((u) => TxOut.toCBORHex(outputOf(u))))),
          "--slot-length",
          "1000",
          "--zero-time",
          String(this.zeroTime),
          "--zero-slot",
          "0",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      return (JSON.parse(out) as { mem: number; cpu: number }[]).map((r) => ({ mem: BigInt(r.mem), steps: BigInt(r.cpu) }));
    } catch (e) {
      const { stderr, stdout } = e as { stderr?: string; stdout?: string };
      throw new Error(`a script failed:\n${stderr ?? ""}${stdout ?? ""}${stderr === undefined ? String(e) : ""}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  private evaluate(tx: Transaction.Transaction) {
    const costs = this.simulate(tx);
    const redeemers = tx.witnessSet.redeemers?.toArray() ?? [];
    if (costs.length !== redeemers.length) throw new Error(`${redeemers.length} redeemers, and ${costs.length} scripts ran`);
    return redeemers.map((r, i) => ({
      redeemer_tag: r.tag,
      redeemer_index: Number(r.index),
      ex_units: new Redeemer.ExUnits(costs[i]!),
    }));
  }

  private submit(tx: Transaction.Transaction): TransactionHash.TransactionHash {
    const { body } = tx;
    const inputs = this.resolve(body.inputs);
    const refs = this.resolve(body.referenceInputs ?? []);
    const spent = new Set(inputs.map(refOf));
    if (refs.some((r) => spent.has(refOf(r)))) throw new Error("a UTxO is both spent and referenced");

    const size = Transaction.toCBORBytes(tx).length;
    if (size > PROTOCOL_PARAMETERS.maxTxSize) throw new Error(`transaction too big: ${size} bytes`);

    const slot = (this.now - this.zeroTime) / 1_000n;
    const { validityIntervalStart: from, ttl: to } = body;
    if ((from !== undefined && slot < from) || (to !== undefined && slot >= to)) {
      throw new Error(`outside its validity range: slot ${slot} is not in ${from}..${to}`);
    }

    // Signatures: every key input and every required signer.
    const signed = new Set((tx.witnessSet.vkeyWitnesses ?? []).map((w) => KeyHash.toHex(KeyHash.fromVKey(w.vkey))));
    const needed = new Set((body.requiredSigners ?? []).map((k) => KeyHash.toHex(k)));
    for (const u of inputs) {
      if (u.address.paymentCredential._tag === "KeyHash") needed.add(KeyHash.toHex(u.address.paymentCredential));
    }
    for (const k of needed) if (!signed.has(k)) throw new Error(`missing the signature of ${k}`);

    let deposits = 0n;
    for (const c of body.certificates ?? []) {
      if (c._tag !== "StakeRegistration") throw new Error(`certificate ${c._tag} isn't supported by the emulator`);
      const hash = Bytes.toHex(c.stakeCredential.hash);
      if (this.registered.has(hash)) throw new Error(`${hash} is already registered`);
      this.registered.add(hash);
      deposits += PROTOCOL_PARAMETERS.keyDeposit;
    }
    for (const [account, amount] of body.withdrawals?.withdrawals.entries() ?? []) {
      const hash = Bytes.toHex(account.stakeCredential.hash);
      if (!this.registered.has(hash)) throw new Error(`withdrawal from ${hash}, which isn't registered`);
      if (amount !== 0n) throw new Error("no rewards to withdraw");
    }

    const outputs = body.outputs as readonly TxOut.TransactionOutput[];
    for (const [i, o] of outputs.entries()) {
      const min = (160n + BigInt(TxOut.toCBORBytes(o).length)) * PROTOCOL_PARAMETERS.coinsPerUtxoByte;
      const has = Assets.lovelaceOf(o.assets);
      if (has < min) throw new Error(`output ${i} holds ${has} lovelace, under the minimum ${min}`);
    }

    const balance = new Map<string, bigint>();
    const add = (unit: string, q: bigint) => balance.set(unit, (balance.get(unit) ?? 0n) + q);
    const addAll = (a: Assets.Assets, sign: bigint) => {
      for (const unit of Assets.getUnits(a)) add(unit, sign * Assets.getByUnit(a, unit));
    };
    for (const u of inputs) addAll(u.assets, 1n);
    for (const o of outputs) addAll(o.assets, -1n);
    for (const [policy, names] of body.mint?.map.entries() ?? []) {
      for (const [name, q] of names.entries()) add(Bytes.toHex(policy.hash) + Bytes.toHex(name.bytes), q);
    }
    add("lovelace", -body.fee - deposits);
    const off = [...balance].filter(([, q]) => q !== 0n);
    if (off.length > 0) throw new Error(`value not conserved: ${off.map(([u, q]) => `${q} ${u}`).join(", ")}`);

    let [mem, steps] = [0n, 0n];
    if (tx.witnessSet.redeemers) {
      const costs = this.simulate(tx);
      for (const [i, r] of tx.witnessSet.redeemers.toArray().entries()) {
        const { exUnits } = r;
        if (exUnits.mem < costs[i]!.mem || exUnits.steps < costs[i]!.steps) {
          throw new Error(`redeemer ${r.tag} ${r.index} has a budget of ${exUnits.mem}/${exUnits.steps}, and needs ${costs[i]!.mem}/${costs[i]!.steps}`);
        }
        mem += exUnits.mem;
        steps += exUnits.steps;
      }
    }
    if (mem > PROTOCOL_PARAMETERS.maxTxExMem || steps > PROTOCOL_PARAMETERS.maxTxExSteps) {
      throw new Error(`scripts cost too much: ${mem} mem, ${steps} steps`);
    }

    const hash = TransactionBody.toHash(body);
    for (const r of spent) this.utxos.delete(r);
    for (const [i, o] of outputs.entries()) {
      const u = new UTxO.UTxO({
        transactionId: hash,
        index: BigInt(i),
        address: o.address,
        assets: o.assets,
        datumOption: o.datumOption,
        scriptRef: o.scriptRef && Script.fromCBOR(o.scriptRef.bytes),
      });
      this.utxos.set(refOf(u), u);
    }
    this.lastSize = size;
    return hash;
  }
}
