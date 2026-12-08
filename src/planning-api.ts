import type { ApiReply } from "./api/routes";
import type { RouteCheckInput } from "./engine/route-check";
import type { LonLat } from "./foundation/geo";
import type { CellInfo } from "./ingest/cells";
import type { Bbox } from "./ingest/wfs";
import type { HeldBox, PlanningBoxes } from "./planning-box";
import { carryAdjustments, holds, regionError } from "./planning-box";
import type { PlanningDefaults } from "./planning-defaults";
import { planningDefaults } from "./planning-defaults";
import { inRegion } from "./planning-levels";
import type { ChartObject } from "./planning-objects";
import type { Raster } from "./planning-raster";
import { offloadOver, snapshotOf } from "./planning-offload";
import { sessionFor } from "./planning-session";
import type { HostedJob } from "./request-thread-protocol";
import type { Away, QueueShare } from "./request-queue";
import type { RouteQueue, RouteServiceDeps } from "./route-service";
import { pauseFor, routeCheck, vesselFor } from "./route-service";
import type { ChartIndex } from "./spatial/chart-index";
import { hullBuffer } from "./model/vessel";
import type { SurveyResult } from "./planning-survey";
import { corridorError, surveyOver } from "./planning-survey";
import { growBbox } from "./spatial/build-box";
import { MAX_CHART_BUFFER } from "./spatial/chart-position";

/**
 * Planning API v1: the in-process interface signalk-route-planner searches against
 * (its docs/DEVELOPMENT-PLAN.md §2.1). Both plugins run in the Signal K server's Node
 * process; this one registers the object under `PLANNING_API` while it runs, so the
 * planner reads this index, water level and vessel instead of building its own.
 */

export const PLANNING_API = Symbol.for("signalk-underkeel.planning");

import { paramsError } from "./planning-params";

export { paramsError } from "./planning-params";
export type { ChartObject } from "./planning-objects";
export type { Raster } from "./planning-raster";

export type Status = "ok" | "marginal" | "fail" | "unverified";

export interface Verdict {
  status: Status;
  risk: number;
  flags: string[];
  worst?: LonLat;
}

export interface Window {
  start: number;
  end: number;
}

export interface SessionParams {
  /** Epoch ms. */
  departure: number;
  /** End of the window the verdicts hold for, epoch ms. */
  until: number;
  /** m/s. */
  speed: number;
  xteLimit?: number;
  probability?: number;
  draft?: number;
  /** Air height, metres, in place of the vessel's: bridges and overhead cables are held to it. */
  airHeight?: number;
  /** Significant wave height to allow for, metres; absent, the configured planned value. */
  waveHeight?: number;
}

export interface Session {
  /** Corridor half-width: xteLimit + the hull's half-beam, metres. */
  readonly halfWidth: number;
  /**
   * Every point of the box with halfWidth around it, at the lowest level in the window. A window
   * that is not finite, ends before it starts or reaches outside departure..until throws
   * RangeError, in `segment` too.
   */
  box(sw: LonLat, ne: LonLat, window?: Window): Verdict;
  /**
   * The leg a → b, checked as /route-check checks a leg, over the window. A leg whose
   * corridor (length plus both ends, times twice halfWidth) is over 25 km² throws RangeError.
   */
  segment(a: LonLat, b: LonLat, window?: Window): Verdict;
  /** The chart objects whose bounds meet the box sw–ne, in this session's index. */
  objects(sw: LonLat, ne: LonLat): ChartObject[];
  /** The zoom of the raster's cells: the pyramid's deepest (feature "raster"). */
  readonly rasterZoom: number;
  /**
   * The raster of a block of cells at `rasterZoom`, its north-west cell tile (x0, y0)
   * (`planning-raster.ts`): each cell's status over the session's window, for a planner to
   * test legs against without asking for each one's corridor. Throws RangeError for a block
   * that is empty, over MAX_RASTER_CELLS or off the tile grid.
   */
  raster(x0: number, y0: number, cols: number, rows: number): Raster;
  /** Work done so far, in work units (src/engine/work.ts). */
  work(): number;
  /** Yields to the event loop; rejects once the request is aborted. */
  pause(): Promise<void>;
}

/**
 * A session's value, or why there is none. A refusal for a busy queue carries `retryAfter`, the
 * seconds after which to ask again, as the REST services' `Retry-After` header does.
 */
export type SessionResult<T> =
  { ok: true; value: T } | { ok: false; status: number; error: string; retryAfter?: number };

/**
 * An index prepared for a region (`prepare`): the chart box around the vessel when it covers
 * the region, the whole index when there is no box, else a planning box built for it.
 */
