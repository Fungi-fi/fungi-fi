// Runs a task once now, then again `intervalMs` after each run finishes.
//
// A setTimeout chain, not setInterval: a slow run delays the next one instead
// of overlapping it. `trigger()` runs the task now, or, if a run is already in
// progress, returns that run, so concurrent requests never start a second one.
export class Poller<T> {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<T> | undefined;
  private stopped = true;
  private _nextRunAt: Date | null = null;
  private _lastRunAt: Date | null = null;

  constructor(
    private readonly task: () => Promise<T>,
    readonly intervalMs: number,
    private readonly onError: (e: unknown) => void = (e) => console.error("[poller]", e),
  ) {}

  get running() {
    return this.current !== undefined;
  }
  get nextRunAt() {
    return this._nextRunAt;
  }
  get lastRunAt() {
    return this._lastRunAt;
  }

  /** Start polling: the first run happens immediately. */
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    void this.trigger().catch(() => {});
  }

  /** Stop scheduling runs; waits for the run in progress, if any. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this._nextRunAt = null;
    await this.current?.catch(() => {});
  }

  /** Run now (resetting the schedule), or join the run already in progress. */
  trigger(): Promise<T> {
    if (this.current) return this.current;
    clearTimeout(this.timer);
    this.timer = undefined;
    this._nextRunAt = null;
    this._lastRunAt = new Date();

    const run = (async () => {
      try {
        return await this.task();
      } catch (e) {
        this.onError(e);
        throw e;
      } finally {
        this.current = undefined;
        this.schedule();
      }
    })();
    this.current = run;
    return run;
  }

  private schedule() {
    if (this.stopped) return;
    this._nextRunAt = new Date(Date.now() + this.intervalMs);
    this.timer = setTimeout(() => void this.trigger().catch(() => {}), this.intervalMs);
  }
}
