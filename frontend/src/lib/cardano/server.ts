import "server-only";

import { inspect } from "node:util";

import {
  Address,
  AddressEras,
  Assets,
  CBOR,
  KeyHash,
  Schema,
  Script,
  ScriptHash,
  Transaction,
  TransactionHash,
  TransactionInput,
  TransactionOutput,
  UTxO,
} from "@evolution-sdk/evolution";

import {
  CANCEL_REDEEMER,
  decodeParamsPaused,
  decodeUserOrder,
  decodeVaultDatum,
  fetchPorciniVault,
  inline,
  inlineData,
  loadVaultRecord,
  notOnChain,
  NoVault,
  ORDER_ADA,
  ORDER_FEE,
  userOrderDatum,
  type UserOrder,
  type VaultRecord,
} from "../fungi/vault";
import { isVaultId, VAULT_IDS, type VaultId } from "../vaults";
import { getProvider, type Provider } from "./provider";
import type { BuildRequest, BuildResponse, SummaryResponse, UserOrderView, VaultInfo, VaultView } from "./types";

/** Error whose message is safe and useful to show the user. */
export class UserError extends Error {}

/** Smallest deposit we allow. The vault itself has no minimum; this keeps orders worth their fee. */
const MIN_DEPOSIT = 1_000_000n;

// ── Wallet context ───────────────────────────────────────────────────────────

