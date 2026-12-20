import type { PluginConfig } from "./config";
import type { LonLat } from "./foundation/geo";
import { haversine, project } from "./foundation/geo";
import type { CellInfo } from "./ingest/cells";
import type { DatumUse } from "./ingest/datum";
import { datumUses, sharedDatum } from "./ingest/datum";
import type { FetchLike } from "./model/fmi";
import { FmiProvider } from "./model/fmi";
import { areaPoints, pointKey, regionProvider } from "./model/fmi-area";
import { IntervalLevels } from "./model/interval-levels";
import type { LevelSource } from "./model/level-over";
import { highestOver, lowestOver } from "./model/level-over";
import type { LevelPlan } from "./model/level-plan";
import type { AreaLevels } from "./model/level-regimes";
import type { S104Ask, S104Client } from "./model/s104";
import { S104_LATTICE, S104_REACH_METRES, S104Provider } from "./model/s104";
import type { WaterLevel } from "./model/uncertainty";
import type { ProviderHealth, WaterLevelProvider } from "./model/water-level";
import { ageOf, monotonic } from "./foundation/time";
import {
  heldBack,
  lowerLevel,
  manualProvider,
  resolveWaterLevel,
  SignalKTideProvider,
  STALE_AFTER_MS
} from "./model/water-level";
import type { S104Outcome } from "./s104-change-due";
import { S104ChangeDue, usable } from "./s104-change-due";
import { onS104Change, S104Busy, s104Client, s104Refusal, S104Replaced } from "./s104-offer";
import type { ChartIndex } from "./spatial/chart-index";

/**
 * The configured water-level source for the plugin: which Signal K paths it
 * needs, when FMI refetches, and the level for now or over an interval.
 */

/** FMI is re-fetched when the vessel is this far from the forecast point. */
const FMI_REFETCH_METRES = 10000;
/** A failed or moved-triggered FMI fetch is retried no sooner than this. */
const FMI_RETRY_MS = 60000;
/**
 * The forecast is refetched, and a failed refetch retried, once it is this
 * close to stale, whatever the interval, so a 30-minute interval or one
 * failed request never lets it go stale.
 */
const FMI_REFRESH_BEFORE_STALE_MS = 5 * 60 * 1000;

/** The vessel's S-104 point is asked again once the vessel is this far from it. */
const S104_REFETCH_METRES = S104_REACH_METRES / 2;
/** How far before and after now an S-104 series is asked for. */
const S104_BEFORE_MS = 3600 * 1000;
const S104_AHEAD_MS = 48 * 3600 * 1000;

/** Forecast points kept between plans; the one asked longest ago goes first. */
const MAX_AREA_FORECASTS = 96;

export const STOPPED_PLAN =
  "the water-level source was stopped or changed since the plan was prepared; prepare it again";

/** [west, south, east, north], degrees. */
type Region = readonly [number, number, number, number];

/** The levels of one planned region (`WaterLevelService.area`). */
export interface RegionLevels {
  /** The lowest level over [start, end] anywhere in the region at `at`, on the datums of `cells`. */
  over(start: number, end: number, at: number, cells?: readonly CellInfo[]): WaterLevel;
  /** The highest level over [start, end] anywhere in the region, each cell datum on its own. */
  highest(start: number, end: number, at: number, cells?: readonly CellInfo[]): WaterLevel;
  /** `over` ("low") or `highest` ("high") as a plan (`WaterLevelService.plan`). */
  plan(pick: "low" | "high", cells?: readonly CellInfo[]): LevelPlan | undefined;
}

export const TIDE_PATHS = [
  "environment.tide.heightNow",
  "environment.tide.heightLow",
  "environment.tide.timeLow",
  "environment.tide.heightHigh",
  "environment.tide.timeHigh"
] as const;

/** What `GET /status` reports about the water level. */
export interface WaterLevelStatus {
  source: PluginConfig["waterLevel"]["source"];
  applied: WaterLevel;
  health?: ProviderHealth;
  datums: DatumUse[];
}

function createProvider(config: PluginConfig, fetch: FetchLike): WaterLevelProvider | undefined {
  const w = config.waterLevel;
  switch (w.source) {
    case "manual":
      return manualProvider(w.height, w.sigma);
    case "signalk-tide":
      return new SignalKTideProvider(w.sigma);
    case "fmi":
      return new FmiProvider(fetch);
    case "s104":
      return new S104Provider(w.s104Sigma);
    case "none":
      return undefined;
  }
}

