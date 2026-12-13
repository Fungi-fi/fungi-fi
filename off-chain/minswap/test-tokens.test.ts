// Offline checks for the devnet test tokens (spec/devnet-tokens.md): no wallet,
// no devnet. The policy-id checks need blueprint/plutus.json (skipped without it).
import { Data } from "@evolution-sdk/evolution";
import { describe, expect, it } from "vitest";

import {
  TOKEN_REDEEMER,
  checkLedgerPolicies,
  deriveTokens,
  formatQuantity,
  initialMints,
  loadProjectBlueprint,
  loadTokenConfig,
  mintedOf,
  parseTokenConfig,
  recordMint,
  type DevnetToken,
  type TokenLedger,
} from "./test-tokens.js";

const config = loadTokenConfig();
const bp = loadProjectBlueprint();

const fakeToken = (index: number, policyId = String(index).padStart(2, "0").repeat(28)): DevnetToken =>
  ({ index, label: `T${index}`, decimals: 6, initialSupply: 1_000n, policyId, unit: policyId }) as DevnetToken;
const emptyLedger = (): TokenLedger => ({ holder: { account: 3, address: "addr_test1..." }, tokens: {} });

describe("devnet-tokens.json", () => {
  it("lists indexes 0..10 for account 3 (TKN10 added for the pools), 6 decimals, 10^15 units each", () => {
    expect(config.holderAccount).toBe(3);
    expect(config.validator).toBe("tokens.mint");
    expect(config.tokens.map((t) => t.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for (const t of config.tokens) {
      expect(t.label).toBe(`TKN${t.index}`);
      expect(t.decimals).toBe(6);
      expect(t.initialSupply).toBe(10n ** 15n);
    }
  });

  it("rejects duplicate indexes and bad supplies", () => {
    const ok = { index: 0, label: "A", decimals: 6, initialSupply: "1" };
    const base = { holderAccount: 3, validator: "tokens.mint" };
    expect(() => parseTokenConfig({ ...base, tokens: [ok, { ...ok, label: "B" }] })).toThrow(/twice/);
    expect(() => parseTokenConfig({ ...base, tokens: [{ ...ok, initialSupply: "0" }] })).toThrow(/initialSupply/);
    expect(() => parseTokenConfig({ ...base, tokens: [{ ...ok, initialSupply: 5 }] })).toThrow(/string/);
    expect(() => parseTokenConfig({ ...base, tokens: [{ ...ok, initialSupply: (2n ** 63n).toString() }] })).toThrow(/2\^63/);
    expect(() => parseTokenConfig({ ...base, holderAccount: -1, tokens: [ok] })).toThrow(/holderAccount/);
  });
});

describe.skipIf(!bp)("policy ids from blueprint/plutus.json", () => {
  const tokens = bp ? deriveTokens(bp, config) : [];

  it("gives every index its own policy id, the asset unit of an empty-named token", () => {
    const ids = tokens.map((t) => t.policyId);
    expect(new Set(ids).size).toBe(config.tokens.length);
    for (const t of tokens) {
      expect(t.policyId).toMatch(/^[0-9a-f]{56}$/);
      expect(t.unit).toBe(t.policyId);
    }
  });

  it("is deterministic: the same index always gives the same policy id", () => {
    expect(deriveTokens(bp!, config).map((t) => t.policyId)).toEqual(tokens.map((t) => t.policyId));
  });
});

describe("the chain's record", () => {
  it("mints the initial supply of tokens never minted, and only those", () => {
    const tokens = [fakeToken(0), fakeToken(1)];
    const ledger = recordMint(emptyLedger(), [{ token: tokens[0]!, quantity: 1_000n }], "aa".repeat(32));
    expect(initialMints(tokens, undefined).map((c) => c.token.index)).toEqual([0, 1]);
    expect(initialMints(tokens, ledger).map((c) => c.token.index)).toEqual([1]);
  });

  it("adds mints and subtracts burns, keeping the history", () => {
    const t = fakeToken(2);
    const ledger = emptyLedger();
    recordMint(ledger, [{ token: t, quantity: 1_000n }], "aa".repeat(32), "t0");
    recordMint(ledger, [{ token: t, quantity: 500n }], "bb".repeat(32), "t1");
    recordMint(ledger, [{ token: t, quantity: -300n }], "cc".repeat(32), "t2");
    expect(mintedOf(ledger, 2)).toBe(1_200n);
    expect(ledger.tokens["2"]!.history.map((h) => h.quantity)).toEqual(["1000", "500", "-300"]);
    expect(mintedOf(ledger, 7)).toBe(0n);
  });

  it("refuses a token whose policy id has changed since it was minted", () => {
    const ledger = recordMint(emptyLedger(), [{ token: fakeToken(0), quantity: 1n }], "aa".repeat(32));
    const moved = fakeToken(0, "ff".repeat(28));
    expect(() => checkLedgerPolicies(ledger, [moved])).toThrow(/tokens.ak has changed/);
    expect(() => recordMint(ledger, [{ token: moved, quantity: 1n }], "bb".repeat(32))).toThrow(/tokens.ak has changed/);
    expect(() => checkLedgerPolicies(undefined, [moved])).not.toThrow();
  });
});

describe("encodings and display", () => {
  it("passes unit, Constr 0 [], as the redeemer", () => {
    expect(Data.toCBORHex(TOKEN_REDEEMER())).toBe("d87980");
  });

  it("formats whole tokens from the smallest unit", () => {
    expect(formatQuantity(10n ** 15n, 6)).toBe("1,000,000,000");
    expect(formatQuantity(1_500_000n, 6)).toBe("1.5");
    expect(formatQuantity(-2_000_001n, 6)).toBe("-2.000001");
    expect(formatQuantity(42n, 0)).toBe("42");
  });
});
