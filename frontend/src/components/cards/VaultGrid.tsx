"use client";

import { useEffect, useState } from "react";

import { VAULTS } from "@/lib/vaults";
import { VaultCard } from "./VaultCard";
import { VaultDetail } from "./VaultDetail";

/** The vault cards (one, for now), or one of them expanded to fill the screen. */
export function VaultGrid() {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const expanded = VAULTS.find((v) => v.id === expandedId);

  // Esc returns to all vaults.
  useEffect(() => {
    if (!expandedId) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setExpandedId(null);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expandedId]);

  const open = (id: string | null) => {
    setExpandedId(id);
    window.scrollTo({ top: 0 });
  };

  if (expanded) {
    return (
      // Exactly the viewport minus the header (pt-6 + 44px logo ≈ 4.25rem), so the page never scrolls.
      <main className="mx-auto flex h-[calc(100dvh-4.25rem)] max-w-[90rem] flex-col px-5 pt-5 pb-5 sm:px-8">
        <VaultDetail vault={expanded} onMinimize={() => open(null)} />
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-[calc(100vh-5rem)] max-w-[90rem] items-center justify-center px-5 pt-10 pb-48 sm:px-8">
      <div className="flex w-full flex-wrap items-start justify-center gap-8">
        {VAULTS.map((vault, i) => (
          <div key={vault.id} className="w-full max-w-[27rem]">
            <VaultCard vault={vault} index={i} onExpand={() => open(vault.id)} />
          </div>
        ))}
      </div>
    </main>
  );
}