export class WaterLevelService {
  private readonly provider: WaterLevelProvider | undefined;
  private readonly fetch: FetchLike;
  private datums: DatumUse[];
  private readonly mapped = new WeakMap<readonly CellInfo[], DatumUse[]>();
  /** The level over an interval, found once while the source's data stands. */
  private readonly intervals = new IntervalLevels();
  private lastFetch = -Infinity;
  /** FMI forecasts at the points planned regions were asked at, by `pointKey`, oldest asked first. */
  private readonly areas = new Map<string, { source: FmiProvider; asked: number }>();
  /** After `stop` no region asks a forecast. */
  private stopped = false;
  /**
   * Why the system clock is not to be trusted now (`ClockCheck.off`); while it gives a reason, a
   * timed source's levels are held back for it (`heldBack`).
   */
  clockOff?: () => string | undefined;
  /** The S-104 client, or why there is none (`s104-offer.ts`); replaced in tests. */
  s104: () => S104Client | string = s104Client;
  /** The vessel's S-104 ask in flight, if any. */
  private s104Asking?: Promise<void>;
  /** The vessel's ask for a change alone in flight (`idle`), which a due one does not wait for. */
  private s104Idle?: Promise<void>;
  /** Follows the changes of the S-104 levels (`s104-offer.ts`); replaced in tests. */
  s104Changes: (listener: () => void) => () => void = onS104Change;
  /** Stops following them; set once the vessel's level is first asked. */
  private s104Unwatch?: () => void;
  /** When the vessel's level is due again because the S-104 levels changed. */
  private readonly s104Change = new S104ChangeDue(FMI_RETRY_MS);

  /** `mono` times fetch and retry intervals: a clock that never steps. */
  constructor(
    private readonly config: PluginConfig,
    index: ChartIndex | undefined,
    fetch: FetchLike,
    private readonly mono: () => number = monotonic
  ) {
    this.fetch = fetch;
    this.provider = createProvider(config, fetch);
    this.datums = index ? datumUses(index.catalogue.cells, config.waterLevel.datums) : [];
  }

  /** Re-maps the cells' vertical datums after the index changes. */
  setIndex(index: ChartIndex): void {
    this.datums = datumUses(index.catalogue.cells, this.config.waterLevel.datums);
  }

  /** Signal K paths the source reads. */
  paths(): readonly string[] {
    return this.provider instanceof SignalKTideProvider ? TIDE_PATHS : [];
  }

  /** Feeds a Signal K value; returns whether the source used it. */
  record(path: string, value: unknown, at: number): boolean {
    return this.provider instanceof SignalKTideProvider && this.provider.record(path, value, at);
  }

  /**
   * Starts an FMI fetch when one is due, the forecast is near stale or the vessel left its area.
   * The interval since the last fetch is on the monotonic clock; the forecast's age on the wall
   * clock, where one dated after `now` is stale (`ageOf`).
   */
  refresh(position: LonLat | undefined, now: number): void {
    const p = this.provider;
    if (p instanceof S104Provider && position) {
      this.refreshS104(p, position, now);
      return;
    }
    if (!(p instanceof FmiProvider) || !position) {
      return;
    }
    const at = p.forecastPosition();
    const moved = at === undefined || haversine(at, position) > FMI_REFETCH_METRES;
    const age = ageOf(p.health().lastUpdate ?? -Infinity, now);
    const ageing = age >= STALE_AFTER_MS - FMI_REFRESH_BEFORE_STALE_MS;
    const mono = this.mono();
    const since = mono - this.lastFetch;
    if (
      since >= this.config.waterLevel.updateInterval * 1000 ||
      ((moved || ageing) && since >= FMI_RETRY_MS)
    ) {
      this.lastFetch = mono;
      void p.update(position, now);
    }
  }

  /**
   * Asks the S-104 level at the vessel when it is due, as FMI is (`refresh`): on the interval,
   * when the vessel is half the level's reach from where it was asked, or when the answer is near
   * stale. Once the levels changed it is also asked `S104_CHANGE_MIN_MS` after the last ask
   * settled (`S104ChangeDue`), alone (`idle`): on a free offer only, giving way to any ask that
   * comes to wait, and never in place of a due ask, which goes ahead of it. One due ask and one
   * for a change at a time here; and the client makes one call at a time on an offer, shared
   * with planned regions: an ask waits up to 15 s for the call running there, and a call that
   * never settles stops counting 5 minutes after it began, on the monotonic clock
   * (`ASK_ABANDON_MS`).
   */
  private refreshS104(p: S104Provider, position: LonLat, now: number): void {
    if (this.stopped) {
      return;
    }
    this.s104Unwatch ??= this.s104Changes(() => {
      this.s104Change.mark();
    });
    if (this.s104Asking) {
      return;
    }
    const moved = this.s104Change.moved(p.position(), position, S104_REFETCH_METRES);
    const age = this.s104Change.age(p.health(now).lastUpdate ?? -Infinity, now);
    const ageing = age >= STALE_AFTER_MS - FMI_REFRESH_BEFORE_STALE_MS;
    const mono = this.mono();
    const since = mono - this.lastFetch;
    const due =
      since >= this.config.waterLevel.updateInterval * 1000 ||
      ((moved || ageing) && since >= FMI_RETRY_MS);
    // A due ask does not wait for a change's: that one gives way to it on the offer.
    // A change's is spaced from when the last ask settled: it may have waited for its call.
    if (due || (!this.s104Idle && this.s104Change.ready(mono))) {
      this.askVessel(p, position, now, due, mono);
    }
  }

