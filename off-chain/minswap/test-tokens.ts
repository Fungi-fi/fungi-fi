// The devnet's test tokens (spec/devnet-tokens.md): ten fungible tokens to
// pair in Minswap pools, minted under the project's own `tokens` validator
// (on-chain/validators/tokens.ak), read from the project blueprint
// (blueprint/plutus.json) like every other consumer of on-chain code.
//
// `tokens(int)` is an always-true minting policy parameterised by an integer:
// applying index n gives token n its own policy id. The policy id depends only
// on the compiled validator and the index, so token n keeps the same policy id
// across devnet wipes for as long as tokens.ak is unchanged. Every token has
// the empty token name, so its asset unit is its policy id.
//
// Two files:
//   devnet-tokens.json             committed: which wallet holds the tokens, and
//                                  each index's label, decimals and initial supply
//   deployed/devnet/tokens.json    this chain's record: policy ids and every mint
//                                  and burn; deleted with the rest of deployed/devnet/
//                                  when the chain is wiped
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Assets, Bytes, CBOR, Client, Data, PlutusV3, ScriptHash, UPLC } from "@evolution-sdk/evolution";

/** The project's CIP-57 blueprint, written by the on-chain build. */
export const PROJECT_BLUEPRINT = fileURLToPath(new URL("../../blueprint/plutus.json", import.meta.url));
/** The committed token list. */
export const TOKEN_CONFIG = fileURLToPath(new URL("./devnet-tokens.json", import.meta.url));
/** This chain's mint and burn record. */
export const TOKEN_LEDGER = fileURLToPath(new URL("./deployed/devnet/tokens.json", import.meta.url));

type Blueprint = { validators: { title: string; compiledCode: string }[] };

export type TokenSpec = { index: number; label: string; decimals: number; initialSupply: bigint };
export type TokenConfig = { holderAccount: number; validator: string; tokens: TokenSpec[] };
export type DevnetToken = TokenSpec & { policyId: string; unit: string; script: PlutusV3.PlutusV3 };

export type LedgerEntry = { quantity: string; txHash: string; at: string };
export type TokenLedger = {
  holder: { account: number; address: string };
  tokens: Record<string, { label: string; policyId: string; minted: string; history: LedgerEntry[] }>;
};

const INT64_MAX = 2n ** 63n - 1n;

/** Read and check the committed token list. */
export function parseTokenConfig(raw: unknown): TokenConfig {
  const c = raw as { holderAccount?: unknown; validator?: unknown; tokens?: unknown };
  if (!Number.isInteger(c.holderAccount) || (c.holderAccount as number) < 0) {
    throw new Error("devnet-tokens.json: holderAccount must be a non-negative integer");
  }
  if (typeof c.validator !== "string") throw new Error("devnet-tokens.json: validator must be a string");
  if (!Array.isArray(c.tokens) || c.tokens.length === 0) throw new Error("devnet-tokens.json: tokens is empty");
  const seen = new Set<number>();
  const tokens = c.tokens.map((t: Record<string, unknown>) => {
    const { index, label, decimals, initialSupply } = t;
    if (!Number.isInteger(index) || (index as number) < 0) throw new Error(`token ${String(label)}: bad index`);
    if (seen.has(index as number)) throw new Error(`token index ${index} is listed twice`);
    seen.add(index as number);
    if (typeof label !== "string" || !label) throw new Error(`token ${index}: label must be a non-empty string`);
    if (!Number.isInteger(decimals) || (decimals as number) < 0) throw new Error(`token ${index}: bad decimals`);
    if (typeof initialSupply !== "string" || !/^\d+$/.test(initialSupply)) {
      throw new Error(`token ${index}: initialSupply must be a whole number written as a string`);
    }
    const supply = BigInt(initialSupply);
    if (supply <= 0n || supply > INT64_MAX) throw new Error(`token ${index}: initialSupply must be in 1..2^63-1`);
    return { index: index as number, label, decimals: decimals as number, initialSupply: supply };
  });
  return { holderAccount: c.holderAccount as number, validator: c.validator, tokens };
}

export const loadTokenConfig = (path = TOKEN_CONFIG) => parseTokenConfig(JSON.parse(readFileSync(path, "utf-8")));

/** The project blueprint, or undefined before the on-chain build has run. */
export function loadProjectBlueprint(path = PROJECT_BLUEPRINT): Blueprint | undefined {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as Blueprint) : undefined;
}

/** The `tokens` validator's compiled code (validator title suffix, e.g. "tokens.mint"). */
export function tokensValidator(bp: Blueprint, suffix: string): string {
  const v = bp.validators.find((x) => x.title === suffix || x.title.endsWith(`.${suffix}`));
  if (!v) {
    throw new Error(
      `validator ${suffix} not in blueprint/plutus.json (has: ${bp.validators.map((x) => x.title).join(", ")}): ` +
        "rebuild it with `just -f on-chain/Justfile build`",
    );
  }
  return v.compiledCode;
}

