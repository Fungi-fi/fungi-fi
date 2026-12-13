"use client";

import { useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";

type Variant = "primary" | "secondary" | "ghost";

const VARIANTS: Record<Variant, string> = {
  primary:
    "bg-gradient-to-b from-brand-500 to-brand-700 text-cream shadow-[0_8px_18px_-8px_rgb(142_86_246/0.9)] hover:from-brand-600 hover:to-brand-800",
  secondary: "bg-aqua-500 text-bark shadow-[0_8px_18px_-8px_rgb(0_152_184/0.9)] hover:brightness-110",
  ghost: "bg-bark/5 text-bark hover:bg-bark/10",
};

export function Button({
  variant = "primary",
  busy,
  className = "",
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: ReactNode }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || Boolean(busy)}
      className={`inline-flex items-center justify-center gap-2 rounded-2xl px-4 py-2.5 text-sm font-bold transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-55 ${VARIANTS[variant]} ${className}`}
    >
      {busy ? (
        <>
          <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
          {busy}
        </>
      ) : (
        children
      )}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 flex items-baseline justify-between text-xs font-bold text-bark-light">
        {label}
        {hint && <span className="font-semibold text-brand-700">{hint}</span>}
      </span>
      {children}
    </label>
  );
}

export function TextInput({ className = "", suffix, ...rest }: InputHTMLAttributes<HTMLInputElement> & { suffix?: string }) {
  return (
    <div className="flex items-center rounded-2xl border border-brand-700/20 bg-white/70 px-3.5 focus-within:border-brand-500 focus-within:ring-4 focus-within:ring-brand-300/40">
      <input
        {...rest}
        className={`w-full min-w-0 bg-transparent py-2.5 text-[15px] text-bark outline-none placeholder:text-bark/35 ${className}`}
      />
      {suffix && <span className="pl-2 text-sm font-bold text-brand-700">{suffix}</span>}
    </div>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1400);
      }}
      className="rounded-lg px-2 py-1 text-xs font-bold text-brand-700 transition hover:bg-brand-100"
    >
      {copied ? "Copied" : label}
    </button>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "error" | "success"; children: ReactNode }) {
  const styles = {
    info: "bg-aqua-200/40 text-aqua-800 border-aqua-600/25",
    error: "bg-amanita/10 text-amanita border-amanita/25",
    success: "bg-aqua-500/15 text-aqua-800 border-aqua-600/30",
  }[tone];
  return <div className={`rounded-2xl border px-3.5 py-2.5 text-sm font-semibold ${styles}`}>{children}</div>;
}
