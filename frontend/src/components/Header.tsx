"use client";

import { Droplets, ExternalLink, LogOut, RefreshCw, Wallet } from "lucide-react";
import Image from "next/image";
import { useEffect, useRef } from "react";

import { DEV_WALLET_KEY } from "@/lib/cardano/browser";
import { formatAda, shorten } from "@/lib/cardano/format";
import { useWallet } from "@/components/wallet/WalletProvider";

/** Logo, network badge, and the wallet button with its picker / account menu. */
export function Header() {
  const {
    installed,
    wallet,
    walletName,
    summary,
    connecting,
    refreshing,
    pickerOpen,
    setPickerOpen,
    connect,
    disconnect,
    refresh,
    config,
    topUp,
  } = useWallet();
  const label = config?.label ?? "…";
  const menuRef = useRef<HTMLDivElement>(null);

  // Close the menu on outside click or Escape.
  useEffect(() => {
    if (!pickerOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setPickerOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPickerOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen, setPickerOpen]);

  return (
    <header className="relative z-40 mx-auto flex max-w-[90rem] items-center justify-between gap-4 px-5 pt-6 sm:px-8">
      <div className="flex items-center gap-3">
        {/* The negative margin offsets the blank border inside the image file. */}
        <Image
          src="/Fungifi_Transparent_W.png"
          alt="FungiFi"
          width={201}
          height={64}
          loading="eager"
          className="-ml-2 h-12 w-auto shrink-0 sm:h-16"
        />
        <p className="hidden border-l border-cream/20 pl-3 text-xs font-semibold text-brand-200/80 md:block">
          Yield Aggregator
        </p>
      </div>

      <div className="flex items-center gap-2">
        <span
          className={`hidden rounded-full border px-3 py-1.5 text-xs font-bold sm:inline-block ${
            config?.network === "mainnet"
              ? "border-amanita/50 bg-amanita/15 text-[#ffb4a6]"
              : "border-aqua-500/30 bg-aqua-500/15 text-aqua-200"
          }`}
        >
          {label}
        </span>

        <div className="relative" ref={menuRef}>
          <button
            onClick={() => setPickerOpen(!pickerOpen)}
            aria-expanded={pickerOpen}
            className={
              wallet
                ? "flex items-center gap-2 rounded-full border border-brand-300/30 bg-brand-500/15 px-3.5 py-1.5 font-mono text-xs font-bold text-brand-100 transition hover:bg-brand-500/25"
                : "flex items-center gap-2 rounded-full bg-gradient-to-b from-brand-500 to-brand-700 px-4 py-2 text-sm font-bold text-cream shadow-[0_8px_18px_-8px_rgb(142_86_246/0.9)] transition hover:from-brand-600 hover:to-brand-800"
            }
          >
            <Wallet className="size-4" />
            {wallet
              ? `${summary ? `${formatAda(summary.wallet.lovelace)} ₳ · ` : ""}${shorten(wallet.address, 9, 4)}`
              : connecting
                ? "Connecting…"
                : "Connect wallet"}
          </button>

          {pickerOpen && (
            <div className="animate-sprout absolute right-0 mt-2 w-72 rounded-3xl border border-white/40 bg-cream/95 p-3 text-bark shadow-2xl backdrop-blur-xl">
              {wallet ? (
                <div className="space-y-3 p-1">
                  <div>
                    <p className="font-display text-lg font-semibold">{walletName}</p>
                    <p className="flex items-center gap-1.5 text-xs font-bold text-aqua-800">
                      <span className="size-2 rounded-full bg-aqua-600" /> Connected · {label}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-2xl bg-parchment/70 px-3 py-2">
                    <span className="font-mono text-xs" title={wallet.address}>
                      {shorten(wallet.address, 14, 6)}
                    </span>
                    {config?.explorer && (
                      <a
                        href={`${config.explorer}/address/${wallet.address}`}
                        target="_blank"
                        rel="noreferrer"
                        className="text-brand-700"
                        aria-label="View address on explorer"
                      >
                        <ExternalLink className="size-3.5" />
                      </a>
                    )}
                  </div>
                  {wallet.key === DEV_WALLET_KEY && (
                    <button
                      onClick={() => void topUp(1_000)}
                      className="flex w-full items-center justify-center gap-1.5 rounded-2xl bg-aqua-500/15 py-2 text-sm font-bold text-aqua-800 hover:bg-aqua-500/25"
                    >
                      <Droplets className="size-3.5" /> Get 1,000 ADA from the devnet faucet
                    </button>
                  )}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      onClick={() => void refresh()}
                      className="flex items-center justify-center gap-1.5 rounded-2xl bg-bark/5 py-2 text-sm font-bold hover:bg-bark/10"
                    >
                      <RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} /> Refresh
                    </button>
                    <button
                      onClick={() => {
                        disconnect();
                        setPickerOpen(false);
                      }}
                      className="flex items-center justify-center gap-1.5 rounded-2xl bg-bark/5 py-2 text-sm font-bold hover:bg-bark/10"
                    >
                      <LogOut className="size-3.5" /> Disconnect
                    </button>
                  </div>
                </div>
              ) : installed.length > 0 ? (
                <div className="grid gap-1.5">
                  <p className="px-2 pt-1 pb-1 text-xs font-bold tracking-widest text-bark-light uppercase">
                    Choose a wallet
                  </p>
                  {installed.map((w) => (
                    <button
                      key={w.key}
                      disabled={connecting}
                      onClick={() => connect(w.key)}
                      className="flex items-center gap-3 rounded-2xl px-2.5 py-2 text-left font-bold transition hover:bg-brand-100 disabled:opacity-60"
                    >
                      {w.icon ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={w.icon} alt="" className="size-8 rounded-lg" />
                      ) : (
                        <span className="grid size-8 place-items-center rounded-lg bg-brand-200">
                          <Wallet className="size-4" />
                        </span>
                      )}
                      {w.name}
                    </button>
                  ))}
                </div>
              ) : config?.network === "devnet" ? (
                <p className="p-2 text-sm font-semibold text-bark-light">
                  Browser wallets can&apos;t reach the local devnet, and the server has no devnet wallet. Set{" "}
                  <code>MNEMONIC</code> in <code>off-chain/.env.local</code> (or <code>DEV_MNEMONIC</code> in{" "}
                  <code>frontend/.env.local</code>), then reload.
                </p>
              ) : (
                <p className="p-2 text-sm font-semibold text-bark-light">
                  No Cardano wallet found. Install{" "}
                  <a className="text-brand-700 underline" href="https://www.lace.io" target="_blank" rel="noreferrer">
                    Lace
                  </a>{" "}
                  or{" "}
                  <a className="text-brand-700 underline" href="https://eternl.io" target="_blank" rel="noreferrer">
                    Eternl
                  </a>
                  , switch it to {label}, then reload.
                </p>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