/** Convert a CIP-30 UTxO (CBOR of a [transaction_input, transaction_output] pair) into a core UTxO. */
export function parseCip30Utxo(hex: string): UTxO.UTxO {
  const decoded = CBOR.fromCBORHex(hex);
  if (!Array.isArray(decoded) || decoded.length !== 2) {
    throw new UserError("The wallet returned a UTxO in an unexpected format.");
  }
  const input = TransactionInput.fromCBORBytes(CBOR.toCBORBytes(decoded[0]));
  const output = TransactionOutput.fromCBORBytes(CBOR.toCBORBytes(decoded[1]));
  const address = Schema.decodeSync(Address.FromBytes)(Schema.encodeSync(AddressEras.FromBytes)(output.address));
  const amount = output.amount;
  const assets =
    amount._tag === "WithAssets" ? Assets.withMultiAsset(amount.coin, amount.assets) : Assets.fromLovelace(amount.coin);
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

function parseAddress(p: Provider, bech32: string, what: string): Address.Address {
  let address: Address.Address;
  try {
    address = Address.fromBech32(bech32.trim());
  } catch {
    throw new UserError(`That ${what} doesn't look like a valid Cardano address.`);
  }
  if (address.networkId !== p.client.chain.id) {
    throw new UserError(`That ${what} belongs to a different network than ${p.conn.network}.`);
  }
  return address;
}

interface WalletContext {
  bech32: string;
  address: Address.Address;
  /** The payment key hash: who signs, and who may cancel the wallet's orders. */
  keyHash: KeyHash.KeyHash;
  utxos: UTxO.UTxO[];
}

/** Most wallet addresses we'll cross-check against the chain per request. */
const MAX_CHECKED_ADDRESSES = 20;

async function walletContext(
  p: Provider,
  bech32: string,
  utxoHexes: string[] | undefined,
  spent: string[] | undefined,
): Promise<WalletContext> {
  const address = parseAddress(p, bech32, "wallet address");
  const credential = address.paymentCredential;
  if (credential._tag !== "KeyHash") throw new UserError("The vault needs a wallet with a key-based payment address.");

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
  // addresses to look at; the chain says which of those UTxOs still exist, and
  // which of the vaults' shares the wallet hasn't noticed yet.
  utxos = (await syncWithChain(p, address, utxos)).filter((u) => !recentlySpent.has(UTxO.toOutRefString(u)));

  // The dev wallet sends none, and a CIP-30 wallet may give nothing usable: ask the chain.
  if (utxos.length === 0) {
    utxos = (await getUtxosSafe(p, address)).filter((u) => !recentlySpent.has(UTxO.toOutRefString(u)));
  }
  return { bech32, address, keyHash: credential, utxos };
}

/**
 * Keep only the wallet UTxOs the provider still sees as unspent, and add those with
 * shares of a vault that the wallet doesn't list. `settle` pays shares out in a
 * transaction that the wallet didn't make, so an extension may miss them until it syncs.
 * Only shares are added: a wallet can leave out others on purpose, such as its collateral.
 * If the check itself fails, trust the wallet's list rather than block the user.
 */
async function syncWithChain(p: Provider, own: Address.Address, utxos: UTxO.UTxO[]): Promise<UTxO.UTxO[]> {
  if (utxos.length === 0) return utxos;
  const listed = new Map(utxos.map((u) => [Address.toBech32(u.address), u.address]));
  const checkAll = listed.size <= MAX_CHECKED_ADDRESSES;
  // Orders are paid out to the connected address, so it's always looked at.
  const addresses = new Map([...(checkAll ? listed : []), [Address.toBech32(own), own]]);
  try {
    const onChain = (await Promise.all([...addresses.values()].map((a) => getUtxosSafe(p, a)))).flat();
    const live = new Set(onChain.map(UTxO.toOutRefString));
    const known = new Set(utxos.map(UTxO.toOutRefString));
    const shares = shareUnits(p);
    const missed = onChain.filter((u) => shares.some((s) => holds(u, s)) && !known.has(UTxO.toOutRefString(u)));
    return [...(checkAll ? utxos.filter((u) => live.has(UTxO.toOutRefString(u))) : utxos), ...missed];
  } catch (e) {
    console.warn("[fungi-fi] couldn't verify wallet UTxOs against the chain", e);
    return utxos;
  }
}

/** The share token of each vault that there is on this network. */
function shareUnits(p: Provider): string[] {
  return VAULT_IDS.flatMap((id) => {
    try {
      return [loadVaultRecord(p.conn, id).shareToken];
    } catch (e) {
      if (e instanceof NoVault) return [];
      throw e;
    }
  });
}

async function getUtxosSafe(p: Provider, address: Address.Address | string): Promise<UTxO.UTxO[]> {
  try {
    return [...(await p.client.getUtxos(typeof address === "string" ? Address.fromBech32(address) : address))];
  } catch (e) {
    // An address that has never been used is "not found" on some providers.
    if (/404|not.?found/i.test(errorMessage(e))) return [];
    throw e;
  }
}

// ── A vault on chain ─────────────────────────────────────────────────────────

interface OrderUtxo {
  utxo: UTxO.UTxO;
  order: UserOrder;
}

interface VaultOnChain {
  record: VaultRecord;
  datum: ReturnType<typeof decodeVaultDatum>;
  cash: bigint;
  paused: boolean;
  /** Every user's orders waiting at the order address. */
  orders: OrderUtxo[];
}

const holds = (u: UTxO.UTxO, unit: string) => Assets.getByUnit(u.assets, unit) > 0n;

async function readVault(p: Provider, id: VaultId): Promise<VaultOnChain> {
  const record = loadVaultRecord(p.conn, id);
  const [atVault, atParams, atOrders] = await Promise.all([
    getUtxosSafe(p, record.vaultAddress),
    getUtxosSafe(p, record.paramsAddress),
    getUtxosSafe(p, record.orderAddress),
  ]);
  const vault = atVault.find((u) => holds(u, record.vaultToken));
  const params = atParams.find((u) => holds(u, record.paramsToken));
  const vaultData = vault && inlineData(vault);
  const paramsData = params && inlineData(params);
  if (!vaultData || !paramsData) {
    throw notOnChain(id);
  }
  const orders: OrderUtxo[] = [];
  for (const utxo of atOrders) {
    const data = inlineData(utxo);
    if (!data) continue;
    try {
      orders.push({ utxo, order: decodeUserOrder(data) });
    } catch {
      // Anyone can pay to the order address: skip what isn't an order.
    }
  }
  return {
    record,
    datum: decodeVaultDatum(vaultData),
    cash: Assets.lovelaceOf(vault.assets),
    paused: decodeParamsPaused(paramsData),
    orders,
  };
}

async function vaultInfo(p: Provider, id: VaultId): Promise<{ info: VaultInfo; vault?: VaultOnChain }> {
  let vault: VaultOnChain;
  try {
    vault = await readVault(p, id);
  } catch (e) {
    if (e instanceof NoVault) return { info: { status: "missing", message: e.message } };
    throw e;
  }
  const live = await fetchPorciniVault(process.env.PORCINI_URL || "http://127.0.0.1:3000", id, p.conn.network);
  const info: VaultInfo = {
    status: "ok",
    nav: ("nav" in live ? live.nav : vault.datum.nav).toString(),
    navSource: "nav" in live ? "porcini" : "last-settle",
    navNote: "note" in live ? live.note : null,
    totalShares: vault.datum.totalShares.toString(),
    cash: vault.cash.toString(),
    paused: vault.paused,
    waitingOrders: vault.orders.length,
    orderAddress: vault.record.orderAddress,
  };
  return { info, vault };
}

// ── Queries ──────────────────────────────────────────────────────────────────

function countTokens(assets: Assets.Assets): number {
  return Assets.getUnits(assets).filter((u) => u !== "lovelace").length;
}

const mine = (vault: VaultOnChain, ctx: WalletContext) =>
  vault.orders.filter((o) => o.order.owner === KeyHash.toHex(ctx.keyHash));

export async function getSummary(bech32: string, utxoHexes: string[], spent: string[]): Promise<SummaryResponse> {
  const p = await getProvider();
  const ctx = await walletContext(p, bech32, utxoHexes, spent);
  const walletAssets = UTxO.totalAssets(ctx.utxos);
  const views = await Promise.all(VAULT_IDS.map(async (id) => [id, await vaultView(p, ctx, walletAssets, id)] as const));
  return {
    provider: p.name,
    wallet: {
      lovelace: Assets.lovelaceOf(walletAssets).toString(),
      tokenCount: countTokens(walletAssets),
      utxoCount: ctx.utxos.length,
    },
    vaults: Object.fromEntries(views) as SummaryResponse["vaults"],
  };
}

/** One that isn't set up says so, and doesn't keep the others from showing. */
async function vaultView(p: Provider, ctx: WalletContext, walletAssets: Assets.Assets, id: VaultId): Promise<VaultView> {
  const { info, vault } = await vaultInfo(p, id);
  const orders: UserOrderView[] = vault
    ? mine(vault, ctx).map(({ utxo, order }) => ({
        ref: UTxO.toOutRefString(utxo),
        action: order.action.type === "Deposit" ? "deposit" : "withdraw",
        amount: (order.action.type === "Deposit" ? order.action.lovelace : order.action.shares).toString(),
        fee: order.fee.toString(),
        lovelace: Assets.lovelaceOf(utxo.assets).toString(),
      }))
    : [];
  return {
    info,
    shares: (vault ? Assets.getByUnit(walletAssets, vault.record.shareToken) : 0n).toString(),
    orders,
  };
}

// ── Transaction building (unsigned; the wallet signs) ────────────────────────
// The user's side of spec/vault.md: place an order, or cancel it. The manager's
// `settle` fills orders later (Porcini decides, `just vault keeper` submits).

function parseAmount(value: unknown, label: string): bigint {
  if (typeof value !== "string" || !/^\d+$/.test(value)) throw new UserError(`${label} must be a whole number.`);
  return BigInt(value);
}

/** The order script, from its reference script at the protocol's desk (published at setup). */
async function orderScriptRef(p: Provider, record: VaultRecord): Promise<UTxO.UTxO> {
  const order = Address.fromBech32(record.orderAddress).paymentCredential;
  const hash = order._tag === "ScriptHash" ? ScriptHash.toHex(order) : "";
  const ref = (await getUtxosSafe(p, record.feedsAddress)).find(
    (u) => u.scriptRef !== undefined && ScriptHash.toHex(ScriptHash.fromScript(u.scriptRef)) === hash,
  );
  if (!ref) throw new UserError("The order script's reference UTxO isn't on chain. Run `just vault setup` again.");
  return ref;
}

export async function buildTx(req: BuildRequest): Promise<BuildResponse> {
  // Never guess where somebody's Ada goes: a page from before there were several vaults says nothing
  if (!isVaultId(req.vault)) throw new UserError("Which vault is this for? Reload the page and try again.");
  const p = await getProvider();
  const ctx = await walletContext(p, req.address, req.utxos, stringList(req.spent));
  const vault = await readVault(p, req.vault).catch((e) => {
    throw e instanceof NoVault ? new UserError(e.message) : e;
  });
  // Read-only client: provider + the user's address. It can build but never sign.
  let builder = p.client.withAddress(ctx.bech32).newTx();
  const owner = KeyHash.toHex(ctx.keyHash);
  const orderAt = Address.fromBech32(vault.record.orderAddress);

  switch (req.action) {
    case "deposit": {
      if (vault.paused) throw new UserError("The vault is paused: it takes no deposits for now.");
      const lovelace = parseAmount(req.lovelace, "The amount");
      if (lovelace < MIN_DEPOSIT) throw new UserError("Deposit at least 1 ADA.");
      const order: UserOrder = { owner, action: { type: "Deposit", lovelace }, fee: ORDER_FEE, minOut: 1n };
      builder = builder.payToAddress({
        address: orderAt,
        assets: Assets.fromLovelace(lovelace + ORDER_FEE + ORDER_ADA),
        datum: inline(userOrderDatum({ ...order, payout: ctx.address })),
        autoMinUtxo: true,
      });
      break;
    }

    case "withdraw": {
      const held = Assets.getByUnit(UTxO.totalAssets(ctx.utxos), vault.record.shareToken);
      const shares = req.shares === "all" ? held : parseAmount(req.shares, "The number of shares");
      if (held === 0n) throw new UserError("This wallet holds no shares of the vault.");
      if (shares <= 0n) throw new UserError("Withdraw at least one share.");
      if (shares > held) throw new UserError(`This wallet holds ${held} shares.`);
      const order: UserOrder = { owner, action: { type: "Withdraw", shares }, fee: ORDER_FEE, minOut: 1n };
      builder = builder.payToAddress({
        address: orderAt,
        assets: Assets.fromRecord({ lovelace: ORDER_FEE + ORDER_ADA, [vault.record.shareToken]: shares }),
        datum: inline(userOrderDatum({ ...order, payout: ctx.address })),
        autoMinUtxo: true,
      });
      break;
    }

    case "cancel": {
      const wanted = new Set(stringList(req.refs));
      const orders = mine(vault, ctx).filter((o) => wanted.size === 0 || wanted.has(UTxO.toOutRefString(o.utxo)));
      if (orders.length === 0) throw new UserError("That order is no longer waiting: it may have been filled already.");
      builder = builder
        .readFrom({ referenceInputs: [await orderScriptRef(p, vault.record)] })
        .collectFrom({ inputs: orders.map((o) => o.utxo), redeemer: CANCEL_REDEEMER, label: "order: Cancel" })
        .addSigner({ keyHash: ctx.keyHash });
      break;
    }

    default:
      throw new UserError("Unknown action.");
  }

  const result = await builder.build({ availableUtxos: ctx.utxos, changeAddress: ctx.address });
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
  const p = await getProvider();
  const hash = await p.client.submitTx(tx);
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
    "Not enough ADA in your wallet to cover this amount, the order's 3 ADA and the network fee.",
  ],
  [
    /BadInputsUTxO|ValueNotConservedUTxO|All inputs are spent/,
    "Your wallet hasn't caught up with your last transaction yet. Wait about 20 seconds for it to confirm, then try again. Nothing was sent.",
  ],
  [
    /MissingVKeyWitnesses|ScriptWitnessNotValidating|MissingScriptWitnesses/,
    "The transaction is missing a required signature. To cancel an order, connect the wallet that placed it.",
  ],
  [/OutsideValidityInterval/, "The transaction expired before it reached the chain. Please try again."],
  [/ECONNREFUSED|fetch failed/i, "The server can't reach the chain. Try again in a moment. On the devnet, check that it's running (`just -f devnet/Justfile dev`)."],
];

/** Route-handler helper: run fn, return JSON, map failures to a 4xx/5xx with a message. */
export async function respond<T>(fn: () => Promise<T>): Promise<Response> {
  try {
    return Response.json(await fn());
  } catch (e) {
    if (e instanceof UserError) return Response.json({ error: e.message }, { status: 400 });
    const text = fullErrorText(e);
    console.error("[fungi-fi]", text);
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