export interface Prepared {
  /** The box the index was built in [west, south, east, north]; undefined for a whole index. */
  readonly coverage: Bbox | undefined;
  /** `session` over this index. */
  session<T>(
    params: SessionParams,
    signal: AbortSignal,
    job: (s: Session) => Promise<T>
  ): Promise<SessionResult<T>>;
  /** `routeCheck` over this index. */
  routeCheck(body: unknown, signal: AbortSignal): Promise<ApiReply>;
  /** Frees a planning box early; its sessions then answer 503. Nothing for the other kinds. */
  release(): void;
  /** `offload` over this index: the job's API has this index's sessions and route check. */
  offload?<T>(job: HostedJob, signal: AbortSignal): Promise<SessionResult<T>>;
}

export type { HostedJob } from "./request-thread-protocol";
export type { Host } from "./request-thread-runtime";
export type { Survey } from "./survey";
export type { SurveyResult } from "./planning-survey";

export type PrepareResult =
  { ok: true; value: Prepared } | { ok: false; status: number; error: string };

/** What this provider adds to version 1, for a planner to test before it calls it. */
export const FEATURES = [
  "prepare",
  "corridor",
  "survey",
  "objects",
  "raster",
  "held",
  "offload"
] as const;

export interface PlanningApiV1 {
  readonly version: 1;
  /** The underkeel release serving it. */
  readonly provider: string;
  /** Additions to version 1 this provider serves (`FEATURES`); a planner tests it before use. */
  readonly features: readonly string[];
  /** Why planning cannot run now; undefined when the index is ready. */
  unavailable(): string | undefined;
  /**
   * The box the index covers [west, south, east, north]; undefined for a whole index. The box
   * saved with the index while the chart box service has reported none, as `prepare` takes it.
   */
  coverage(): [number, number, number, number] | undefined;
  /**
   * The route check's settings, and of the vessel what a session without its own is checked
   * with: its `draft`, and its `airHeight` with the `airMargin` kept above it
   * (`planning-defaults.ts`).
   */
  defaults(): PlanningDefaults;
  /**
   * Runs `job` with the index, in the request queue route checks run in. `job` holds the
   * queue's turn until it settles: a session or route check it awaits waits for that turn.
   * In a hosted job (`offload`) the turn is given back when the hosted function settles, too.
   */
  session<T>(
    params: SessionParams,
    signal: AbortSignal,
    job: (s: Session) => Promise<T>
  ): Promise<SessionResult<T>>;
  /** The `/route-check` service: same body, same reply. */
  routeCheck(body: unknown, signal: AbortSignal): Promise<ApiReply>;
  /**
   * An index whose queries are judged on the charts wherever a box's or leg's corridor lies in
   * `region` [west, south, east, north]: the index in use when it covers the region, else a
   * planning box built for it (`planning-box.ts`). A build can take minutes; it runs behind the
   * chart box around the vessel. 400 for a bad region, 413 for one too large to build on this
   * machine, 503 when no index or build is to be had.
   *
   * With `corridor` (feature "corridor"), boxes within `region` it is cut into, no two
   * overlapping: an index whose queries are judged on the charts where their corridor lies in
   * the boxes. A planning box built for them holds their Traficom WFS depths alone, its memory
   * going with their area, and past them reads no coverage; S-57 cells in use are built across
   * its whole box. An index already held that covers every box (the index in use, or a planning
   * box built for a region) is given instead, and judges on the charts across all it holds.
   *
   * With `how.held` (feature "held"), no build is started: the index in use, the planning box
   * held or the one saved on disk when it serves the region, else 404. A planner plans on what
   * is there first, and asks for a build only when that does not serve.
   */
  prepare(
    region: Bbox,
    signal: AbortSignal,
    corridor?: readonly Bbox[],
    how?: { held?: boolean }
  ): Promise<PrepareResult>;
  /**
   * The depth survey of `region` (feature "survey", `survey.ts`): cells about `cellMetres` on a
   * side, or coarser, each the deepest and the shallowest charted depth touching it. Made tile by tile in the
   * build process, so it may cover far more than a planning box. It is for choosing a
   * corridor, never a verdict. 400 for a bad request, 413 too large, 501 without a source it
   * can survey, 503 when it fails.
   */
  survey?(region: Bbox, cellMetres: number, signal: AbortSignal): Promise<SurveyResult>;
  /**
   * Runs a function of the caller's in underkeel's request thread, off the server's own
   * (feature "offload", `request-thread.ts`): `job.module` is required there and its export
   * `job.name` ("default" when absent) called with `({ api, signal }, job.args)`; what it
   * resolves to is the value, copied back. `api` is this API as the thread serves it: `session`
   * is admitted and queued on the server's thread as ever and its job runs in the thread, on the
   * index, the water levels and the living chart's soundings as they stood when its turn came
   * (the index in use then, where a session on the server's thread keeps its admission's);
   * `routeCheck` is this service; `prepare` and `survey` are not there. A session or route check
   * asked from within a session's job there is refused with 409, where on the server's thread
   * it waits for the turn the session holds. One asked there under a signal aborted already
   * answers 503 before its parameters or body are looked at (on the server's thread a bad
   * request is refused first); one asked after the job has ended is refused with 503. A job
   * whose request is aborted before the thread takes it is not called. Arguments and value
   * are structured-cloned, so neither holds a function; a session's parameters or a route
   * check's body that cannot be cloned is refused there with 400, where on the server's thread
   * what cannot be cloned in it is not looked at. A value that cannot be cloned answers 500.
   *
   * 501 when the job cannot run there and nothing ran: the caller runs it itself. That is one
   * of three cases: no request thread (turned off, its file missing, or left off after it died
   * three times in a row), a water-level source that cannot be handed over, or a job that
   * cannot be copied to the thread. 503 when the request was aborted or the thread died, 500
   * with the function's own error when it throws: neither says the caller is to run it.
   *
   * Aborting is cooperative, as on the server's thread: the answer comes when the function
   * settles, so one that awaits neither `signal` nor a session's `pause()` keeps the answer,
   * and its session the queue's turn, until then. The function awaits its sessions: one it
   * leaves running gives its turn back when the function settles and ends at its next pause.
   */
  offload?<T>(job: HostedJob, signal: AbortSignal): Promise<SessionResult<T>>;
}