  /**
   * Asks the vessel's level. One `due` goes before the planned regions waiting and sets the
   * clock of the interval, the move and the age. One for a change alone is `idle`: it calls only
   * on a free offer with no ask waiting, and gives way to an ask that comes to wait, so it costs a
   * planned region no wait; and it leaves that clock, so it puts off no refresh the vessel's move
   * or the answer's age makes due, answered or not.
   */
  private askVessel(
    p: S104Provider,
    position: LonLat,
    now: number,
    due: boolean,
    mono: number
  ): void {
    if (due) {
      this.lastFetch = mono;
    }
    const ended = this.s104Change.begin(due, position);
    // The charts' datum is read again as the answer is taken: the charts may change meanwhile.
    const charts = (): number | undefined => sharedDatum(this.datums);
    const ask = { first: due, idle: !due, datum: charts() };
    const asking = this.askS104([p], [position], now, ask, charts).then((outcome) => {
      // Judged at the time the answer taken came (its `lastUpdate`), not at the time it was asked.
      const { ok, lastUpdate } = p.health(p.health(now).lastUpdate ?? now);
      // An answer that leaves no level the charts can use when it came (a point refused, a
      // forecast too old then, a gap then, or a level on another datum than theirs, as they are
      // now) leaves a change it took due, asked again as after a failed one, where the vessel is
      // then.
      const level = ok ? p.levelAt(position, lastUpdate ?? now) : undefined;
      const left = outcome === "answered" && !usable(level, charts());
      ended(left ? "failed" : outcome, this.mono(), lastUpdate);
      this[due ? "s104Asking" : "s104Idle"] = undefined;
    });
    this[due ? "s104Asking" : "s104Idle"] = asking;
  }

  /**
   * Asks the S-104 levels at `points` in one request and gives each provider its point's part.
   * With no client, or a failed ask, each provider keeps serving what it held and says why; a
   * point the answer refuses is no longer served it, which stays only as the fallback's floor
   * (`S104Provider.take`), as is one the charts' datum when it comes (`charts`) cannot use in
   * place of the level held. Resolves how the ask ended (`S104Outcome`); an `idle` ask the offer
   * was busy for leaves the providers untouched. Never rejects.
   */
  private async askS104(
    providers: readonly S104Provider[],
    points: readonly LonLat[],
    now: number,
    ask: S104Ask = {},
    charts = (): number | undefined => ask.datum
  ): Promise<S104Outcome> {
    const client = this.s104();
    if (typeof client === "string") {
      providers.forEach((p) => p.fail(client));
      return "failed";
    }
    try {
      const answer = await client(points, now - S104_BEFORE_MS, now + S104_AHEAD_MS, ask);
      if (this.stopped) {
        return "failed";
      }
      // Its offer may be replaced between the client's last check and here.
      const dropped = client.dropped?.();
      if (dropped !== undefined) {
        throw s104Refusal(dropped);
      }
      const datum = charts();
      const take = (p: S104Provider, i: number): void =>
        p.take(answer.points[i] ?? "no answer for the point", answer, datum);
      providers.forEach(take);
      return "answered";
    } catch (e: unknown) {
      if (e instanceof S104Busy) {
        return "busy";
      }
      const message = e instanceof Error ? e.message : String(e);
      providers.forEach((p) => p.fail(`S-104 request failed: ${message}`));
      return e instanceof S104Replaced ? "replaced" : "failed";
    }
  }

  /** The provider levels are read from: a timed one held back while the clock is off. */
  private live(): WaterLevelProvider | undefined {
    return this.provider && this.held(this.provider);
  }

  private held(p: WaterLevelProvider): WaterLevelProvider {
    const off = p.timed ? this.clockOff?.() : undefined;
    return off === undefined ? p : heldBack(p, off);
  }

