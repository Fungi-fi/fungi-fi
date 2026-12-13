"use client";

import { X } from "lucide-react";

import { useWallet } from "@/components/wallet/WalletProvider";

/** One place for wallet / build / submit errors, floating above everything. */
export function ErrorToast() {
  const { error, clearError } = useWallet();
  if (!error) return null;
  return (
    <div className="fixed inset-x-0 bottom-6 z-50 flex justify-center px-4" role="alert">
      <div className="animate-sprout flex max-w-xl items-start gap-3 rounded-2xl border border-amanita/40 bg-[#3a1712]/95 px-4 py-3 text-sm text-[#ffd9d2] shadow-2xl backdrop-blur">
        <span className="mt-0.5 size-2.5 shrink-0 rounded-full bg-amanita shadow-[0_0_0_4px_rgb(200_67_47/0.3)]" />
        <p className="flex-1 break-words">{error}</p>
        <button onClick={clearError} className="rounded-lg p-0.5 hover:bg-white/10" aria-label="Dismiss">
          <X className="size-4" />
        </button>
      </div>
    </div>
  );
}