export { MAX_BOX_KM2 } from "./planning-session";

export { greatCircleBulge, grownBox } from "./planning-geometry";

function inputFor(deps: RouteServiceDeps, p: SessionParams): RouteCheckInput | string {
  const vessel = vesselFor(p, deps);
  if (!vessel) {
    return "vessel draft not configured";
  }
  return {
    coordinates: [],
    departure: p.departure,
    speeds: [p.speed],
    xteLimit: p.xteLimit ?? deps.config.routeCheck.xteLimit,
    hullBuffer: hullBuffer(vessel),
    vessel,
    dynamics: deps.config.dynamics,
    waterLevel: deps.waterLevel,
    ...(deps.highWater && { highWater: deps.highWater }),
    // A planned wave height, never the sensor's: the route is sailed later and elsewhere.
    waveHeight: p.waveHeight ?? deps.config.routeCheck.waveHeight,
    probability: p.probability ?? deps.config.routeCheck.probability
  };
}

/** What a session runs with once its turn in the queue comes. */
export interface Admitted {
  deps: RouteServiceDeps;
  index: ChartIndex;
  input: RouteCheckInput;
  params: SessionParams;
  /** Aborts when the caller's signal does or the plugin stops. */
  signal: AbortSignal;
  /** Marks work awaited in the request thread, which the server's thread need not wait for. */
  away: Away;
}

type Refused = Extract<SessionResult<never>, { ok: false }>;

/** The index and the input a session of `p` runs with over `d`, or why it has none. */
function ready(d: RouteServiceDeps, p: SessionParams): Pick<Admitted, "index" | "input"> | Refused {
  if (!d.index) {
    return { ok: false, status: 503, error: d.indexReason ?? "no chart index loaded" };
  }
  const bad = paramsError(
    p,
    p.probability ?? d.config.routeCheck.probability,
    p.xteLimit ?? d.config.routeCheck.xteLimit
  );
  if (bad) {
    return { ok: false, status: 400, error: bad };
  }
  const input = inputFor(d, p);
  if (typeof input === "string") {
    return { ok: false, status: 422, error: input };
  }
  return { index: d.index, input };
}

/**
 * Admits a session over what `deps` gives now and runs `run` at its turn in the request queue:
 * 503 without an index, 400 for bad parameters, 422 without a draft. `run` gets the index and
 * the values checked at admission; with `atTurn`, those `deps` gives when the turn comes,
 * checked again, so a session that waited runs on the index in use then. `share` is the
 * queue's share it waits in, in place of the caller's own.
 */
