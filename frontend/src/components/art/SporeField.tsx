import type { CSSProperties } from "react";

import { ForestFloor } from "./Mushrooms";

/** Deterministic pseudo-random numbers so server and client render the same spores. */
function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

const rand = seeded(42);
const SPORES = Array.from({ length: 46 }, (_, i) => ({
  id: i,
  left: rand() * 100,
  size: 2 + rand() * 5,
  duration: 16 + rand() * 22,
  delay: -rand() * 38,
  sway: (rand() - 0.5) * 160,
  opacity: 0.25 + rand() * 0.6,
}));

/** Background: dusky forest glow, drifting spores, and a mushroom-lined floor. */
export function SporeField() {
  return (
    <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden" aria-hidden>
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top,#241a42_0%,#0d0a17_60%)]" />
      <div className="animate-glow absolute -top-40 left-1/2 h-[42rem] w-[42rem] -translate-x-1/2 rounded-full bg-brand-500/20 blur-3xl" />
      <div className="animate-glow absolute top-1/3 -left-40 h-[30rem] w-[30rem] rounded-full bg-aqua-500/10 blur-3xl [animation-delay:-3s]" />
      <div className="animate-glow absolute right-[-10rem] bottom-20 h-[28rem] w-[28rem] rounded-full bg-brand-700/20 blur-3xl [animation-delay:-1.5s]" />

      {SPORES.map((s) => (
        <span
          key={s.id}
          className="spore animate-spore absolute bottom-[-2vh] rounded-full bg-spore shadow-[0_0_8px_2px_rgb(0_219_255/0.45)]"
          style={
            {
              left: `${s.left}%`,
              width: s.size,
              height: s.size,
              animationDuration: `${s.duration}s`,
              animationDelay: `${s.delay}s`,
              "--spore-sway": `${s.sway}px`,
              "--spore-opacity": s.opacity,
            } as CSSProperties
          }
        />
      ))}

      <ForestFloor className="absolute inset-x-0 bottom-0 h-40 w-full sm:h-56" />
    </div>
  );
}
