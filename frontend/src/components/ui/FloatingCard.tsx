"use client";

import type { CSSProperties, MouseEvent, ReactNode } from "react";

interface FloatingCardProps {
  eyebrow: string;
  title: string;
  icon?: ReactNode;
  /** Position in the row; staggers the one-time entrance fade. */
  index?: number;
  action?: ReactNode;
  /** Click anywhere that isn't a control (button, input, link…) to activate the card. */
  onActivate?: () => void;
  /** Full-screen layout: no hover lift, body fills the card. */
  expanded?: boolean;
  className?: string;
  bodyClassName?: string;
  children: ReactNode;
}

const CONTROLS = "button, a, input, select, textarea, label, [role=tab]";

/** A light card that floats above the forest floor. */
export function FloatingCard({
  eyebrow,
  title,
  icon,
  index = 0,
  action,
  onActivate,
  expanded = false,
  className = "",
  bodyClassName = "",
  children,
}: FloatingCardProps) {
  const onClick = onActivate
    ? (e: MouseEvent<HTMLElement>) => {
        if (!(e.target as HTMLElement).closest(CONTROLS)) onActivate();
      }
    : undefined;

  return (
    <section
      onClick={onClick}
      className={`grain relative flex flex-col overflow-hidden rounded-[32px] border border-white/40 bg-cream/95 text-bark backdrop-blur-xl ${
        expanded ? "expanded-card" : "float-card"
      } ${onActivate ? "cursor-pointer" : ""} ${className}`}
      style={{ "--sprout-delay": `${index * 0.12}s` } as CSSProperties}
    >
      <header className="gills flex items-start gap-3.5 border-b border-brand-700/15 bg-gradient-to-b from-brand-100/80 to-transparent px-7 pt-6 pb-5">
        {icon && (
          <div className="grid size-12 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-brand-400 to-brand-700 text-cream shadow-[0_6px_14px_-6px_rgb(101_41_196/0.8)]">
            {icon}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[11px] font-bold tracking-[0.2em] text-brand-700 uppercase">{eyebrow}</p>
          <h2 className={`font-display leading-tight font-semibold text-bark ${expanded ? "text-3xl" : "text-[1.65rem]"}`}>
            {title}
          </h2>
        </div>
        {action}
      </header>
      <div className={`relative min-h-0 flex-1 px-7 pt-5 pb-7 ${bodyClassName}`}>{children}</div>
    </section>
  );
}
