"use client";

import { ArrowDownToLine, ArrowUpFromLine, Wallet } from "lucide-react";
import { useState, type ReactNode } from "react";

import { adaToLovelace, formatAda, shorten } from "@/lib/cardano/format";
import { LOVELACE_PER_ADA } from "@/lib/cardano/network";
import type { RiskLevel, Vault } from "@/lib/vaults";
import { TxLink, STAGE_LABEL } from "@/components/cards/shared";
import { Button, CopyButton, Field, Notice, TextInput } from "@/components/ui/controls";
import { useWallet } from "@/components/wallet/WalletProvider";

export const RISK: Record<RiskLevel, { level: number; badge: string; dot: string }> = {
  Low: { level: 1, badge: "bg-aqua-500/15 text-aqua-800 border-aqua-600/30", dot: "bg-aqua-600" },
  Medium: { level: 2, badge: "bg-amber-100 text-amber-800 border-amber-400/40", dot: "bg-amber-500" },
  High: { level: 3, badge: "bg-amanita/10 text-amanita border-amanita/30", dot: "bg-amanita" },
};

/**
 * Per-vault colors for the share pie: `accent` is the user's slice (emphasis);
 * `rest` is the rest of the vault, a lighter step of the same hue that still
 * holds its edge against the light card.
 */
export const VAULT_THEME: Record<string, { accent: string; rest: string }> = {
  chanterelle: { accent: "#8e56f6", rest: "#d3bffc" },
  morel: { accent: "#0098b8", rest: "#a3e4f2" },
  amanita: { accent: "#c8432f", rest: "#efb8ab" },
};

export const compactAda = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** The signed-in user's position in a vault (null fields until connected / loaded). */
export function useVaultPosition(vault: Vault) {
  const { wallet, summary } = useWallet();
  const position = summary?.vaults.find((v) => v.id === vault.id) ?? null;
  return {
    connected: Boolean(wallet),
    loaded: Boolean(summary),
    position,
    depositedL: position ? BigInt(position.lovelace) : 0n,
    tvlL: BigInt(vault.tvlAda) * LOVELACE_PER_ADA,
  };
}

export function RiskBadge({ risk }: { risk: RiskLevel }) {
  return (
    <span className={`shrink-0 rounded-full border px-2.5 py-1 text-[11px] font-bold ${RISK[risk].badge}`}>
      {risk} risk
    </span>
  );
}

export function RiskDots({ risk, className = "h-8" }: { risk: RiskLevel; className?: string }) {
  const { level, dot } = RISK[risk];
  return (
    <span className={`flex items-center gap-1 ${className}`} aria-label={`${risk} risk`}>
      {[1, 2, 3].map((n) => (
        <span key={n} className={`h-2.5 flex-1 rounded-full ${n <= level ? dot : "bg-bark/10"}`} />
      ))}
    </span>
  );
}

export function Stat({ label, children, large }: { label: string; children: ReactNode; large?: boolean }) {
  return (
    <div className={`rounded-2xl bg-parchment/70 ${large ? "px-4 py-4" : "px-3 py-3"}`}>
      <dt className="text-[10px] font-bold tracking-widest text-bark-light uppercase">{label}</dt>
      <dd className={`mt-0.5 font-display leading-tight font-semibold ${large ? "text-3xl" : "text-2xl"}`}>
        {children}
      </dd>
    </div>
  );
}

/** APY, TVL and risk, the three figures every vault shows. */
export function VaultStats({ vault, large }: { vault: Vault; large?: boolean }) {
  return (
    <dl className="grid grid-cols-3 gap-2">
      <Stat label="APY" large={large}>
        <span className="text-brand-600">{vault.apy.toFixed(1)}%</span>
      </Stat>
      <Stat label="TVL" large={large}>
        {compactAda.format(vault.tvlAda)}
        <span className="ml-1 text-base text-brand-600">₳</span>
      </Stat>
      <Stat label="Risk" large={large}>
        <RiskDots risk={vault.risk} className={large ? "h-9" : "h-8"} />
      </Stat>
    </dl>
  );
}

/** Dark panel with the user's deposit and their deposit address. */
export function DepositPanel({ vault }: { vault: Vault }) {
  const { connected, loaded, position, depositedL } = useVaultPosition(vault);
  return (
    <div className="flex items-end justify-between gap-3 rounded-2xl bg-gradient-to-br from-brand-900 to-bark px-4 py-3.5 text-cream">
      <div>
        <p className="text-[11px] font-bold tracking-widest text-aqua-200 uppercase">Your deposit</p>
        <p className="font-display text-3xl font-semibold">
          {connected ? (loaded ? formatAda(depositedL) : "…") : "—"} <span className="text-aqua-500">₳</span>
        </p>
      </div>
      {position && (
        <div className="text-right text-[11px] text-aqua-200/80">
          <p className="font-mono" title={position.address}>
            {shorten(position.address, 10, 5)}
          </p>
          <CopyButton text={position.address} label="Copy address" />
        </div>
      )}
    </div>
  );
}

