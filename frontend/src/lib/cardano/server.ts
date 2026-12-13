import "server-only";

import { inspect } from "node:util";

import {
  Address,
  AddressEras,
  Assets,
  CBOR,
  Client,
  KeyHash,
  NativeScripts,
  Schema,
  Script,
  ScriptHash,
  Transaction,
  TransactionHash,
  TransactionInput,
  TransactionOutput,
  UTxO,
} from "@evolution-sdk/evolution";

import { findVault, VAULTS, type Vault } from "../vaults";
import { CHAIN, NETWORK } from "./network";
import type { BuildRequest, BuildResponse, SummaryResponse } from "./types";

/** Error whose message is safe and useful to show the user. */
export class UserError extends Error {}

/** Smallest output we allow to stay behind in the cellar (min-UTxO is ~1 ADA). */
const MIN_CELLAR_REMAINDER = 1_500_000n;
/** Smallest payment we allow, to stay clear of the min-UTxO rule. */
const MIN_PAYMENT = 1_000_000n;

const KOIOS_URL: Record<typeof NETWORK, string> = {
  mainnet: "https://api.koios.rest/api/v1",
  preprod: "https://preprod.koios.rest/api/v1",
  preview: "https://preview.koios.rest/api/v1",
};

/**
 * Provider-backed Evolution client. Keys stay on the server: Blockfrost when
 * BLOCKFROST_PROJECT_ID is set, otherwise the public Koios endpoint.
 */
function makeProvider(): { client: Client.ReadClient; name: string } {
  const projectId = process.env.BLOCKFROST_PROJECT_ID;
  if (projectId) {
    return {
      name: "Blockfrost",
      client: Client.make(CHAIN).withBlockfrost({
        baseUrl: `https://cardano-${NETWORK}.blockfrost.io/api/v0`,
        projectId,
      }),
    };
  }
  return {
    name: "Koios",
    client: Client.make(CHAIN).withKoios({
      baseUrl: process.env.KOIOS_URL ?? KOIOS_URL[NETWORK],
      token: process.env.KOIOS_TOKEN || undefined,
    }),
  };
}

const provider = makeProvider();

// ── Wallet context ───────────────────────────────────────────────────────────

/** Convert a CIP-30 UTxO (CBOR of a [transaction_input, transaction_output] pair) into a core UTxO. */
export function parseCip30Utxo(hex: string): UTxO.UTxO {
  const decoded = CBOR.fromCBORHex(hex);
  if (!Array.isArray(decoded) || decoded.length !== 2) {
    throw new UserError("The wallet returned a UTxO in an unexpected format.");
  }
  const input = TransactionInput.fromCBORBytes(CBOR.toCBORBytes(decoded[0]));
  const output = TransactionOutput.fromCBORBytes(CBOR.toCBORBytes(decoded[1]));
  const address = Schema.decodeSync(Address.FromBytes)(
    Schema.encodeSync(AddressEras.FromBytes)(output.address),
  );
  const amount = output.amount;
  const assets =
    amount._tag === "WithAssets"
      ? Assets.withMultiAsset(amount.coin, amount.assets)
      : Assets.fromLovelace(amount.coin);
  const isBabbage = output._tag === "BabbageTransactionOutput";
  return new UTxO.UTxO({
    transactionId: input.transactionId,
    index: input.index,
    address,
    assets,
    datumOption: isBabbage ? output.datumOption : output.datumHash,
    scriptRef: isBabbage && output.scriptRef ? Script.fromCBOR(output.scriptRef.bytes) : undefined,
  });
}

function parseAddress(bech32: string, what: string): Address.Address {
  let address: Address.Address;
  try {
    address = Address.fromBech32(bech32.trim());
  } catch {
    throw new UserError(`That ${what} doesn't look like a valid Cardano address.`);
  }
  if (address.networkId !== CHAIN.id) {
    throw new UserError(`That ${what} belongs to a different network than ${NETWORK}.`);
  }
  return address;
}

interface WalletContext {
  bech32: string;
  address: Address.Address;
  utxos: UTxO.UTxO[];
}

/** Most wallet addresses we'll cross-check against the chain per request. */
const MAX_CHECKED_ADDRESSES = 20;

async function walletContext(
  bech32: string,
  utxoHexes: string[] | undefined,
  spent: string[] | undefined,
): Promise<WalletContext> {
  const address = parseAddress(bech32, "wallet address");
  let utxos: UTxO.UTxO[];
  try {
    utxos = (utxoHexes ?? []).map(parseCip30Utxo);
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError("Couldn't read the UTxOs your wallet returned.");
  }

  // Drop inputs this browser just spent: the wallet extension can keep listing
  // them until it syncs, and spending one again gets the tx rejected (BadInputsUTxO).
  const recentlySpent = new Set(spent ?? []);
  utxos = utxos.filter((u) => !recentlySpent.has(UTxO.toOutRefString(u)));

  // Wallets spread funds over many addresses, so the CIP-30 list says which
  // addresses to look at; the chain says which of those UTxOs still exist.
  utxos = await keepLiveUtxos(utxos);

  // Fall back to the provider only if the wallet gave us nothing usable.
  if (utxos.length === 0) {
    utxos = (await getUtxosSafe(address)).filter((u) => !recentlySpent.has(UTxO.toOutRefString(u)));
  }
  return { bech32, address, utxos };
}

