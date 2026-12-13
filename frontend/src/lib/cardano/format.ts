import { LOVELACE_PER_ADA } from "./network";

/** Parse a user-typed ADA amount ("12.5") into lovelace without float rounding. */
export function adaToLovelace(input: string): bigint | null {
  const value = input.trim();
  if (!/^\d+(\.\d{0,6})?$/.test(value)) return null;
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole) * LOVELACE_PER_ADA + BigInt(frac.padEnd(6, "0"));
}

export function formatAda(lovelace: bigint | string, maxFraction = 2): string {
  const l = typeof lovelace === "string" ? BigInt(lovelace) : lovelace;
  const whole = l / LOVELACE_PER_ADA;
  const frac = (l % LOVELACE_PER_ADA).toString().padStart(6, "0").slice(0, maxFraction);
  const wholeStr = whole.toLocaleString("en-US");
  const trimmed = frac.replace(/0+$/, "");
  return trimmed ? `${wholeStr}.${trimmed}` : wholeStr;
}

export function shorten(text: string, head = 10, tail = 6): string {
  return text.length <= head + tail + 1 ? text : `${text.slice(0, head)}…${text.slice(-tail)}`;
}