type Mode = "deposit" | "withdraw";

/** Deposit / withdraw tabs and form, or a connect button when no wallet is connected. */
export function VaultActions({ vault }: { vault: Vault }) {
  const { wallet, summary, deposit, withdraw, pending, setPickerOpen } = useWallet();
  const { depositedL } = useVaultPosition(vault);
  const [mode, setMode] = useState<Mode>("deposit");
  const [amount, setAmount] = useState("");
  const [result, setResult] = useState<{ mode: Mode; hash: string } | null>(null);

  const walletL = summary ? BigInt(summary.wallet.lovelace) : 0n;
  const lovelace = adaToLovelace(amount);
  const available = mode === "deposit" ? walletL : depositedL;
  const tooMuch = lovelace !== null && summary !== null && lovelace > available;
  const invalid = amount !== "" && lovelace === null;
  const busy =
    pending && pending.vaultId === vault.id && pending.action === mode ? STAGE_LABEL[pending.stage] : undefined;

  async function submit(all = false) {
    setResult(null);
    const value = all ? "all" : lovelace;
    if (value === null) return;
    const hash = mode === "deposit" ? await deposit(vault.id, value as bigint) : await withdraw(vault.id, value);
    if (hash) {
      setResult({ mode, hash });
      setAmount("");
    }
  }

  if (!wallet) {
    return (
      <Button className="w-full py-3" onClick={() => setPickerOpen(true)}>
        <Wallet className="size-4" /> Connect wallet to deposit
      </Button>
    );
  }

  return (
    <div className="space-y-4">
      <div role="tablist" className="grid grid-cols-2 rounded-2xl bg-parchment p-1">
        {(
          [
            ["deposit", "Deposit", ArrowDownToLine],
            ["withdraw", "Withdraw", ArrowUpFromLine],
          ] as const
        ).map(([m, label, Icon]) => (
          <button
            key={m}
            role="tab"
            aria-selected={mode === m}
            onClick={() => {
              setMode(m);
              setResult(null);
            }}
            className={`flex items-center justify-center gap-1.5 rounded-xl py-2 text-sm font-bold transition ${
              mode === m ? "bg-cream text-brand-700 shadow-sm" : "text-bark-light hover:text-bark"
            }`}
          >
            <Icon className="size-4" /> {label}
          </button>
        ))}
      </div>

      <Field
        label={mode === "deposit" ? "Amount to deposit" : "Amount to withdraw"}
        hint={summary && `Available: ${formatAda(available)} ₳`}
      >
        <TextInput
          inputMode="decimal"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(",", "."))}
          suffix="ADA"
        />
      </Field>

      {(invalid || tooMuch) && (
        <Notice tone="error">{invalid ? "Enter an amount like 12.5" : "That's more than is available."}</Notice>
      )}

      <div className="flex gap-2">
        <Button
          variant={mode === "deposit" ? "primary" : "secondary"}
          className="flex-1 py-3"
          busy={busy}
          disabled={!lovelace || tooMuch || Boolean(pending)}
          onClick={() => void submit()}
        >
          {mode === "deposit" ? "Deposit" : "Withdraw"}
        </Button>
        {mode === "withdraw" && (
          <Button
            variant="ghost"
            className="py-3"
            disabled={depositedL === 0n || Boolean(pending)}
            onClick={() => void submit(true)}
          >
            Withdraw all
          </Button>
        )}
      </div>

      {result && (
        <Notice tone="success">
          {result.mode === "deposit" ? "Deposited." : "Withdrawn to your wallet."} Tx <TxLink hash={result.hash} />
        </Notice>
      )}
    </div>
  );
}

/** Share of the vault as a percentage string that stays readable for tiny positions. */
export function formatShare(depositedL: bigint, tvlL: bigint): string {
  if (depositedL === 0n || tvlL === 0n) return "0%";
  const pct = (Number(depositedL) / Number(tvlL)) * 100;
  if (pct >= 100) return "100%";
  if (pct < 0.0001) return "<0.0001%";
  return `${pct >= 1 ? pct.toFixed(2) : pct.toPrecision(2)}%`;
}

export const lovelaceToAda = (l: bigint) => Number(l) / Number(LOVELACE_PER_ADA);
