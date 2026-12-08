import type { Bbox } from "./ingest/wfs";
import { levelPlanOf } from "./model/level-plan";
import type { Admitted, PlanningApiV1 } from "./planning-api";
import { admitted } from "./planning-api";
import type { ApiSnapshot, SessionDescribed } from "./request-thread-protocol";
import { describe } from "./request-thread-protocol";
import { RESUMED } from "./request-queue";
import { abortedHost } from "./request-thread";
import type { RouteServiceDeps } from "./route-service";
import { routeCheck } from "./route-service";

/**
 * `PlanningApiV1.offload` (feature "offload", plan §6): a planner's function run in the request
 * thread with a planning API whose sessions run there. The planner's search, the box and leg
 * queries it makes and the rasters it reads all leave the server's thread; admission, the
 * request queue and planning boxes stay on it. A route check the job asks is this service's:
 * admitted and queued on the server's thread, its work done in the request thread. A session
 * of the job runs on the index in use when its turn in the queue comes, not the one of its
 * admission: the thread opens an index by its file, and a file replaced during the wait is
 * not to be opened.
 */

const NOT_HERE = (error: string) => ({ ok: false, status: 501, error }) as const;
const NO_PLAN = "the water-level source cannot be handed to the request thread";

/** The session `a` was admitted with, as values; undefined when its water levels have no plan. */
function sessionAsValues(a: Admitted): SessionDescribed | undefined {
  const d = describe(a.input, a.deps.now());
  return d && { ...d, params: a.params, tracks: a.deps.ownTracks?.() ?? [] };
}

/**
 * `offload` over what `deps` gives: the same index, levels and queue as `session` and
 * `routeCheck` over them. `api` is what the job's planning API answers without work.
 */
export function offloadOver(
  deps: () => RouteServiceDeps,
  api: () => ApiSnapshot
): NonNullable<PlanningApiV1["offload"]> {
  return (job, signal) => {
    // Before anything else: an aborted request is answered 503 whether or not a thread is to
    // be had, and its function is never called.
    if (signal.aborted) {
      return Promise.resolve(abortedHost(signal));
    }
    const d = deps();
    const thread = d.thread?.();
    if (!thread) {
      return Promise.resolve(NOT_HERE("no request thread to run the job in"));
    }
    // Asked before anything runs, so a job is never left half done on a level it cannot take.
    if (!levelPlanOf(d.waterLevel) || (d.highWater && !levelPlanOf(d.highWater))) {
      return Promise.resolve(NOT_HERE(NO_PLAN));
    }
    // Once one of its sessions had a turn, the job's later ones wait in a share of their own.
    let resumed = false;
    return thread.host(
      job,
      {
        snapshot: api,
        session: (params, s, run) => {
          const hand = (a: Admitted): Promise<void> => {
            resumed = true;
            const desc = sessionAsValues(a);
            if (!desc) {
              throw new Error(NO_PLAN);
            }
            // The session's work is in the request thread: a query need not wait for it.
            return a.away(run(a.index, desc));
          };
          return admitted(deps, params, s, hand, true, resumed ? RESUMED : undefined);
        },
        routeCheck: (body, s) => routeCheck(body, deps(), s)
      },
      signal
    );
  };
}

/** What the planning API over `deps` answers without work, with `coverage` as its index's box. */
export function snapshotOf(
  base: Pick<PlanningApiV1, "provider" | "features" | "unavailable" | "defaults">,
  coverage: () => Bbox | undefined
): () => ApiSnapshot {
  return () => ({
    provider: base.provider,
    features: [...base.features],
    unavailable: base.unavailable(),
    coverage: coverage(),
    defaults: base.defaults()
  });
}