/** Apply the index to `tokens(int)`; the ledger script is the inner CBOR bytes. */
export function tokenScript(compiledCode: string, index: number): PlutusV3.PlutusV3 {
  const applied = UPLC.applyParamsToScript(compiledCode, [Data.int(BigInt(index))]);
  const inner = CBOR.decodeItemWithOffset(Bytes.fromHex(applied), 0).item as Uint8Array;
  return new PlutusV3.PlutusV3({ bytes: inner });
}

/** Every configured token with its script and policy id. Pure. */
export function deriveTokens(bp: Blueprint, config: TokenConfig): DevnetToken[] {
  const code = tokensValidator(bp, config.validator);
  return config.tokens.map((t) => {
    const script = tokenScript(code, t.index);
    const policyId = ScriptHash.toHex(ScriptHash.fromScript(script));
    return { ...t, script, policyId, unit: policyId };
  });
}

/** The redeemer the always-true policy is given: unit (Constr 0 []). */
export const TOKEN_REDEEMER = () => Data.constr(0n, []);

/**
 * One transaction that mints (positive quantity) or burns (negative) any of
 * the tokens. Minted tokens go to the signing wallet as change; burned tokens
 * must be in it.
 */
export async function buildTokenMintTx(
  client: Client.SigningClient,
  changes: { token: DevnetToken; quantity: bigint }[],
) {
  const active = changes.filter((c) => c.quantity !== 0n);
  if (active.length === 0) throw new Error("nothing to mint or burn");
  let assets = Assets.fromLovelace(0n);
  for (const { token, quantity } of active) {
    if (quantity > INT64_MAX || quantity < -INT64_MAX) throw new Error(`token ${token.index}: quantity out of range`);
    assets = Assets.addByHex(assets, token.policyId, "", quantity);
  }
  let builder = client.newTx();
  for (const { token } of active) builder = builder.attachScript({ script: token.script });
  return builder.mintAssets({ assets, redeemer: TOKEN_REDEEMER() }).build();
}

// ---------- the chain's record ----------

export const loadLedger = (path = TOKEN_LEDGER): TokenLedger | undefined =>
  existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as TokenLedger) : undefined;

export function saveLedger(ledger: TokenLedger, path = TOKEN_LEDGER) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(ledger, null, 2) + "\n");
}

/** Net minted so far on this chain, by index (0 if never minted). */
export const mintedOf = (ledger: TokenLedger | undefined, index: number) =>
  BigInt(ledger?.tokens[String(index)]?.minted ?? "0");

/**
 * Record a confirmed mint/burn transaction. Refuses when a recorded policy id
 * differs from the derived one: tokens.ak changed, and the new policy would be
 * a different token from the one already on chain.
 */
export function recordMint(
  ledger: TokenLedger,
  changes: { token: DevnetToken; quantity: bigint }[],
  txHash: string,
  at = new Date().toISOString(),
): TokenLedger {
  for (const { token, quantity } of changes) {
    if (quantity === 0n) continue;
    const key = String(token.index);
    const entry = (ledger.tokens[key] ??= { label: token.label, policyId: token.policyId, minted: "0", history: [] });
    if (entry.policyId !== token.policyId) throw policyMismatch(token, entry.policyId);
    entry.label = token.label;
    entry.minted = (BigInt(entry.minted) + quantity).toString();
    entry.history.push({ quantity: quantity.toString(), txHash, at });
  }
  return ledger;
}

/** The initial-supply mint of every token this chain has never minted. Pure. */
export const initialMints = (tokens: DevnetToken[], ledger: TokenLedger | undefined) =>
  tokens.filter((t) => !ledger?.tokens[String(t.index)]).map((token) => ({ token, quantity: token.initialSupply }));

/** Throw if the record names a different policy for any token than the blueprint gives. */
export function checkLedgerPolicies(ledger: TokenLedger | undefined, tokens: DevnetToken[]) {
  for (const t of tokens) {
    const recorded = ledger?.tokens[String(t.index)]?.policyId;
    if (recorded && recorded !== t.policyId) throw policyMismatch(t, recorded);
  }
}

const policyMismatch = (t: DevnetToken, recorded: string) =>
  new Error(
    `token ${t.index} (${t.label}): the blueprint gives policy ${t.policyId} but ${TOKEN_LEDGER} records ${recorded}. ` +
      "tokens.ak has changed since these tokens were minted; restore it, or wipe the devnet and delete deployed/devnet/.",
  );

/** Whole-token display of a quantity in the smallest unit. */
export function formatQuantity(q: bigint, decimals: number): string {
  if (decimals === 0) return q.toString();
  const neg = q < 0n;
  const abs = neg ? -q : q;
  const base = 10n ** BigInt(decimals);
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${(abs / base).toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}
