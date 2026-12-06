import { FALLBACK_HULL, hullBuffer } from "./model/vessel";
import type { RouteServiceDeps } from "./route-service";

/**
 * What a planner's session takes unless it says otherwise (Planning API `defaults()`), so a
 * planner can show the boat's crew what a plan assumes.
 */
export interface PlanningDefaults {
  /** The route check's planning speed, m/s. */
  speed: number;
  /** The route check's cross-track limit, metres. */
  xteLimit: number;
  /** The route check's accepted P(UKC < 0) of a leg. */
  probability: number;
  /** The hull's half-beam, metres: the corridor's reach past the cross-track limit. */
  planningBuffer: number;
  /**
   * The vessel's draft as a session without one takes it (the configured draft, else Signal K
   * `design.draft.maximum`), metres; absent while none is known.
   */
  draft?: number;
  /**
   * The air height a session without one takes (the configured one, else Signal K
   * `design.airHeight`), metres; absent while none is known, when such a session's bridges and
   * overhead cables are not checked.
   */
  airHeight?: number;
  /** The room kept above an air height under a bridge or an overhead cable, metres (`vessel.airMargin`). */
  airMargin: number;
}

export function planningDefaults(
  d: Pick<RouteServiceDeps, "config" | "vessel" | "airHeight">
): PlanningDefaults {
  const c = d.config;
  const vessel = d.vessel();
  // As `vesselFor` takes it: the vessel's, and with no vessel the one configured or in Signal K.
  const airHeight = vessel ? vessel.airHeight : d.airHeight?.();
  return {
    speed: c.routeCheck.speed,
    xteLimit: c.routeCheck.xteLimit,
    probability: c.routeCheck.probability,
    planningBuffer: hullBuffer(vessel ?? FALLBACK_HULL),
    airMargin: c.dynamics.airMargin,
    ...(vessel && { draft: vessel.draft }),
    ...(airHeight !== undefined && { airHeight })
  };
}
