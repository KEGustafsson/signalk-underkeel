import type { LegStatus, RouteCheckInput } from "./route-check";

/** What a checked leg says beside its status and flags. */

/**
 * A leg's reason when it is checked for an air height over water whose depths come from data
 * not for navigation (plan §4.11, decision 2026-12-03): Open Data Charts and the Traficom WFS
 * chart bridges and overhead cables only where their sources do, so a leg passing none may still
 * pass under one. The leg is unverified already; this says that its air height is too, without a
 * flag a planner would read as closed water.
 */
export const OVERHEAD_ADVISORY_REASON =
  "air height checked only against the bridges and overhead cables these charts show, which may not be all there are";

/** The reason of a leg unverified for what lies across dredged water (`DEPTH_UNKNOWN`). */
export const DEPTH_UNKNOWN_REASON =
  "an obstruction crosses the dredged water here, and the chart does not state its depth";

/** What a leg's status and flags alone do not say, as its reason. */
export function legReason(
  input: RouteCheckInput,
  status: LegStatus,
  flags: readonly string[]
): { reason?: string } {
  const overhead = input.vessel.airHeight !== undefined && flags.includes("NOT_FOR_NAVIGATION");
  const why = [
    ...(status === "unverified" && flags.includes("DEPTH_UNKNOWN") ? [DEPTH_UNKNOWN_REASON] : []),
    ...(overhead ? [OVERHEAD_ADVISORY_REASON] : [])
  ];
  return why.length === 0 ? {} : { reason: why.join("; ") };
}
