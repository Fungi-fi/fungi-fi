import { describe, expect, test } from "vitest";

import { Poller } from "./poller.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Poller", () => {
  test("runs immediately, then every interval after the previous run ends", async () => {
    const starts: number[] = [];
    const p = new Poller(async () => {
      starts.push(Date.now());
      await sleep(30);
    }, 50);
    p.start();
    await sleep(400);
    await p.stop();
    // run (30) + gap (50) = at least 80ms per cycle (Windows timers are coarse, so only bound it).
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(starts.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < starts.length; i++) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(75);
  });

  test("never overlaps: trigger during a run joins it", async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    const p = new Poller(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      runs++;
      await sleep(40);
      active--;
      return runs;
    }, 10_000);
    const a = p.trigger();
    const b = p.trigger();
    expect(a).toBe(b);
    expect(await a).toBe(1);
    expect(maxActive).toBe(1);
    await p.stop();
  });

  test("keeps polling after a failed run", async () => {
    let calls = 0;
    const p = new Poller(
      async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
      },
      20,
      () => {},
    );
    p.start();
    await sleep(70);
    await p.stop();
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  test("stop cancels the next run", async () => {
    let calls = 0;
    const p = new Poller(async () => void calls++, 20);
    p.start();
    await sleep(5);
    await p.stop();
    await sleep(60);
    expect(calls).toBe(1);
    expect(p.nextRunAt).toBeNull();
  });
});
