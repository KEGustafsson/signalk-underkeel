import type { Deferral } from "./escape-search";
import { monotonic } from "./foundation/time";

/**
 * `now` is wall time, which dates data and can step; `monotonic` never steps and times what the
 * plugin itself spaces out: keep-alives, retries, how long a step took (`foundation/time.ts`).
 */
export interface Clock extends Deferral {
  now(): number;
  monotonic(): number;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  monotonic,
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
  defer: (fn) => setImmediate(fn),
  cancel: (h) => clearImmediate(h as NodeJS.Immediate)
};

/** `clock` with `now` on its monotonic time, for what spaces out and times its own runs. */
export function onMonotonic(clock: Clock): Deferral {
  return {
    now: () => clock.monotonic(),
    defer: clock.defer && ((fn) => clock.defer?.(fn)),
    cancel: clock.cancel && ((h) => clock.cancel?.(h))
  };
}
