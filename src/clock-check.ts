/**
 * The system clock against GNSS time (plan §4.5, decision 2026-12-07). A forecast or tide feed
 * gives the level for a wall time; with the system clock off, it is the level of another time.
 */

/** GNSS date and time, an ISO 8601 string. */
export const DATETIME_PATH = "navigation.datetime";

/** The system clock may differ from GNSS time this much, ms. */
export const CLOCK_TOLERANCE_MS = 60_000;

export class ClockCheck {
  /** GNSS time less the monotonic clock, from the last `navigation.datetime`. */
  private base?: number;

  constructor(private readonly clock: { now(): number; monotonic(): number }) {}

  /** Takes a `navigation.datetime` value; returns false for any other path. */
  record(path: string, value: unknown): boolean {
    if (path !== DATETIME_PATH) {
      return false;
    }
    const t = typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isFinite(t)) {
      this.base = t - this.clock.monotonic();
    }
    return true;
  }

  /**
   * Why the system clock is not GNSS time, or undefined while it is within CLOCK_TOLERANCE_MS.
   * GNSS time is carried on the monotonic clock from the last `navigation.datetime`, so a clock
   * set right afterwards passes at once and one that steps away fails at once. Undefined before
   * the first `navigation.datetime`.
   */
  off(): string | undefined {
    if (this.base === undefined) {
      return undefined;
    }
    const skew = this.clock.now() - (this.clock.monotonic() + this.base);
    if (Math.abs(skew) <= CLOCK_TOLERANCE_MS) {
      return undefined;
    }
    const s = Math.round(Math.abs(skew) / 1000);
    return `system clock ${s} s ${skew > 0 ? "ahead of" : "behind"} GNSS time (${DATETIME_PATH})`;
  }
}
