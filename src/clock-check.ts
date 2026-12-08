/**
 * The system clock against GNSS time (plan §4.5, decision 2026-12-07). A forecast or tide feed
 * gives the level for a wall time; with the system clock off, it is the level of another time.
 */

/** GNSS date and time, an ISO 8601 string. */
export const DATETIME_PATH = "navigation.datetime";

/** The system clock may differ from GNSS time this much, ms. */
export const CLOCK_TOLERANCE_MS = 60_000;
/**
 * Two deliveries are of a live receiver when GNSS time advanced by the monotonic time elapsed
 * between their arrivals within this, ms.
 */
export const LIVE_TOLERANCE_MS = 2000;

export class ClockCheck {
  /** GNSS time less the monotonic clock, from the last live `navigation.datetime`. */
  private base?: number;
  /** The last `navigation.datetime` value and the monotonic time it arrived. */
  private last?: { t: number; mono: number };

  constructor(private readonly clock: { now(): number; monotonic(): number }) {}

  /**
   * Takes a `navigation.datetime` value; returns false for any other path. A value is GNSS time
   * now only from a live receiver: it is taken when it has advanced from the one before by the
   * monotonic time between their arrivals (LIVE_TOLERANCE_MS). The server's last value, replayed
   * on subscribe after the receiver stopped, is one delivery and does not advance, so it is not
   * taken. Its age cannot tell it from a system clock running ahead: both look old.
   */
  record(path: string, value: unknown): boolean {
    if (path !== DATETIME_PATH) {
      return false;
    }
    const t = typeof value === "string" ? Date.parse(value) : NaN;
    if (!Number.isFinite(t)) {
      return true;
    }
    const mono = this.clock.monotonic();
    const last = this.last;
    this.last = { t, mono };
    if (last && t > last.t && Math.abs(t - last.t - (mono - last.mono)) <= LIVE_TOLERANCE_MS) {
      this.base = t - mono;
    }
    return true;
  }

  /**
   * Why the system clock is not GNSS time, or undefined while it is within CLOCK_TOLERANCE_MS.
   * GNSS time is carried on the monotonic clock from the last `navigation.datetime`, so a clock
   * set right afterwards passes at once and one that steps away fails at once. Undefined before
   * GNSS time is known from a live receiver.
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