/**
 * Keep only the wallet UTxOs the provider still sees as unspent. If the check
 * itself fails, trust the wallet's list rather than block the user.
 */
async function keepLiveUtxos(utxos: UTxO.UTxO[]): Promise<UTxO.UTxO[]> {
  if (utxos.length === 0) return utxos;
  const addresses = [...new Map(utxos.map((u) => [Address.toBech32(u.address), u.address])).values()];
  if (addresses.length > MAX_CHECKED_ADDRESSES) return utxos;
  try {
    const onChain = await Promise.all(addresses.map(getUtxosSafe));
    const live = new Set(onChain.flat().map(UTxO.toOutRefString));
    return utxos.filter((u) => live.has(UTxO.toOutRefString(u)));
  } catch (e) {
    console.warn("[chanterelle] couldn't verify wallet UTxOs against the chain", e);
    return utxos;
  }
}

async function getUtxosSafe(address: Address.Address): Promise<UTxO.UTxO[]> {
  try {
    return await provider.client.getUtxos(address);
  } catch (e) {
    // An address that has never been used is "not found" on some providers.
    if (/404|not.?found/i.test(errorMessage(e))) return [];
    throw e;
  }
}

// ── Vaults: per-user native-script addresses ─────────────────────────────────

function vaultById(id: unknown): Vault {
  const vault = typeof id === "string" ? findVault(id) : undefined;
  if (!vault) throw new UserError("Unknown vault.");
  return vault;
}

/**
 * A vault is a native script that requires the owner's payment-key signature.
 * Salt 0 is the bare signature check; each further salt wraps it in one more
 * `ScriptAll`, which changes the script hash (so each vault gets its own
 * address) without changing who can spend. The address keeps the owner's
 * stake credential, so ADA stored there stays delegated. No Plutus, no collateral.
 */
export function deriveVault(owner: Address.Address, vault: Vault) {
  const credential = owner.paymentCredential;
  if (credential._tag !== "KeyHash") {
    throw new UserError("Vaults need a wallet with a key-based payment address.");
  }
  let script = NativeScripts.makeScriptPubKey(credential.hash);
  for (let i = 0; i < vault.salt; i++) script = NativeScripts.makeScriptAll([script.script]);
  const address = new Address.Address({
    networkId: owner.networkId,
    paymentCredential: ScriptHash.fromScript(script),
    stakingCredential: owner.stakingCredential,
  });
  return { script, address, ownerKeyHash: credential as KeyHash.KeyHash };
}

// ── Queries ──────────────────────────────────────────────────────────────────

function countTokens(assets: Assets.Assets): number {
  return Assets.getUnits(assets).filter((u) => u !== "lovelace").length;
}

export async function getSummary(bech32: string, utxoHexes: string[], spent: string[]): Promise<SummaryResponse> {
  const ctx = await walletContext(bech32, utxoHexes, spent);
  const walletAssets = UTxO.totalAssets(ctx.utxos);
  const vaults = await Promise.all(
    VAULTS.map(async (vault) => {
      const { address } = deriveVault(ctx.address, vault);
      const utxos = await getUtxosSafe(address);
      const assets = UTxO.totalAssets(utxos);
      return {
        id: vault.id,
        address: Address.toBech32(address),
        lovelace: Assets.lovelaceOf(assets).toString(),
        tokenCount: countTokens(assets),
        utxoCount: utxos.length,
      };
    }),
  );
  return {
    provider: provider.name,
    wallet: {
      lovelace: Assets.lovelaceOf(walletAssets).toString(),
      tokenCount: countTokens(walletAssets),
      utxoCount: ctx.utxos.length,
    },
    vaults,
  };
}

// ── Transaction building (unsigned; the browser wallet signs) ────────────────

function parseLovelace(value: string, label = "Amount"): bigint {
  if (!/^\d+$/.test(value)) throw new UserError(`${label} must be a whole number of lovelace.`);
  return BigInt(value);
}

