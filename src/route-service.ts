import type { ApiReply } from "./api/routes";
import type { OwnTrack } from "./livechart/tracks";
import {
  corridorBudgetError,
  parseRouteRequest,
  parseWindowOptions,
  routeResourceCoordinates,
  speedsFor,
  windowBudgetError
} from "./api/route-request";
import type { PluginConfig } from "./config";
import { departureWindow } from "./engine/departure-window";
import type { RouteCheckInput, RouteCheckResult } from "./engine/route-check";
import { checkRouteYielding } from "./engine/route-check";
import { explainOutsideBox } from "./engine/chart-box";
import type { NavWarningsServiceV1 } from "./nav-warnings";
import { navWarningsService, withNavWarnings } from "./nav-warnings";
import { DEFAULT_REPAIR, repairRoute } from "./engine/route-repair";
import type { LonLat } from "./foundation/geo";
import type { Bbox } from "./ingest/wfs";
import type { WaterLevel } from "./model/uncertainty";
import type { VesselModel } from "./model/vessel";
import { FALLBACK_HULL, hullBuffer } from "./model/vessel";
import type { RequestThread } from "./request-thread";
import type { Work } from "./request-thread-protocol";
import { describe } from "./request-thread-protocol";
import type { ChartIndex } from "./spatial/chart-index";
import type { CellInfo } from "./ingest/cells";
import type { Away, RouteQueue } from "./request-queue";
import { aborted } from "./request-queue";

export type { RouteQueue } from "./request-queue";
export { MAX_WAITING, RequestQueue } from "./request-queue";

/** `POST /route-check`, `/route-repair` and `/departure-window`: validation, then the work in a queue. */

export interface RouteServiceDeps {
  index: ChartIndex | undefined;
  indexReason: string | undefined;
  config: PluginConfig;
  vessel(): VesselModel | undefined;
  /** The configured or Signal K air height, also when the vessel has no draft to resolve. */
  airHeight?(): number | undefined;
  /**
   * Water level over an arrival interval (epoch ms) at the positions `at`; the lowest
   * applies. With `area`, `at` is a convex ring and the level holds inside it too.
   */
  waterLevel(start: number, end: number, at: readonly LonLat[], area?: boolean): WaterLevel;
  /**
   * `waterLevel` related to the vertical datums of `cells` rather than the index in use's: for
   * another index's queries (a planning box). Absent, `waterLevel` serves them too.
   */
  waterLevelFor?: (cells: readonly CellInfo[]) => RouteServiceDeps["waterLevel"];
  /** The boat's own passages, a planner's preference (`livechart/tracks.ts`). */
  ownTracks?(): readonly OwnTrack[];
  /** The highest water level over an interval, for clearances (`RouteCheckInput.highWater`). */
  highWater?: RouteServiceDeps["waterLevel"];
  /** `highWater` related to the vertical datums of `cells`, as `waterLevelFor`. */
  highWaterFor?: (cells: readonly CellInfo[]) => RouteServiceDeps["waterLevel"];
  /**
   * The lowest and the highest water level of `region` itself [west, south, east, north],
   * related to `cells`' datums (the index in use's without them), once the source holds them:
   * a planned route takes the level of the water it crosses, not the vessel's
   * (`WaterLevelService.area`). Undefined from a source whose level is the same everywhere.
   * With S-104, `signal` aborted, no request still waiting to be made is made; FMI's requests
   * are not stopped by it.
   */
  /**
   * The water-level service in use, as an identity: a plan that follows the source's own levels
   * stops following them once it is replaced (`planning-levels.ts`). Absent, plans follow
   * whatever source runs.
   */
  levelSource?: () => object | undefined;
  areaLevels?: (
    region: Bbox,
    cells?: readonly CellInfo[],
    signal?: AbortSignal
  ) => Promise<
    | { waterLevel: RouteServiceDeps["waterLevel"]; highWater: RouteServiceDeps["waterLevel"] }
    | undefined
  >;
  getRoute(id: string): Promise<unknown>;
  now(): number;
  queue: RouteQueue;
  /** The box the index in use was built in around the vessel; none for a whole index. */
  chartBox?: () => Bbox | undefined;
  /** The box saved with the index in use (`box.json`), known before the box service's. */
  indexBox?: () => Bbox | undefined;
  /**
   * The thread the queued work runs in, off the server's own (`request-thread.ts`). Absent, or
   * when it cannot take a job, the work runs on the server's thread.
   */
  thread?: () => RequestThread | undefined;
  /**
   * signalk-navwarnings' warnings service, looked up for each check, since that plugin can start
   * and stop at any time. Absent, it is looked up on `globalThis`.
   */
  navWarnings?: () => NavWarningsServiceV1 | undefined;
}

