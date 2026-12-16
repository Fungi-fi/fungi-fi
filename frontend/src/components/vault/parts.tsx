"use client";

import { ArrowDownToLine, ArrowUpFromLine, Clock, Wallet, X } from "lucide-react";
import { createContext, useContext, useState, type ReactNode } from "react";

import { adaToLovelace, formatAda } from "@/lib/cardano/format";
import { LOVELACE_PER_ADA } from "@/lib/cardano/network";
import type { UserOrderView } from "@/lib/cardano/types";
import type { Vault, VaultId } from "@/lib/vaults";
import { TxLink, STAGE_LABEL } from "@/components/cards/shared";
import { Button, Field, Notice, TextInput } from "@/components/ui/controls";
import { useWallet } from "@/components/wallet/WalletProvider";

/** Colors for the share pie: `accent` is the user's slice, `rest` the rest of the vault. */
export const VAULT_THEME = { accent: "#8e56f6", rest: "#d3bffc" };

export const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

/** What each order locks on top of its amount: 1 ADA the manager keeps, 2 ADA that come back. */
export const ORDER_OVERHEAD = 3n * LOVELACE_PER_ADA;

const VaultContext = createContext<VaultId | null>(null);

/** Everything inside is about this vault: its figures, and the orders that are placed. */
export function VaultScope({ id, children }: { id: VaultId; children: ReactNode }) {
  return <VaultContext.Provider value={id}>{children}</VaultContext.Provider>;
}

export function useVaultId(): VaultId {
  const id = useContext(VaultContext);
  if (!id) throw new Error("the parts of a vault must be used inside <VaultScope>");
  return id;
}

/**
 * The vault in scope, and the connected user's place in it. Shares are valued at the NAV that
 * the server reports: Porcini's live one, or the latest `settle`'s.
 */
export function useVaultPosition() {
  const { wallet, summary } = useWallet();
  const id = useVaultId();
  const view = summary?.vaults[id];
  const vault = view?.info.status === "ok" ? view.info : null;
  const navL = vault ? BigInt(vault.nav) : 0n;
  const totalShares = vault ? BigInt(vault.totalShares) : 0n;
  const shares = view ? BigInt(view.shares) : 0n;
  return {
    connected: Boolean(wallet),
    loaded: Boolean(view),
    vault,
    missing: view?.info.status === "missing" ? view.info.message : null,
    navL,
    totalShares,
    shares,
    /** The user's shares at the NAV, rounded down as the vault pays. */
    valueL: totalShares > 0n ? (shares * navL) / totalShares : 0n,
    /** Shares that `lovelace` buys at the NAV (rounded down, as `settle` mints). */
    sharesFor: (lovelace: bigint) => (navL > 0n ? (lovelace * totalShares) / navL : 0n),
    /** Lovelace that `n` shares are worth at the NAV (rounded down, as `settle` pays). */
    lovelaceFor: (n: bigint) => (totalShares > 0n ? (n * navL) / totalShares : 0n),
    orders: view?.orders ?? [],
  };
}

/**
 * Off the devnet, a vault that isn't set up on this network is coming soon: the card shows it
 * without a form. On the devnet the card says how to set it up instead.
 */
export function useComingSoon(): boolean {
  const { config } = useWallet();
  const id = useVaultId();
  return config !== null && config.network !== "devnet" && !config.deployed.includes(id);
}

