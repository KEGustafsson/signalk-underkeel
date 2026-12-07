/**
 * Two clocks (plan §4.8, decision 2026-12-07). Wall time (epoch ms) dates data: Signal K
 * timestamps, forecasts, expiries. It can step back or forward when GNSS or NTP corrects it,
 * so every age of wall-dated data goes through `ageOf`. Durations the plugin times itself
 * (keep-alives, retry intervals, how long a step took) use `monotonic`, which never steps.
 */

/** A wall time later than now by more than this is a clock error, ms. */
export const FUTURE_TOLERANCE_MS = 5000;

/**
 * Milliseconds since `at` (wall time), or Infinity when `at` lies more than
 * FUTURE_TOLERANCE_MS after `now`: data dated ahead of the clock (the clock stepped back since,
 * or the source's clock runs ahead) has no age to trust, so it reads as stale.
 */
export function ageOf(at: number, now: number): number {
  return at > now + FUTURE_TOLERANCE_MS ? Infinity : now - at;
}

/** A clock that never steps: epoch ms at process start plus the time elapsed since. */
export const monotonic = (): number => performance.timeOrigin + performance.now();
