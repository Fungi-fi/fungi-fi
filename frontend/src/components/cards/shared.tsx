"use client";

import { ExternalLink } from "lucide-react";

import type { TxStage } from "@/lib/cardano/browser";
import { explorerTx } from "@/lib/cardano/network";
import { shorten } from "@/lib/cardano/format";

export const STAGE_LABEL: Record<TxStage, string> = {
  building: "Foraging inputs…",
  signing: "Sign in your wallet…",
  submitting: "Releasing spores…",
};

export function TxLink({ hash }: { hash: string }) {
  return (
    <a
      href={explorerTx(hash)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-mono text-xs font-bold text-brand-700 underline-offset-2 hover:underline"
    >
      {shorten(hash, 8, 6)}
      <ExternalLink className="size-3" />
    </a>
  );
}