export async function admitted<T>(
  deps: () => RouteServiceDeps,
  params: SessionParams,
  signal: AbortSignal,
  run: (a: Admitted) => Promise<T>,
  atTurn = false,
  share?: QueueShare
): Promise<SessionResult<T>> {
  const d = deps();
  // One copy at admission: the job, after its wait in the queue, uses the values checked.
  const p = { ...params };
  const first = ready(d, p);
  if ("ok" in first) {
    return first;
  }
  const scoped = AbortSignal.any([signal, d.queue.stopSignal]);
  let value: { v: T } | undefined;
  const reply = await d.queue.run(
    scoped,
    async (s, away) => {
      const now = atTurn ? deps() : d;
      const at = atTurn ? ready(now, p) : first;
      if ("ok" in at) {
        return { status: at.status, body: { errors: [at.error] } };
      }
      value = { v: await run({ deps: now, ...at, params: p, signal: s, away }) };
      return { status: 200, body: null };
    },
    share
  );
  if (value && reply.status === 200) {
    return { ok: true, value: value.v };
  }
  const retry = Number(reply.headers?.["Retry-After"]);
  return Number.isFinite(retry)
    ? { ok: false, status: reply.status, error: errorOf(reply), retryAfter: retry }
    : { ok: false, status: reply.status, error: errorOf(reply) };
}

/** `session` over the index `deps` gives at admission. */
function sessionOver(deps: () => RouteServiceDeps): PlanningApiV1["session"] {
  return (params, signal, job) =>
    admitted(deps, params, signal, (a) =>
      job(sessionFor(a.deps, a.index, a.input, a.params, pauseFor(a.signal)))
    );
}

/** `box` less the band inside its edge where a query still reads past it. */
const inside = (box: Bbox): Bbox => growBbox(box, -MAX_CHART_BUFFER / 1000);

/** Whether the chart box `box` judges every query in `region` on the charts. */
const boxHolds = (box: Bbox, region: Bbox): boolean => {
  const b = inside(box);
  return b[0] < b[2] && b[1] < b[3] && holds(b, region);
};

/** The box the index in use was built in: the box service's, else the one saved with it. */
const boxOf = (d: RouteServiceDeps): Bbox | undefined => d.chartBox?.() ?? d.indexBox?.();

const OFF_REGION = "the chart box around the vessel no longer covers the region; prepare it again";

/**
 * The route services over the index in use, while it still covers `region`. `on` is what the
 * region was prepared on: the index, and the box it was built in, none for a whole index.
 * While that index is in use it serves the region whatever box is named: the box service
 * names a new box while the index built in it is not yet in use. Once another index is in
 * use, its box must hold the region, also when a whole index was prepared. The index is held
 * weakly: a region kept after its index was replaced does not keep that index in memory.
 */
function onIndexInUse(
  deps: () => RouteServiceDeps,
  region: Bbox,
  on: { index: WeakRef<ChartIndex>; box: Bbox | undefined }
) {
  return (): RouteServiceDeps => {
    const d = deps();
    if (d.index !== undefined && d.index === on.index.deref()) {
      return d;
    }
    const now = boxOf(d);
    const held = now === undefined ? on.box === undefined : boxHolds(now, region);
    return held ? d : { ...d, index: undefined, indexReason: OFF_REGION };
  };
}

const refused = (error: string): ApiReply => ({ status: 503, body: { errors: [error] } });

/**
 * The route services over the planning box `held`. Each queued job, at its turn and before it
 * reads anything, takes the living chart's adjustments as they are then (invariant 5) and is
 * counted on `held`, so a new planning build waits for it before it replaces the files; a job
 * whose turn comes after the box was released is refused. Water levels relate to the planning
 * box's own cells' datums.
 */
function onPlanningBox(deps: () => RouteServiceDeps, held: HeldBox, boxes: PlanningBoxes) {
  return (): RouteServiceDeps => {
    const d = deps();
    if (!held.live) {
      return { ...d, index: undefined, indexReason: RELEASED };
    }
    boxes.touch(held);
    const cells = held.index.catalogue.cells;
    const queue: RouteQueue = {
      get stopSignal() {
        return d.queue.stopSignal;
      },
      run: (signal, job, share) =>
        d.queue.run(
          signal,
          async (s, away) => {
            const main = deps().index;
            if (!held.begin()) {
              return refused(RELEASED);
            }
            try {
              if (!main) {
                return refused(deps().indexReason ?? "no chart index loaded");
              }
              if (!carryAdjustments(main, held.index)) {
                return refused(
                  "the living chart's soundings cannot be carried to the planning box"
                );
              }
              return await job(s, away);
            } finally {
              held.end();
            }
          },
          share
        )
    };
    return {
      ...d,
      index: held.index,
      chartBox: () => held.bbox,
      waterLevel: d.waterLevelFor?.(cells) ?? d.waterLevel,
      ...(d.highWater && { highWater: d.highWaterFor?.(cells) ?? d.highWater }),
      queue
    };
  };
}

