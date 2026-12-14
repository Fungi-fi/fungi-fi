"use client";

import { ArrowDownToLine, ArrowUpFromLine, Minimize2, Vault as VaultIcon, X } from "lucide-react";

import { formatAda } from "@/lib/cardano/format";
import type { TxAction } from "@/lib/cardano/types";
import { DEFAULT_VAULT, type Vault } from "@/lib/vaults";
import { FloatingCard } from "@/components/ui/FloatingCard";
import { useWallet } from "@/components/wallet/WalletProvider";
import {
  compactNumber,
  formatShare,
  PendingOrders,
  PositionPanel,
  useVaultPosition,
  VaultActions,
  VaultNotes,
  VaultRisks,
  VaultStats,
} from "@/components/vault/parts";
import { SharePie, SharePieLegend } from "@/components/vault/SharePie";
import { TxLink } from "./shared";
import { AuditBadge } from "./VaultCard";

const ACTIVITY: Record<TxAction, { icon: typeof X; text: (amount: string) => string }> = {
  deposit: { icon: ArrowDownToLine, text: (a) => `Deposit order: ${formatAda(a)} ₳` },
  withdraw: {
    icon: ArrowUpFromLine,
    text: (a) => `Withdrawal order: ${a === "all" ? "all shares" : `${compactNumber.format(Number(a))} shares`}`,
  },
  cancel: { icon: X, text: (a) => `Cancelled ${a === "1" ? "an order" : `${a} orders`}` },
};

/**
 * The vault opened to fill the viewport (below the header) without page scroll.
 * Left (wider): the share pie with the vault's figures beside it.
 * Right: the wallet actions and the user's waiting orders.
 */
export function VaultDetail({ vault, onMinimize }: { vault: Vault; onMinimize: () => void }) {
  const { activity } = useWallet();
  const { connected, loaded, shares, totalShares } = useVaultPosition();
  const history = activity.filter((a) => (a.vault ?? DEFAULT_VAULT) === vault.id).slice(0, 10);

  return (
    <FloatingCard
      eyebrow={vault.risk}
      title={vault.name}
      icon={<VaultIcon className="size-5" />}
      expanded
      className="h-full w-full"
      // Desktop: everything fits, nothing scrolls. Narrow screens stack, so the body scrolls inside the card.
      bodyClassName="!p-0 overflow-y-auto lg:overflow-hidden"
      action={
        <div className="flex shrink-0 items-center gap-2">
          <AuditBadge />
          <button
            onClick={onMinimize}
            className="flex items-center gap-1.5 rounded-xl px-3 py-2 text-sm font-bold text-brand-700 transition hover:bg-brand-100"
            title="Back (Esc)"
          >
            <Minimize2 className="size-4" /> Back
          </button>
        </div>
      }
    >
      <div className="grid lg:h-full lg:grid-cols-[minmax(0,1.75fr)_minmax(22rem,1fr)]">
        {/* Left: pie, with the vault's figures to its right */}
        <div className="flex min-h-0 flex-col gap-6 p-7 md:flex-row md:items-center lg:p-8">
          <div className="flex min-h-[16rem] min-w-0 flex-1 items-center justify-center self-stretch rounded-3xl bg-parchment/60 p-4 lg:min-h-0">
            <SharePie vault={vault} />
          </div>

          <div className="w-full shrink-0 space-y-5 md:w-[21rem]">
            <div>
              <p className="text-[11px] font-bold tracking-widest text-bark-light uppercase">Your share of the vault</p>
              <p className="font-display text-5xl leading-none font-semibold text-bark">
                {connected ? (loaded ? formatShare(shares, totalShares) : "…") : "—"}
              </p>
              {!connected && <p className="mt-1.5 text-sm text-bark-light">Connect a wallet to see your share.</p>}
            </div>
            <SharePieLegend />
            <VaultStats />
            <VaultNotes />
            <p className="text-sm leading-relaxed text-bark-light">{vault.blurb}</p>
            <VaultRisks vault={vault} />
          </div>
        </div>

        {/* Right: wallet actions */}
        <div className="flex min-h-0 flex-col gap-5 overflow-y-auto border-t border-brand-700/15 bg-parchment/40 p-7 lg:border-t-0 lg:border-l lg:p-8">
          <h3 className="font-display text-xl font-semibold">Manage your position</h3>
          <PositionPanel />
          <VaultActions />
          <PendingOrders />

          <div className="flex min-h-0 flex-1 flex-col">
            <p className="mb-2 text-[11px] font-bold tracking-widest text-bark-light uppercase">
              Sent from this browser
            </p>
            {history.length === 0 ? (
              <p className="text-sm text-bark-light">No orders for this vault from this browser yet.</p>
            ) : (
              <ol className="-mx-2 min-h-0 flex-1 space-y-1 overflow-y-auto">
                {history.map((a) => {
                  const kind = ACTIVITY[a.action] ?? ACTIVITY.deposit;
                  const Icon = kind.icon;
                  return (
                    <li key={a.id} className="flex items-center gap-3 rounded-2xl px-2 py-2 hover:bg-parchment/70">
                      <span className="grid size-8 place-items-center rounded-xl bg-brand-100 text-brand-800">
                        <Icon className="size-4" />
                      </span>
                      <span className="flex-1 text-sm font-bold">{kind.text(a.amount)}</span>
                      <TxLink hash={a.txHash} />
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>
      </div>
    </FloatingCard>
  );
}
