"use client";

import { Maximize2, Vault as VaultIcon } from "lucide-react";

import type { Vault } from "@/lib/vaults";
import { FloatingCard } from "@/components/ui/FloatingCard";
import { PendingOrders, PositionPanel, VaultActions, VaultNotes, VaultRisks, VaultStats } from "@/components/vault/parts";

/** Compact vault card: its figures, the user's position, deposit/withdraw and waiting orders. Click to expand. */
export function VaultCard({ vault, index, onExpand }: { vault: Vault; index: number; onExpand: () => void }) {
  return (
    <FloatingCard
      eyebrow={vault.risk}
      title={vault.name}
      icon={<VaultIcon className="size-5" />}
      index={index}
      onActivate={onExpand}
      action={
        <div className="flex shrink-0 items-center gap-1.5">
          <AuditBadge />
          <button
            onClick={onExpand}
            className="rounded-xl p-2 text-brand-700 transition hover:bg-brand-100"
            aria-label={`Expand ${vault.name}`}
            title="Expand"
          >
            <Maximize2 className="size-4" />
          </button>
        </div>
      }
    >
      <div className="space-y-5">
        <p className="text-sm text-bark-light">{vault.blurb}</p>
        <VaultRisks vault={vault} />
        <VaultStats />
        <VaultNotes />
        <PositionPanel />
        <VaultActions />
        <PendingOrders />
      </div>
    </FloatingCard>
  );
}

/** spec/vault.md: not audited, not ready for mainnet. */
export function AuditBadge() {
  return (
    <span className="shrink-0 rounded-full border border-amanita/30 bg-amanita/10 px-2.5 py-1 text-[11px] font-bold text-amanita">
      Not audited
    </span>
  );
}