const RELEASED = "the planning box was released; prepare it again";
const ABORTED = { ok: false, status: 503, error: "planning box request aborted" } as const;
const noop = (): void => undefined;

/**
 * `over` prepared for `region`, held to the region's own water levels (`inRegion`); refused,
 * and its handle released, when the request was aborted while they were fetched: the box
 * itself goes only when no other prepared handle holds it.
 */
async function preparedIn(
  base: PlanningApiV1,
  over: () => RouteServiceDeps,
  region: Bbox,
  box: { cells?: readonly CellInfo[]; coverage: Bbox | undefined; release: () => void },
  signal: AbortSignal
): Promise<PrepareResult> {
  const levelled = await inRegion(over, region, box.cells);
  if (signal.aborted) {
    box.release();
    return ABORTED;
  }
  return { ok: true, value: preparedOver(base, levelled, box.coverage, box.release) };
}

function preparedOver(
  base: PlanningApiV1,
  deps: () => RouteServiceDeps,
  coverage: Bbox | undefined,
  release: () => void
): Prepared {
  return {
    coverage,
    session: sessionOver(deps),
    routeCheck: (body, signal) => routeCheck(body, deps(), signal),
    release,
    offload: offloadOver(
      deps,
      snapshotOf(base, () => coverage)
    )
  };
}

/** `PlanningApiV1.prepare` of `api`, over what `deps` and `boxes` give. */
function prepareOver(
  api: PlanningApiV1,
  deps: () => RouteServiceDeps,
  boxes: () => PlanningBoxes | undefined
): PlanningApiV1["prepare"] {
  return async (region, signal, corridor, how) => {
    const bad =
      regionError(region) ?? (corridor === undefined ? undefined : corridorError(region, corridor));
    if (bad) {
      return { ok: false, status: 400, error: bad };
    }
    if (signal.aborted) {
      return ABORTED;
    }
    const r: Bbox = [region[0], region[1], region[2], region[3]];
    const d = deps();
    if (!d.index) {
      return { ok: false, status: 503, error: d.indexReason ?? "no chart index loaded" };
    }
    const box = boxOf(d);
    if (box === undefined || boxHolds(box, r)) {
      const whole = { coverage: box, release: noop };
      const on = { index: new WeakRef(d.index), box };
      return preparedIn(api, onIndexInUse(deps, r, on), r, whole, signal);
    }
    const b = boxes();
    if (!b) {
      return {
        ok: false,
        status: 503,
        error:
          "the region lies outside the chart box around the vessel, and no planning box can be built"
      };
    }
    const parts = corridor?.map((p): Bbox => [p[0], p[1], p[2], p[3]]);
    const got =
      how?.held === true
        ? await b.heldFor(r, signal, parts)
        : await b.prepare(r, signal, undefined, parts);
    if (!got.ok) {
      return got;
    }
    const { held } = got;
    const last = held.claim();
    const release = (): void => {
      if (last() && b.current() === held) {
        b.release();
      }
    };
    const built = { cells: held.index.catalogue.cells, coverage: held.bbox, release };
    return preparedIn(api, onPlanningBox(deps, held, b), r, built, signal);
  };
}

export function planningApi(
  deps: () => RouteServiceDeps,
  provider: string,
  boxes: () => PlanningBoxes | undefined = () => undefined
): PlanningApiV1 {
  const api: PlanningApiV1 = {
    version: 1,
    provider,
    features: FEATURES,
    unavailable: () => {
      const d = deps();
      return d.index ? undefined : (d.indexReason ?? "no chart index loaded");
    },
    coverage: () => boxOf(deps()),
    defaults: () => planningDefaults(deps()),
    session: sessionOver(deps),
    routeCheck: (body, signal) => routeCheck(body, deps(), signal),
    survey: surveyOver(boxes),
    offload: (job, signal) =>
      offloadOver(
        deps,
        snapshotOf(api, () => api.coverage())
      )(job, signal),
    prepare: (...args) => prepareOver(api, deps, boxes)(...args)
  };
  return api;
}

function errorOf(reply: ApiReply): string {
  const errors = (reply.body as { errors?: unknown } | null)?.errors;
  return Array.isArray(errors) && typeof errors[0] === "string" ? errors[0] : "planning failed";
}

type Registry = Record<symbol, PlanningApiV1 | undefined>;

/** Publishes `api` under PLANNING_API; the returned function removes it if it is still ours. */
export function registerPlanningApi(api: PlanningApiV1): () => void {
  const g = globalThis as unknown as Registry;
  g[PLANNING_API] = api;
  return () => {
    if (g[PLANNING_API] === api) {
      delete g[PLANNING_API];
    }
  };
}
