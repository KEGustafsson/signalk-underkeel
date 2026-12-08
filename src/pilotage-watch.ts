import type { ServerAPI } from "@signalk/server-api";
import type { LookaheadOptions, Sample } from "./engine/lookahead";
import { freshValue } from "./engine/lookahead";
import { NOTIFY_REFRESH_MS } from "./engine/notify";
import { roomOfSteps } from "./engine/room";
import type { Steps } from "./engine/route-check";
import type { PilotageVerdict, WatchedLeg } from "./engine/pilotage-watch";
import { legAt, pilotageVerdict } from "./engine/pilotage-watch";
import type { LonLat } from "./foundation/geo";
import { PATHS } from "./foundation/state";
import type { IntegrityResult } from "./model/integrity";
import type { Clock } from "./clock";
import type { Monitor } from "./monitor";
import { monotonic } from "./foundation/time";
import { ChangeNotifier } from "./notifications";
import type { ChartIndex } from "./spatial/chart-index";
import { FALLBACK_HULL, hullBuffer } from "./model/vessel";

/**
 * The active route's legs, read through the Signal K course API (`navigation.course.activeRoute`)
 * and the route resource it names, each leg's room found on the chart index in use the first
 * time the boat is on it (`engine/pilotage-watch.ts`). Any active route is watched, planned by
 * the route planner or drawn by hand: the room is the chart's, not the planner's.
 */

type App = Pick<ServerAPI, "getSelfPath" | "resourcesApi">;

