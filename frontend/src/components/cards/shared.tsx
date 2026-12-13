"use client";

import { ExternalLink } from "lucide-react";

import type { TxStage } from "@/lib/cardano/browser";
import { shorten } from "@/lib/cardano/format";
import { useWallet } from "@/components/wallet/WalletProvider";

export const STAGE_LABEL: Record<TxStage, string> = {
  building: "Foraging inputs…",
  signing: "Signing…",
  submitting: "Releasing spores…",
};

/** A transaction's hash, linked to the explorer where there is one (not on the devnet). */
export function TxLink({ hash }: { hash: string }) {
  const { config } = useWallet();
  if (!config?.explorer) {
    return (
      <span className="font-mono text-xs font-bold text-brand-700" title={hash}>
        {shorten(hash, 8, 6)}
      </span>
    );
  }
  return (
    <a
      href={`${config.explorer}/transaction/${hash}`}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-mono text-xs font-bold text-brand-700 underline-offset-2 hover:underline"
    >
      {shorten(hash, 8, 6)}
      <ExternalLink className="size-3" />
    </a>
  );
}
