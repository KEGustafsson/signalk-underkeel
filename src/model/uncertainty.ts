import { finite, probabilityBelowZero } from "../foundation/stats";
import type { Term } from "./allowances";

/**
 * UKC composition (plan §4.7):
 *   UKC = d + h − T − W − margin
 *   σ²  = σ_d² + σ_h² + σ_T² + σ_W²    (independent terms)
 *   P   = Φ(−UKC / σ)
 * Everything except the charted depth is the same for every tile under a
 * footprint, so it folds into a depth threshold and an extra σ.
 */

export interface WaterLevel {
  /** Height of the water above chart datum, metres. */
  h: number;
  sigma: number;
  /** Where the value came from, e.g. "manual", "fmi:forecast", "fallback". */
  source: string;
  /** Set when the value is a fallback; the engine publishes it. */
  degraded?: string;
  /** A caveat that is already priced into σ, such as an unknown chart datum. */
  note?: string;
}

export interface VesselTerms {
  draft: Term;
  wave: Term;
  /** Fixed extra margin the user asks for, metres (0 by default). */
  margin: number;
}

/**
 * The charted depth below which the mean UKC is negative. Every scoring is set up through this
 * and `sigmaExtra`, so a non-finite term throws a RangeError here instead of scoring NaN.
 */
export function thresholdDepth(v: VesselTerms, wl: WaterLevel): number {
  return finite(v.draft.value + v.wave.value + v.margin - wl.h, "UKC threshold depth");
}

/** σ of every term except the charted depth; a RangeError when it is not finite. */
export function sigmaExtra(v: VesselTerms, wl: WaterLevel): number {
  return finite(Math.hypot(wl.sigma, v.draft.sigma, v.wave.sigma), "UKC σ");
}

export interface Ukc {
  mean: number;
  sigma: number;
  risk: number;
}

export function ukcAt(charted: number, sigmaCharted: number, v: VesselTerms, wl: WaterLevel): Ukc {
  const mean = charted - thresholdDepth(v, wl);
  const sigma = Math.hypot(sigmaCharted, sigmaExtra(v, wl));
  return { mean, sigma, risk: probabilityBelowZero(mean, sigma) };
}