  stop(): void {
    if (this.provider instanceof FmiProvider) {
      this.provider.abort();
    }
    for (const a of this.areas.values()) {
      a.source.abort();
    }
    this.areas.clear();
    this.s104Unwatch?.();
    this.s104Unwatch = undefined;
    this.stopped = true;
  }

  /**
   * The levels of `region` itself, for a plan over it (plan §4.5): a planned route takes the
   * level of the water it crosses, not the vessel's. With FMI, its forecast is asked at the
   * points of `areaPoints(region)`, those held and fresh not again, and the region's level is
   * the lowest of them for depth and the highest for clearances, at every position. Only points
   * FMI refused (it has no forecast there) are left out: a point it did not answer, or whose
   * forecast is stale, keeps the region on the fallback, marked, never on the other points'
   * level. With no point left, or a region too large to ask, the level is the fallback at chart
   * datum, marked, never the vessel's. Resolves once the forecasts are in,
   * each within the request's timeout. Undefined for a source whose level does not depend on
   * position: its levels serve the region as they are.
   */
  async area(
    region: Region,
    now: number,
    signal?: AbortSignal,
    cells?: readonly CellInfo[]
  ): Promise<RegionLevels | undefined> {
    if (this.provider instanceof S104Provider) {
      return this.regionLevels(...(await this.s104Region(region, now, signal, cells)));
    }
    if (!(this.provider instanceof FmiProvider)) {
      return undefined;
    }
    const points = areaPoints(region);
    const sources = points === undefined || this.stopped ? [] : await this.forecastsAt(points, now);
    const held = sources.filter((s) => !s.refused());
    const why =
      points === undefined
        ? "the planned region is too large for the water-level forecast"
        : "FMI has no sea-level forecast for the planned region";
    return this.regionLevels(regionProvider(held, "low", why), regionProvider(held, "high", why));
  }

  /**
   * The S-104 region providers of `region`: its lattice's points (`S104_LATTICE`) asked in one
   * request, each its own source. Unlike FMI no point is left out: a point with no S-104 level
   * leaves the region with none, so it falls back, marked, with the point's reason.
   */
  private async s104Region(
    region: Region,
    now: number,
    signal?: AbortSignal,
    cells?: readonly CellInfo[]
  ): Promise<[WaterLevelProvider, WaterLevelProvider]> {
    const points = areaPoints(region, S104_LATTICE.rowDeg, S104_LATTICE.maxPoints);
    const sources = (points ?? []).map(() => new S104Provider(this.config.waterLevel.s104Sigma));
    const ask = {
      signal,
      datum: sharedDatum(this.usesOf(cells)),
      // The region's level is taken at every position in it, up to a cell's corner.
      nodeMax: S104_REACH_METRES - S104_LATTICE.radiusMetres
    };
    // Ended only because another offer took over, not refused: the one that did is asked once.
    for (let tries = 0; points && tries < 2 && !this.stopped; tries++) {
      if ((await this.askS104(sources, points, now, ask)) !== "replaced") {
        break;
      }
    }
    const why =
      points === undefined
        ? "the planned region is too large for the S-104 water level"
        : "no S-104 water level for the planned region";
    return [
      regionProvider(sources, "low", why, "s104", "datum"),
      regionProvider(sources, "high", why, "s104", "datum")
    ];
  }

  /**
   * A plan prepared before this service stopped (its source changed, or the plugin restarted)
   * reads no more of the levels it took: the source in use now may be another, so they are held
   * back and the plan is on the fallback, marked, until it is prepared again.
   */
  private regionLevels(low: WaterLevelProvider, high: WaterLevelProvider): RegionLevels {
    const intervals = new IntervalLevels();
    const uses = (cells?: readonly CellInfo[]): DatumUse[] => this.usesOf(cells);
    const live = (p: WaterLevelProvider): WaterLevelProvider =>
      this.stopped ? heldBack(p, STOPPED_PLAN) : this.held(p);
    return {
      over: (start, end, at, cells) =>
        intervals.lowest(live(low), uses(cells), undefined, start, end, at),
      highest: (start, end, at, cells) =>
        intervals.highest(live(high), uses(cells), undefined, start, end, at),
      plan(pick, cells) {
        const state = live(pick === "low" ? low : high).state?.();
        return state && { pick, provider: state, datums: uses(cells), positional: false };
      }
    };
  }