/** The route id an `href` such as `/resources/routes/<id>` names. */
export function routeIdOf(href: unknown): string | undefined {
  if (typeof href !== "string") {
    return undefined;
  }
  const m = /\/resources\/routes\/([^/?#]+)$/.exec(href);
  if (!m) {
    return undefined;
  }
  try {
    return decodeURIComponent(m[1] as string);
  } catch {
    return undefined;
  }
}

/** The coordinates of a route resource, or none when it holds no line. */
export function routeCoordinates(resource: unknown): LonLat[] | undefined {
  const g = (resource as { feature?: { geometry?: { type?: unknown; coordinates?: unknown } } })
    ?.feature?.geometry;
  if (g?.type !== "LineString" || !Array.isArray(g.coordinates)) {
    return undefined;
  }
  const c = g.coordinates.filter(
    (p): p is LonLat =>
      Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
  );
  return c.length >= 2 ? c.map((p) => [p[0], p[1]] as LonLat) : undefined;
}

/** The `href` of the active route, from the course API's value as the self model holds it. */
function activeHref(app: App): string | undefined {
  const node = app.getSelfPath("navigation.course.activeRoute") as
    { value?: { href?: unknown }; href?: unknown } | null | undefined;
  const href = node?.value?.href ?? node?.href;
  return typeof href === "string" ? href : undefined;
}

/** How long after a failed load the active route is asked for again, ms. */
export const ROUTE_RETRY_MS = 30_000;

/**
 * How long, ms, one tick goes on reading a leg's room: no corridor read starts after it, and one
 * under way ends first. A leg swept all through takes about seven corridor reads per kilometre,
 * so a long one is measured over several ticks.
 */
export const MEASURE_MS = 20;

export class PilotageWatch {
  private href?: string;
  /** Counts the loads started: only the latest one's answer is taken. */
  private generation = 0;
  /** When the active route is asked for again after its load failed, monotonic ms. */
  private retryAt?: number;
  private legs: (WatchedLeg & { measured: boolean })[] = [];
  private index?: ChartIndex;
  private hull?: number;
  /** The room being measured, of leg `leg`, carried from one tick to the next. */
  private measuring?: { leg: number; steps: Steps<number | undefined> };

  /**
   * @param measureMs how long one `check` goes on reading a room, ms (MEASURE_MS); 0 reads one
   *   corridor piece a check
   */
  constructor(
    private readonly app: App,
    private readonly onError: (message: string) => void = () => undefined,
    private readonly measureMs = MEASURE_MS
  ) {}

  /** Whether the room of the leg the boat is on is still being measured, so `check` has no verdict. */
  get pending(): boolean {
    return this.measuring !== undefined;
  }

  /**
   * The verdict at `position` on the active route, for the live buffer `need` (undefined when
   * the fix cannot be trusted), the room measured past `hull`, the hull's half-beam, up to
   * `least`, the look-ahead's least position buffer; none when no route is active, the boat is
   * off it, or the leg it is on is not swept water narrower than `least` past the hull, and none
   * while that leg's room is being measured (`pending`). `mono` (monotonic ms) spaces out the
   * retries of a failed route load.
   */
  check(
    index: ChartIndex | undefined,
    position: LonLat | undefined,
    need: number | undefined,
    c: { least: number; hull: number },
    mono = monotonic()
  ): PilotageVerdict | undefined {
    this.follow(mono);
    if (!index || !position || this.legs.length === 0) {
      this.measuring = undefined;
      return undefined;
    }
    if (index !== this.index || c.hull !== this.hull) {
      // Another chart index or hull: every room is measured again.
      this.index = index;
      this.hull = c.hull;
      this.legs = this.legs.map((l) => ({ from: l.from, to: l.to, measured: false }));
      this.measuring = undefined;
    }
    const least = c.least;
    const on = this.legOn(position);
    if (!on) {
      return undefined;
    }
    const [i, leg] = on;
    if (!leg.measured && least > 0 && !this.measured(i, leg, index, c.hull, least)) {
      return undefined;
    }
    return leg.room === undefined || leg.room >= least
      ? undefined
      : pilotageVerdict(i, leg.room, need);
  }

  /**
   * The leg the boat is on at `position` and its number. A measure of any other leg, left behind
   * when the boat moved on, is dropped, whether this leg is measured or not: `pending` is true
   * only while this leg's room is measured.
   */
  private legOn(position: LonLat): [number, WatchedLeg & { measured: boolean }] | undefined {
    const i = legAt(position, this.legs);
    const leg = i === undefined ? undefined : this.legs[i];
    if (this.measuring?.leg !== i || !leg) {
      this.measuring = undefined;
    }
    return i === undefined || !leg ? undefined : [i, leg];
  }

  /**
   * Measures leg i's room from where the last check left it, reading no further corridor piece
   * once `measureMs` has passed; true once it is measured.
   */
  private measured(
    i: number,
    leg: WatchedLeg & { measured: boolean },
    index: ChartIndex,
    hull: number,
    least: number
  ): boolean {
    this.measuring ??= { leg: i, steps: roomOfSteps(index, [leg.from, leg.to], hull, [0, least]) };
    const until = monotonic() + this.measureMs;
    for (;;) {
      const r = this.measuring.steps.next();
      if (r.done) {
        this.measuring = undefined;
        leg.measured = true;
        if (r.value !== undefined) {
          leg.room = r.value;
        }
        return true;
      }
      if (monotonic() >= until) {
        return false;
      }
    }
  }

  /**
   * Loads the active route's legs when the course API names another one, or ROUTE_RETRY_MS after
   * its load failed.
   */
  private follow(now: number): void {
    const href = activeHref(this.app);
    if (href === this.href && (this.retryAt === undefined || now < this.retryAt)) {
      return;
    }
    this.href = href;
    this.retryAt = undefined;
    this.legs = [];
    this.measuring = undefined;
    const generation = ++this.generation;
    const id = routeIdOf(href);
    if (id === undefined) {
      return;
    }
    this.app.resourcesApi
      .getResource("routes", id)
      .then((r) => {
        const c = generation === this.generation ? routeCoordinates(r) : undefined;
        if (c) {
          this.legs = c.slice(1).map((to, k) => ({ from: c[k] as LonLat, to, measured: false }));
        }
      })
      .catch((err: unknown) => {
        if (generation === this.generation) {
          this.retryAt = now + ROUTE_RETRY_MS;
          this.onError(`active route ${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
  }
}

/** What the pilotage service reads after each of the monitor's ticks. */
export interface PilotageTick {
  integrity?: IntegrityResult;
  index?: ChartIndex;
  position?: Sample<LonLat>;
  /** The hull's half-beam, metres (`model/vessel.ts`, `hullBuffer`). */
  hull: number;
  /** Wall time, the position's age is taken at. */
  now: number;
  /** Monotonic time, retries and notification repeats are spaced on. */
  mono: number;
}

/**
 * The live fix held to the active route's swept legs, after each of the monitor's ticks, on the
 * position and integrity check of that tick: the pilotage notification follows the leg the boat
 * is on (`engine/pilotage-watch.ts`). A plan never reads the fix; this is the one place it counts.
 */
export class PilotageService {
  readonly watch: PilotageWatch;
  private readonly notifier: ChangeNotifier;

  /** @param measureMs as `PilotageWatch` takes it */
  constructor(
    app: App & Pick<ServerAPI, "handleMessage">,
    pluginId: string,
    private readonly lookahead: () => LookaheadOptions,
    onError: (message: string) => void,
    measureMs = MEASURE_MS
  ) {
    this.watch = new PilotageWatch(app, onError, measureMs);
    this.notifier = new ChangeNotifier(app, pluginId);
  }

  /** Runs after each of `monitor`'s ticks, on the index `index` gives. */
  attach(
    monitor: Monitor,
    index: () => ChartIndex | undefined,
    clock: Pick<Clock, "now" | "monotonic">
  ): void {
    monitor.afterTick = () => {
      this.tick({
        integrity: monitor.integrityResult,
        index: index(),
        position: monitor.nav.position,
        hull: hullBuffer(monitor.vessel() ?? FALLBACK_HULL),
        now: clock.now(),
        mono: clock.monotonic()
      });
    };
  }

  tick(t: PilotageTick): void {
    const l = this.lookahead();
    const p = t.position;
    const fresh = freshValue(p, t.now, l.staleAfter * 1000);
    // A failing integrity check leaves no buffer the fix can be trusted to.
    const need = t.integrity?.ok ? l.kp * t.integrity.sigmaPos : undefined;
    const v = this.watch.check(
      t.index,
      fresh,
      need,
      { least: l.positionBuffer, hull: t.hull },
      t.mono
    );
    if (!v) {
      // While a leg's room is measured the notification stays as it was, for a tick or two.
      if (!this.watch.pending) {
        this.notifier.clear(PATHS.pilotage, "Pilotage: no swept leg of the active route here");
      }
      return;
    }
    const warn = v.state === "warn";
    // Sent at once when the state, the leg or whether the fix is trusted changes; the numbers in
    // the message, which change with every fix, at most every NOTIFY_REFRESH_MS.
    const key = `${v.state}|${v.data.leg}|${v.data.need === null ? "untrusted" : "fix"}`;
    this.notifier.send(
      PATHS.pilotage,
      { state: v.state, method: warn ? ["visual", "sound"] : [], message: v.message, data: v.data },
      { key, refreshMs: NOTIFY_REFRESH_MS, now: t.mono }
    );
  }

  /** Clears the notification: the plugin stops. */
  stop(): void {
    this.notifier.clear(PATHS.pilotage, "UKC monitoring stopped");
  }
}
