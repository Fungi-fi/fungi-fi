"use client";

import { useEffect, useState } from "react";

import { VAULTS, type VaultId } from "@/lib/vaults";
import { VaultScope } from "@/components/vault/parts";
import { VaultCard } from "./VaultCard";
import { VaultDetail } from "./VaultDetail";

/** The vaults' cards, or one of them expanded to fill the screen. */
export function VaultGrid() {
  const [expandedId, setExpandedId] = useState<VaultId | null>(null);
  const expanded = VAULTS.find((v) => v.id === expandedId);

  // Esc returns to all vaults.
  useEffect(() => {
    if (!expandedId) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setExpandedId(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expandedId]);

  const open = (id: VaultId | null) => {
    setExpandedId(id);
    window.scrollTo({ top: 0 });
  };

  if (expanded) {
    return (
      // Exactly the viewport minus the header (pt-6 + 44px logo ≈ 4.25rem), so the page never scrolls.
      <main className="mx-auto flex h-[calc(100dvh-4.25rem)] max-w-[90rem] flex-col px-5 pt-5 pb-5 sm:px-8">
        <VaultScope id={expanded.id}>
          <VaultDetail vault={expanded} onMinimize={() => open(null)} />
        </VaultScope>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-[calc(100vh-5rem)] max-w-[90rem] items-center justify-center px-5 pt-10 pb-48 sm:px-8">
      <div className="flex w-full flex-wrap items-start justify-center gap-8">
        {VAULTS.map((vault, i) => (
          <div key={vault.id} className="w-full max-w-[27rem] xl:w-0 xl:flex-1">
            <VaultScope id={vault.id}>
              <VaultCard vault={vault} index={i} onExpand={() => open(vault.id)} />
            </VaultScope>
          </div>
        ))}
      </div>
    </main>
  );
}