/** In place of the form, for a vault that is coming soon. */
function ComingSoon() {
  return (
    <div className="rounded-2xl border border-dashed border-brand-700/30 bg-parchment/60 px-4 py-5 text-center">
      <p className="font-display text-xl font-semibold text-brand-700">Coming soon</p>
      <p className="mt-1 text-sm text-bark-light">This vault isn&apos;t open on this network yet.</p>
    </div>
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

/** Lovelace per million shares, as ADA: shares start at one lovelace each. */
function sharePrice(navL: bigint, totalShares: bigint): string {
  if (totalShares === 0n) return "—";
  const perMillion = (Number(navL) / Number(totalShares)) * 1_000_000;
  return (perMillion / 1_000_000).toFixed(4);
}

/** The vault's value, its share price, and how many orders wait for `settle`. */
export function VaultStats({ large }: { large?: boolean }) {
  const { vault, navL, totalShares } = useVaultPosition();
  const dash = <span className="text-bark-light">—</span>;
  return (
    <dl className="grid grid-cols-3 gap-2">
      <Stat label="Vault value" large={large}>
        {vault ? (
          <>
            {compactNumber.format(Number(navL / LOVELACE_PER_ADA))}
            <span className="ml-1 text-base text-brand-600">₳</span>
          </>
        ) : (
          dash
        )}
      </Stat>
      <Stat label="₳ per M shares" large={large}>
        {vault ? <span className="text-brand-600">{sharePrice(navL, totalShares)}</span> : dash}
      </Stat>
      <Stat label="Waiting orders" large={large}>
        {vault ? vault.waitingOrders : dash}
      </Stat>
    </dl>
  );
}

/** Where the NAV comes from, and whether the vault is paused. */
export function VaultNotes() {
  const { vault, missing } = useVaultPosition();
  const comingSoon = useComingSoon();
  if (missing) return comingSoon ? null : <Notice>{missing}</Notice>;
  if (!vault) return null;
  return (
    <div className="space-y-2">
      {vault.paused && <Notice tone="error">The vault is paused by its admin: it takes no deposits for now.</Notice>}
      {vault.navSource === "last-settle" && (
        <p className="text-xs text-bark-light">
          Valued at the latest settle. {vault.navNote}
        </p>
      )}
    </div>
  );
}

/** How this vault can lose Ada. Shown wherever one can deposit. */
export function VaultRisks({ vault }: { vault: Vault }) {
  return (
    <p className="text-xs leading-relaxed text-bark-light">
      <span className="font-bold text-amanita">How it can lose ADA:</span> {vault.risks}
    </p>
  );
}

/** Dark panel with the user's shares and what they're worth. */
export function PositionPanel() {
  const { connected, loaded, shares, valueL } = useVaultPosition();
  return (
    <div className="flex items-end justify-between gap-3 rounded-2xl bg-gradient-to-br from-brand-900 to-bark px-4 py-3.5 text-cream">
      <div>
        <p className="text-[11px] font-bold tracking-widest text-aqua-200 uppercase">Your position</p>
        <p className="font-display text-3xl font-semibold">
          {connected ? (loaded ? `≈ ${formatAda(valueL)}` : "…") : "—"} <span className="text-aqua-500">₳</span>
        </p>
      </div>
      {connected && loaded && (
        <p className="text-right text-[11px] text-aqua-200/80">
          <span className="font-mono text-sm font-bold text-cream">{compactNumber.format(Number(shares))}</span>
          <br />
          shares
        </p>
      )}
    </div>
  );
}

type Mode = "deposit" | "withdraw";

/**
 * Deposit / withdraw tabs and form, or a connect button when no wallet is connected, or a
 * "coming soon" note for a vault that isn't set up on this public network.
 */
export function VaultActions() {
  return useComingSoon() ? <ComingSoon /> : <VaultForm />;
}

function VaultForm() {
  const { wallet, summary, deposit, withdraw, pending, setPickerOpen } = useWallet();
  const id = useVaultId();
  const { vault, shares, sharesFor, lovelaceFor } = useVaultPosition();
  const [mode, setMode] = useState<Mode>("deposit");
  const [amount, setAmount] = useState("");
  const [result, setResult] = useState<{ mode: Mode; hash: string } | null>(null);

  const walletL = summary ? BigInt(summary.wallet.lovelace) : 0n;
  const lovelace = adaToLovelace(amount);
  // A withdrawal is entered in ADA and sent as the shares that are worth it.
  const sharesToWithdraw = lovelace !== null ? sharesFor(lovelace) : null;
  const tooMuch =
    lovelace !== null &&
    summary !== null &&
    (mode === "deposit" ? lovelace + ORDER_OVERHEAD > walletL : (sharesToWithdraw ?? 0n) > shares);
  const invalid = amount !== "" && lovelace === null;
  const busy = pending?.vault === id && pending.action === mode ? STAGE_LABEL[pending.stage] : undefined;
  const closed = !vault || (mode === "deposit" && vault.paused);

  async function submit(all = false) {
    setResult(null);
    let hash: string | null = null;
    if (mode === "deposit") {
      if (lovelace === null) return;
      hash = await deposit(id, lovelace);
    } else {
      const n = all ? "all" : sharesToWithdraw;
      if (n === null || n === 0n) return;
      hash = await withdraw(id, n);
    }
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

  const estimate =
    lovelace !== null && lovelace > 0n && vault
      ? mode === "deposit"
        ? `≈ ${compactNumber.format(Number(sharesFor(lovelace)))} shares`
        : `${compactNumber.format(Number(sharesToWithdraw ?? 0n))} shares, ≈ ${formatAda(lovelaceFor(sharesToWithdraw ?? 0n))} ₳`
      : null;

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
        label={mode === "deposit" ? "Amount to deposit" : "Value to withdraw"}
        hint={
          summary &&
          (mode === "deposit"
            ? `In wallet: ${formatAda(walletL)} ₳`
            : `Yours: ≈ ${formatAda(lovelaceFor(shares))} ₳`)
        }
      >
        <TextInput
          inputMode="decimal"
          placeholder="0.00"
          value={amount}
          onChange={(e) => setAmount(e.target.value.replace(",", "."))}
          suffix="ADA"
        />
      </Field>

      {estimate && !invalid && !tooMuch && <p className="-mt-2 text-xs font-semibold text-bark-light">{estimate}</p>}
      {(invalid || tooMuch) && (
        <Notice tone="error">
          {invalid
            ? "Enter an amount like 12.5"
            : mode === "deposit"
              ? "That, plus the order's 3 ADA, is more than your wallet holds."
              : "That's more than your shares are worth."}
        </Notice>
      )}

      <div className="flex gap-2">
        <Button
          variant={mode === "deposit" ? "primary" : "secondary"}
          className="flex-1 py-3"
          busy={busy}
          disabled={closed || !lovelace || tooMuch || Boolean(pending)}
          onClick={() => void submit()}
        >
          {mode === "deposit" ? "Place deposit order" : "Place withdrawal order"}
        </Button>
        {mode === "withdraw" && (
          <Button
            variant="ghost"
            className="py-3"
            disabled={closed || shares === 0n || Boolean(pending)}
            onClick={() => void submit(true)}
          >
            Withdraw all
          </Button>
        )}
      </div>

      <p className="text-xs leading-relaxed text-bark-light">
        An order locks 3 ADA more: the manager keeps 1 ADA for filling it, and 2 ADA come back with your{" "}
        {mode === "deposit" ? "shares" : "Ada"}. It&apos;s filled at the vault&apos;s value at the next settle, and
        you can cancel it until then.
      </p>

      {result && (
        <Notice tone="success">
          Order placed. It waits for the manager&apos;s settle. Tx <TxLink hash={result.hash} />
        </Notice>
      )}
    </div>
  );
}

function OrderRow({ order }: { order: UserOrderView }) {
  const { cancel, pending } = useWallet();
  const id = useVaultId();
  const Icon = order.action === "deposit" ? ArrowDownToLine : ArrowUpFromLine;
  return (
    <li className="flex items-center gap-3 rounded-2xl bg-parchment/70 px-3 py-2">
      <span className="grid size-8 shrink-0 place-items-center rounded-xl bg-brand-100 text-brand-800">
        <Icon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold">
          {order.action === "deposit"
            ? `Deposit ${formatAda(order.amount)} ₳`
            : `Withdraw ${compactNumber.format(Number(order.amount))} shares`}
        </span>
        <span className="flex items-center gap-1 text-xs text-bark-light">
          <Clock className="size-3" /> Waiting for the manager&apos;s settle
        </span>
      </span>
      <Button
        variant="ghost"
        className="px-3 py-1.5 text-xs"
        busy={pending?.vault === id && pending.action === "cancel" ? STAGE_LABEL[pending.stage] : undefined}
        disabled={Boolean(pending)}
        onClick={() => void cancel(id, [order.ref])}
        title={`Cancel: ${formatAda(order.lovelace)} ₳ come back, less the network fee`}
      >
        <X className="size-3.5" /> Cancel
      </Button>
    </li>
  );
}

/** The user's orders waiting at the order address. They disappear once filled or cancelled. */
export function PendingOrders() {
  const { orders } = useVaultPosition();
  if (orders.length === 0) return null;
  return (
    <div>
      <p className="mb-2 text-[11px] font-bold tracking-widest text-bark-light uppercase">Your waiting orders</p>
      <ul className="space-y-1.5">
        {orders.map((o) => (
          <OrderRow key={o.ref} order={o} />
        ))}
      </ul>
    </div>
  );
}

/** Share of the vault as a percentage string that stays readable for tiny positions. */
export function formatShare(part: bigint, whole: bigint): string {
  if (part === 0n || whole === 0n) return "0%";
  const pct = (Number(part) / Number(whole)) * 100;
  if (pct >= 100) return "100%";
  if (pct < 0.0001) return "<0.0001%";
  return `${pct >= 1 ? pct.toFixed(2) : pct.toPrecision(2)}%`;
}

export const lovelaceToAda = (l: bigint) => Number(l) / Number(LOVELACE_PER_ADA);