  /** The forecast sources at `points`, each fetched when it is new or due again. */
  private async forecastsAt(points: readonly LonLat[], now: number): Promise<FmiProvider[]> {
    const due = this.config.waterLevel.updateInterval * 1000;
    const out: FmiProvider[] = [];
    const waits: Promise<void>[] = [];
    const asked: [FmiProvider, LonLat][] = [];
    for (const p of points) {
      const key = pointKey(p);
      const a = this.areas.get(key) ?? { source: new FmiProvider(this.fetch), asked: -Infinity };
      // Last asked, last out: the map keeps its order of insertion.
      this.areas.delete(key);
      this.areas.set(key, a);
      const age = ageOf(a.source.health().lastUpdate ?? -Infinity, now);
      const mono = this.mono();
      if (age >= due && mono - a.asked >= FMI_RETRY_MS) {
        a.asked = mono;
        void a.source.update(p, now);
        asked.push([a.source, p]);
      }
      // A request another plan started is waited for as this one's is.
      const pending = a.source.pending();
      if (pending) {
        waits.push(pending);
      }
      out.push(a.source);
    }
    for (const key of this.areas.keys()) {
      if (this.areas.size <= MAX_AREA_FORECASTS) {
        break;
      }
      this.areas.get(key)?.source.abort();
      this.areas.delete(key);
    }
    await Promise.all(waits);
    // A request FMI did not answer is made once more: the first one after a start can time out
    // while the server is busy, and the region would be at chart datum until the next is due.
    await Promise.all(asked.filter(([s]) => s.unanswered()).map(([s, p]) => s.update(p, now)));
    return out;
  }

  /** The level the engine applies now. */
  now(position: LonLat | undefined, now: number): WaterLevel {
    return resolveWaterLevel(this.live(), this.datums, position, now, now);
  }

  /**
   * The lowest level over [start, end] (epoch ms) at any of `at`, for route checks
   * (`lowestOver`); with `area`, `at` is a convex ring and the level holds inside it too.
   */
  over(
    start: number,
    end: number,
    at: readonly LonLat[],
    now: number,
    area = false,
    cells?: readonly CellInfo[]
  ): WaterLevel {
    return lowestOver(this.source(), this.usesOf(cells), { start, end, at, now, area });
  }

  /**
   * The highest level over [start, end] at any of `at`, each cell datum on its own, for what
   * passes overhead (`highestOver`).
   */
  highest(
    start: number,
    end: number,
    at: readonly LonLat[],
    now: number,
    area = false,
    cells?: readonly CellInfo[]
  ): WaterLevel {
    return highestOver(this.source(), this.usesOf(cells), { start, end, at, now, area });
  }

  /**
   * `over` ("low") or `highest` ("high") as a plan another thread answers from
   * (`level-plan.ts`): the source's data as it is now. Undefined when the source cannot give
   * its data.
   */
  plan(pick: "low" | "high", cells?: readonly CellInfo[]): LevelPlan | undefined {
    const p = this.live();
    const state = p?.state?.();
    if (p && !state) {
      return undefined;
    }
    return {
      pick,
      ...(state && { provider: state }),
      datums: this.usesOf(cells),
      positional: true
    };
  }

  private source(): LevelSource {
    return { provider: this.live(), intervals: this.intervals };
  }

  private usesOf(cells: readonly CellInfo[] | undefined): DatumUse[] {
    return cells ? this.datumsOf(cells) : this.datums;
  }

  /** The datum uses of another index's cells (a planning box), mapped once per catalogue. */
  private datumsOf(cells: readonly CellInfo[]): DatumUse[] {
    let uses = this.mapped.get(cells);
    if (!uses) {
      uses = datumUses(cells, this.config.waterLevel.datums);
      this.mapped.set(cells, uses);
    }
    return uses;
  }

  /**
   * The levels over areas now (UKC tiles, `POST /query`). Within the
   * source's reach every position gets the same level; beyond it every
   * position gets the same fallback, so two resolutions describe the whole map.
   */
  regimes(now: number): AreaLevels {
    const reach = this.provider?.reach?.();
    const inside = this.now(reach?.centre, now);
    if (!reach || inside.degraded !== undefined) {
      // A degraded level inside is the provider's fallback, the same h and σ at every
      // position: FMI adds `degraded` only through it.
      return { inside };
    }
    // Any point past the reach gives the same fallback; this one goes the way route legs do.
    const out = this.now(project(reach.centre, 0, 2 * reach.metres), now);
    return { inside, beyond: { level: lowerLevel(inside, out), reach } };
  }

  status(position: LonLat | undefined, now: number): WaterLevelStatus {
    return {
      source: this.config.waterLevel.source,
      applied: this.now(position, now),
      health: this.live()?.health(now),
      datums: this.datums
    };
  }
}
