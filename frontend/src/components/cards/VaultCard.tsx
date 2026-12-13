"use client";

import { Maximize2, Vault as VaultIcon } from "lucide-react";

import type { Vault } from "@/lib/vaults";
import { FloatingCard } from "@/components/ui/FloatingCard";
import { DepositPanel, RiskBadge, VaultActions, VaultStats } from "@/components/vault/parts";

/** Compact vault card: terms, the user's deposit, and deposit/withdraw. Click it to expand. */
export function VaultCard({ vault, index, onExpand }: { vault: Vault; index: number; onExpand: () => void }) {
  return (
    <FloatingCard
      eyebrow={vault.species}
      title={vault.name}
      icon={<VaultIcon className="size-5" />}
      index={index}
      onActivate={onExpand}
      action={
        <div className="flex shrink-0 items-center gap-1.5">
          <RiskBadge risk={vault.risk} />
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
        <VaultStats vault={vault} />
        <DepositPanel vault={vault} />
        <VaultActions vault={vault} />
      </div>
    </FloatingCard>
  );
}
