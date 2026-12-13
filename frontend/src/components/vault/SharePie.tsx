"use client";

import { useState } from "react";

import { formatAda } from "@/lib/cardano/format";
import type { Vault } from "@/lib/vaults";
import { formatShare, lovelaceToAda, useVaultPosition, VAULT_THEME } from "./parts";

const SIZE = 300;
const C = SIZE / 2;
/** Room around the pie for the callout label. */
const R = 112;
/** Below this many degrees the user's slice can't be seen, so a callout marks it. */
const VISIBLE_DEGREES = 3;

function point(deg: number, r: number): [number, number] {
  const rad = ((deg - 90) * Math.PI) / 180; // 0° at 12 o'clock, clockwise
  return [C + r * Math.cos(rad), C + r * Math.sin(rad)];
}

function slice(from: number, to: number): string {
  if (to - from >= 359.999) {
    return `M ${C} ${C - R} A ${R} ${R} 0 1 1 ${C - 0.01} ${C - R} Z`;
  }
  const [x1, y1] = point(from, R);
  const [x2, y2] = point(to, R);
  const large = to - from > 180 ? 1 : 0;
  return `M ${C} ${C} L ${x1} ${y1} A ${R} ${R} 0 ${large} 1 ${x2} ${y2} Z`;
}

type Part = "you" | "rest";

/**
 * Pie of the vault's shares: the user's (accent) against the rest of the
 * vault (lighter step of the same hue). Drawn at true scale; a slice too thin
 * to see gets a labelled callout instead of being enlarged.
 */
export function SharePie({ vault }: { vault: Vault }) {
  const { connected, loaded, valueL: depositedL, navL: tvlL, shares, totalShares } = useVaultPosition();
  const [hover, setHover] = useState<Part | null>(null);
  const theme = VAULT_THEME;
  const tvlAda = lovelaceToAda(tvlL);

  const youAda = lovelaceToAda(depositedL);
  const restAda = Math.max(0, tvlAda - youAda);
  // Shares are what the user owns; their value only follows from them.
  const degrees = totalShares > 0n ? Math.min(360, (Number(shares) / Number(totalShares)) * 360) : 0;
  const share = formatShare(shares, totalShares);
  const hasSlice = connected && loaded && degrees > 0;
  const tiny = hasSlice && degrees < VISIBLE_DEGREES;

  // The callout points at the middle of the user's slice (top of the pie).
  const [lx1, ly1] = point(degrees / 2, R + 4);
  const [lx2, ly2] = point(degrees / 2 + 14, R + 26);

  const tooltip: Record<Part, string> = {
    you: `Your position: ≈ ${formatAda(depositedL)} ₳ (${share})`,
    rest: `Rest of the vault: ${Math.round(restAda).toLocaleString("en-US")} ₳`,
  };

  return (
    <div className="relative flex h-full w-full items-center justify-center">
      <svg
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        className="h-full w-full"
        role="img"
        aria-label={
          hasSlice
            ? `Your share of ${vault.name}: ${share} (≈ ${formatAda(depositedL)} of ${formatAda(tvlL)} ADA)`
            : `${vault.name} value: ${formatAda(tvlL)} ADA`
        }
      >
        {/* Rest of the vault */}
        <path
          d={slice(hasSlice && !tiny ? degrees : 0, 360)}
          fill={theme.rest}
          stroke="#f9f6ff"
          strokeWidth="2"
          onMouseEnter={() => setHover("rest")}
          onMouseLeave={() => setHover(null)}
          opacity={hover === "you" ? 0.7 : 1}
        />

        {/* The user's slice (true scale) */}
        {hasSlice && (
          <path
            d={slice(0, degrees)}
            fill={theme.accent}
            stroke="#f9f6ff"
            strokeWidth={tiny ? 0 : 2}
            onMouseEnter={() => setHover("you")}
            onMouseLeave={() => setHover(null)}
          />
        )}

        {/* Callout for a slice too thin to see */}
        {tiny && (
          <g
            onMouseEnter={() => setHover("you")}
            onMouseLeave={() => setHover(null)}
            className="cursor-default"
          >
            <line x1={C} y1={C} x2={point(0, R)[0]} y2={point(0, R)[1]} stroke={theme.accent} strokeWidth="2" />
            <circle cx={lx1} cy={ly1} r="3.5" fill={theme.accent} />
            <polyline
              points={`${lx1},${ly1} ${lx2},${ly2} ${lx2 + 22},${ly2}`}
              fill="none"
              stroke="#1d1530"
              strokeWidth="1.5"
            />
            <text x={lx2 + 26} y={ly2 + 4} fontSize="13" fontWeight="700" fill="#1d1530">
              You
            </text>
            {/* Larger invisible hit target */}
            <rect x={lx1 - 8} y={ly2 - 14} width="70" height="28" fill="transparent" />
          </g>
        )}
      </svg>

      {hover && (
        <div
          role="tooltip"
          className="pointer-events-none absolute top-2 left-2 rounded-xl bg-bark px-3 py-2 text-xs font-semibold text-cream shadow-xl"
        >
          {tooltip[hover]}
        </div>
      )}
    </div>
  );
}

/** Legend rows for the pie: swatch carries identity, text stays in text colors. */
export function SharePieLegend() {
  const { connected, loaded, valueL: depositedL, navL } = useVaultPosition();
  const theme = VAULT_THEME;
  const restAda = Math.max(0, lovelaceToAda(navL) - lovelaceToAda(depositedL));
  const rows = [
    {
      color: theme.accent,
      label: "Your position",
      value: connected ? (loaded ? `≈ ${formatAda(depositedL)} ₳` : "…") : "—",
    },
    { color: theme.rest, label: "Rest of the vault", value: `${Math.round(restAda).toLocaleString("en-US")} ₳` },
  ];
  return (
    <ul className="space-y-1.5">
      {rows.map((r) => (
        <li key={r.label} className="flex items-center gap-2.5 text-sm">
          <span className="size-3 shrink-0 rounded-[4px]" style={{ background: r.color }} />
          <span className="flex-1 text-bark-light">{r.label}</span>
          <span className="font-bold text-bark">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}