/**
 * The route lookup, given up when the request's signal aborts first. The provider gets no
 * signal, so its lookup runs on; only the request stops waiting for it.
 */
function lookup(deps: RouteServiceDeps, id: string, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    deps
      .getRoute(id)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

async function coordinatesOf(
  req: { coordinates?: LonLat[]; routeId?: string },
  deps: RouteServiceDeps,
  signal: AbortSignal
): Promise<LonLat[] | ApiReply> {
  if (req.coordinates) {
    return req.coordinates;
  }
  const id = req.routeId as string;
  if (signal.aborted) {
    return aborted(signal);
  }
  const resource = await lookup(deps, id, signal).catch(() => undefined);
  if (signal.aborted) {
    return aborted(signal);
  }
  const coords = routeResourceCoordinates(resource);
  return coords ?? { status: 404, body: { errors: [`route ${id} not found or has no geometry`] } };
}

/** The vessel, with a request's draft and air height in place of the configured ones. */
export function vesselFor(
  over: { draft?: number; airHeight?: number },
  deps: Pick<RouteServiceDeps, "vessel" | "airHeight">
): VesselModel | undefined {
  const current = deps.vessel();
  const air = over.airHeight === undefined ? {} : { airHeight: over.airHeight };
  if (over.draft === undefined) {
    return current && { ...current, ...air };
  }
  if (current) {
    return { ...current, draft: over.draft, ...air };
  }
  // No vessel without a draft, but the air height configured or in Signal K still holds.
  const own = deps.airHeight?.();
  return {
    draft: over.draft,
    ...FALLBACK_HULL,
    ...(own !== undefined && { airHeight: own }),
    ...air
  };
}

interface PreparedCheck {
  index: ChartIndex;
  /** The chart box when `index` was taken: what the check says of a leg outside is of this one. */
  box: Bbox | undefined;
  input: RouteCheckInput;
}

/** Validates the request and resolves route, vessel and speeds into a route-check input. */
async function prepare(
  body: unknown,
  deps: RouteServiceDeps,
  signal: AbortSignal
): Promise<PreparedCheck | ApiReply> {
  const parsed = parseRouteRequest(body, deps.now());
  if (!parsed.ok) {
    return { status: 400, body: { errors: parsed.errors } };
  }
  const { index } = deps;
  if (!index) {
    return { status: 503, body: { errors: [deps.indexReason ?? "no chart index loaded"] } };
  }
  // With the index, before a route is fetched: a box rebuilt meanwhile is not this index's.
  const box = deps.chartBox?.();
  const req = parsed.value;
  const coords = await coordinatesOf(req, deps, signal);
  if (!Array.isArray(coords)) {
    return coords;
  }
  const vessel = vesselFor(req, deps);
  if (!vessel) {
    return { status: 422, body: { errors: ["vessel draft not configured"] } };
  }
  const speeds = speedsFor(req.speed ?? deps.config.routeCheck.speed, coords.length - 1);
  if (typeof speeds === "string") {
    return { status: 400, body: { errors: [speeds] } };
  }
  const xteLimit = req.xteLimit ?? deps.config.routeCheck.xteLimit;
  const hull = hullBuffer(vessel);
  const budget = corridorBudgetError(coords, xteLimit + hull);
  if (budget) {
    return { status: 400, body: { errors: [budget] } };
  }
  return {
    index,
    box,
    input: {
      coordinates: coords,
      departure: req.departure ?? deps.now(),
      speeds,
      xteLimit,
      hullBuffer: hull,
      vessel,
      dynamics: deps.config.dynamics,
      waterLevel: deps.waterLevel,
      ...(deps.highWater && { highWater: deps.highWater }),
      // A planned wave height, never the sensor's: the route is sailed later and elsewhere.
      waveHeight: req.waveHeight ?? deps.config.routeCheck.waveHeight,
      probability: req.probability ?? deps.config.routeCheck.probability
    }
  };
}

const isReply = (v: unknown): v is ApiReply => typeof (v as ApiReply).status === "number";

/** For callers whose work no client can abandon. */
const NEVER = new AbortController().signal;

/**
 * Lets look-ahead ticks and other requests run between the steps of a long
 * request, and ends the request there once its signal aborts.
 */
export function pauseFor(signal: AbortSignal): () => Promise<void> {
  return () =>
    new Promise((resolve, reject) =>
      setImmediate(() => (signal.aborted ? reject(signal.reason) : resolve()))
    );
}

/**
 * `work` over the prepared check, done in the request thread: its value, a 503 when the thread
 * died doing it, or undefined when the work is to be done here (no thread, a water level it
 * cannot be given, an index it cannot open).
 */
async function inThread<T>(
  deps: RouteServiceDeps,
  p: PreparedCheck,
  work: Work,
  signal: AbortSignal,
  away: Away
): Promise<{ value: T } | ApiReply | undefined> {
  const thread = deps.thread?.();
  const desc = thread && describe(p.input, deps.now());
  const r = thread && desc && (await away(thread.run<T>(work, p.index, desc, signal)));
  if (!r) {
    return undefined;
  }
  return r.ok
    ? { value: r.value }
    : { status: 503, body: { errors: [r.error] }, headers: { "Retry-After": "2" } };
}

export async function routeCheck(
  body: unknown,
  deps: RouteServiceDeps,
  client: AbortSignal = NEVER
): Promise<ApiReply> {
  const scoped = AbortSignal.any([client, deps.queue.stopSignal]);
  const p = await prepare(body, deps, scoped);
  if (isReply(p)) {
    return p;
  }
  const halfWidth = p.input.xteLimit + p.input.hullBuffer;
  return deps.queue.run(scoped, async (signal, away) => {
    const off = await inThread<RouteCheckResult>(deps, p, { kind: "check" }, signal, away);
    if (off && isReply(off)) {
      return off;
    }
    const result =
      off?.value ?? (await checkRouteYielding(p.index, p.input, deps.now(), pauseFor(signal)));
    const explained = explainOutsideBox(result, p.box, halfWidth);
    const service = (deps.navWarnings ?? navWarningsService)();
    const body = await withNavWarnings(explained, halfWidth, service, pauseFor(signal));
    return { status: 200, body };
  });
}

type Repaired = Awaited<ReturnType<typeof repairRoute>>;

/** `POST /route-repair`: suggested waypoints for each failing or marginal leg. */
export async function routeRepair(
  body: unknown,
  deps: RouteServiceDeps,
  client: AbortSignal = NEVER
): Promise<ApiReply> {
  const scoped = AbortSignal.any([client, deps.queue.stopSignal]);
  const p = await prepare(body, deps, scoped);
  if (isReply(p)) {
    return p;
  }
  return deps.queue.run(scoped, async (signal, away) => {
    const checkedAt = new Date(deps.now()).toISOString();
    const off = await inThread<Repaired>(deps, p, { kind: "repair" }, signal, away);
    if (off && isReply(off)) {
      return off;
    }
    const { repairs, route } =
      off?.value ?? (await repairRoute(p.index, p.input, DEFAULT_REPAIR, pauseFor(signal)));
    return { status: 200, body: { checkedAt, repairs, route } };
  });
}

/** `POST /departure-window`: departures over the horizon in which every leg is ok. */
export async function departureWindowReply(
  body: unknown,
  deps: RouteServiceDeps,
  client: AbortSignal = NEVER
): Promise<ApiReply> {
  const scoped = AbortSignal.any([client, deps.queue.stopSignal]);
  const opts = parseWindowOptions(body);
  if (!opts.ok) {
    return { status: 400, body: { errors: opts.errors } };
  }
  const p = await prepare(body, deps, scoped);
  if (isReply(p)) {
    return p;
  }
  const budget = windowBudgetError(
    p.input.coordinates,
    opts.value,
    p.input.xteLimit + p.input.hullBuffer
  );
  if (budget) {
    return { status: 400, body: { errors: [budget] } };
  }
  const from = p.input.departure;
  const to = from + opts.value.horizon * 1000;
  const step = opts.value.step * 1000;
  return deps.queue.run(scoped, async (signal, away) => {
    const off = await inThread<unknown>(deps, p, { kind: "window", from, to, step }, signal, away);
    if (off && isReply(off)) {
      return off;
    }
    return {
      status: 200,
      body: off
        ? off.value
        : await departureWindow(p.index, p.input, from, to, step, pauseFor(signal))
    };
  });
}