export async function buildTx(req: BuildRequest): Promise<BuildResponse> {
  const ctx = await walletContext(req.address, req.utxos, stringList(req.spent));
  // Read-only client: provider + the user's address. It can build but never sign.
  const client = provider.client.withAddress(ctx.bech32);
  let builder = client.newTx();

  switch (req.action) {
    case "send": {
      const lovelace = parseLovelace(req.lovelace);
      if (lovelace < MIN_PAYMENT) throw new UserError("Send at least 1 ADA.");
      builder = builder.payToAddress({
        address: parseAddress(req.recipient, "recipient address"),
        assets: Assets.fromLovelace(lovelace),
      });
      break;
    }

    case "deposit": {
      const lovelace = parseLovelace(req.lovelace);
      if (lovelace < MIN_PAYMENT) throw new UserError("Deposit at least 1 ADA.");
      builder = builder.payToAddress({
        address: deriveVault(ctx.address, vaultById(req.vaultId)).address,
        assets: Assets.fromLovelace(lovelace),
      });
      break;
    }

    case "withdraw": {
      const vault = vaultById(req.vaultId);
      const cellar = deriveVault(ctx.address, vault);
      const cellarUtxos = await getUtxosSafe(cellar.address);
      if (cellarUtxos.length === 0) throw new UserError(`You have nothing in ${vault.name} yet.`);
      const total = UTxO.totalAssets(cellarUtxos);

      // Spend every cellar UTxO with the native script, and require the owner's key.
      // attachScript must come first: collectFrom only skips the redeemer check
      // for inputs whose script is already known to be native.
      builder = builder
        .attachScript({ script: cellar.script })
        .collectFrom({ inputs: cellarUtxos })
        .addSigner({ keyHash: cellar.ownerKeyHash });

      if (req.lovelace !== "all") {
        const amount = parseLovelace(req.lovelace);
        if (amount < MIN_PAYMENT) throw new UserError("Withdraw at least 1 ADA.");
        if (amount > total.lovelace) throw new UserError(`That's more than you have in ${vault.name}.`);
        const remainder = Assets.subtractLovelace(total, amount);
        if (remainder.lovelace < MIN_CELLAR_REMAINDER) {
          throw new UserError("Leave at least 1.5 ADA in the vault, or withdraw everything.");
        }
        // What stays behind goes back to the vault; the withdrawn amount comes
        // back to the wallet as change.
        builder = builder.payToAddress({ address: cellar.address, assets: remainder });
      }
      break;
    }

    default:
      throw new UserError("Unknown action.");
  }

  const result = await builder.build({
    availableUtxos: ctx.utxos,
    changeAddress: ctx.address,
  });
  const tx = await result.toTransaction();
  return { txCbor: Transaction.toCBORHex(tx), fee: tx.body.fee.toString() };
}

export async function submitTx(signedTxCbor: string): Promise<string> {
  let tx: Transaction.Transaction;
  try {
    tx = Transaction.fromCBORHex(signedTxCbor);
  } catch {
    throw new UserError("The signed transaction could not be decoded.");
  }
  const hash = await provider.client.submitTx(tx);
  return TransactionHash.toHex(hash);
}

// ── Errors ───────────────────────────────────────────────────────────────────

/** Keep only the string entries of an untrusted JSON array. */
export function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    return causeMsg && !e.message.includes(causeMsg) ? `${e.message}: ${causeMsg}` : e.message;
  }
  if (typeof e === "object" && e && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

/**
 * The error with everything it wraps. The SDK's promise API throws an Effect
 * FiberFailure that keeps the provider error, and the node's real rejection
 * ("BadInputsUTxO" etc.) under it, behind a symbol rather than on `.cause`.
 * Node's inspect() renders that whole chain.
 */
function fullErrorText(e: unknown): string {
  return inspect(e, { depth: 8, breakLength: Infinity });
}

/** Plain-English versions of the ledger and SDK failures users actually hit. */
const KNOWN_FAILURES: Array<[RegExp, string]> = [
  [
    /insufficient lovelace|coin selection failed/i,
    "Not enough ADA in your wallet to cover this amount plus the network fee.",
  ],
  [
    /BadInputsUTxO|ValueNotConservedUTxO|All inputs are spent/,
    "Your wallet hasn't caught up with your last transaction yet. Wait about 20 seconds for it to confirm, then try again. Nothing was sent.",
  ],
  [
    /MissingVKeyWitnesses|ScriptWitnessNotValidating|MissingScriptWitnesses/,
    "The transaction is missing a required signature. If you're withdrawing, make sure the connected wallet is the one that made the deposit.",
  ],
  [/OutsideValidityInterval/, "The transaction expired before it reached the chain. Please try again."],
];

/** Route-handler helper: run fn, return JSON, map failures to a 4xx/5xx with a message. */
export async function respond<T>(fn: () => Promise<T>): Promise<Response> {
  try {
    return Response.json(await fn());
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    const text = fullErrorText(e);
    console.error("[chanterelle]", text);
    const known = KNOWN_FAILURES.find(([pattern]) => pattern.test(text));
    if (known) return Response.json({ error: known[1] }, { status: 400 });
    // Unknown failure: show the node's own reason rather than just "submitTx failed".
    const ledger = text.match(/\\?"error\\?":\s*\[(.*?)\]/s)?.[1]?.replace(/\\"/g, '"');
    return Response.json(
      { error: ledger ? `The network rejected the transaction: ${ledger.slice(0, 300)}` : errorMessage(e) },
      { status: 502 },
    );
  }
}
