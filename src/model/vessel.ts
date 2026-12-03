import type { Term } from "./allowances";
import { waveAllowance } from "./allowances";
import type { VesselTerms } from "./uncertainty";

/**
 * Vessel model (plan §4.6): static draft and hull rectangle, plus the
 * parameters of the wave allowance.
 */

export interface VesselModel {
  /** Static draft in metres, including any load allowance. */
  draft: number;
  /** Hull length overall in metres. */
  length: number;
  /** Beam in metres. */
  beam: number;
  /**
   * Height of the highest point above the waterline, metres (Signal K `design.airHeight`):
   * bridges and overhead cables are checked against it. Absent, they are not checked.
   */
  airHeight?: number;
}

export interface DynamicsOptions {
  /** c in W = c·Hs. */
  waveFactor: number;
  /** 1σ of the static draft, metres. */
  draftSigma: number;
  /** Fixed extra margin under the keel, metres. */
  margin: number;
  /** Clearance kept between the air height and what passes overhead, metres. */
  airMargin: number;
}

export const DEFAULT_DYNAMICS: DynamicsOptions = {
  waveFactor: 0.4,
  draftSigma: 0.05,
  margin: 0,
  airMargin: 0.5
};

export interface MotionInputs {
  /** Significant wave height, metres. */
  waveHeight?: number;
}

/** The draft-side UKC terms in a sea state. */
export function vesselTerms(
  vessel: VesselModel,
  motion: MotionInputs,
  dyn: DynamicsOptions
): VesselTerms {
  const draft: Term = { value: vessel.draft, sigma: dyn.draftSigma };
  return {
    draft,
    wave: waveAllowance(motion.waveHeight, dyn.waveFactor),
    margin: dyn.margin
  };
}

export interface VesselInputs {
  /** Plugin configuration; overrides Signal K values when set. */
  config: Partial<VesselModel>;
  /** `design.draft.maximum`, `design.length.overall`, `design.beam`, `design.airHeight` from Signal K. */
  signalk: Partial<VesselModel>;
}

/**
 * Hull size used when neither the configuration nor Signal K states it.
 * Larger than most yachts, so the footprint errs toward catching more.
 */
export const FALLBACK_HULL = { length: 15, beam: 5 } as const;

/**
 * What a route's corridor reaches past the cross-track limit on each side, metres: half the hull's
 * beam, so the corridor holds the hull on its line. A plan holds no position buffer: the GPS is
 * the look-ahead's, underway (plan §4.11, decided). Where the charted water itself lies is the
 * chart's own uncertainty, which every corridor query already takes (`chartPosition`).
 */
export function hullBuffer(vessel: Pick<VesselModel, "beam">): number {
  return vessel.beam / 2;
}

export interface ResolvedVessel {
  /** Undefined when the draft is unknown: the engine must not guess it. */
  vessel?: VesselModel;
  /** Human-readable notes on values that were missing or defaulted. */
  notes: string[];
}

function positive(v: number | undefined): number | undefined {
  return v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;
}

/** The air height, configured or from Signal K, whatever else is known of the vessel. */
export function airHeightOf(inputs: VesselInputs): number | undefined {
  return positive(inputs.config.airHeight) ?? positive(inputs.signalk.airHeight);
}

export function resolveVessel(inputs: VesselInputs): ResolvedVessel {
  const pick = (key: keyof VesselModel) =>
    positive(inputs.config[key]) ?? positive(inputs.signalk[key]);
  const notes: string[] = [];
  const draft = pick("draft");
  let length = pick("length");
  let beam = pick("beam");
  if (length === undefined) {
    length = FALLBACK_HULL.length;
    notes.push(`hull length unknown, using ${FALLBACK_HULL.length} m`);
  }
  if (beam === undefined) {
    beam = FALLBACK_HULL.beam;
    notes.push(`beam unknown, using ${FALLBACK_HULL.beam} m`);
  }
  if (draft === undefined) {
    notes.unshift("vessel draft not configured");
    return { notes };
  }
  const airHeight = airHeightOf(inputs);
  if (airHeight === undefined) {
    notes.push("air height unknown: bridges and overhead cables are not checked");
  }
  return { vessel: { draft, length, beam, ...(airHeight !== undefined && { airHeight }) }, notes };
}
