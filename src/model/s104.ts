import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { ageOf } from "../foundation/time";
import type { TimeReader } from "./s104-read";
import { finiteNumber, lonLatOf, oversized, record, stated, timeOf, timeReader } from "./s104-read";
import type { LevelReach, LevelSample, ProviderHealth, WaterLevelProvider } from "./water-level";

export { S104_MAX_TIMES } from "./s104-read";

/**
 * IHO S-104 water level (plan §4.5, decision 2026-12-17): the level and its time series at a
 * point, from a plugin that serves S-104 in-process. The level is above an S-100 vertical datum,
 * whose codes are S-57's VERDAT codes (3 mean sea level, 12 MLLW, 23 LAT), and is applied only to
 * cells on that same datum (`water-level.ts`, `reference: "datum"`): a level on mean sea level
 * added to depths on LAT would claim metres of water that are not there.
 *
 * This module holds and answers from data; the offer it comes from is followed elsewhere
 * (`s104-offer.ts`), so the 1 Hz loop never waits on another plugin.
 */

/** S-100 dataDynamicity of a forecast (a hydrodynamic model run). */
export const DYNAMICITY_FORECAST = 5;
/** S-100 dataDynamicity of an astronomical prediction: the tide alone, no surge. */
export const DYNAMICITY_PREDICTION = 2;

/**
 * σ when the source states none, metres: a forecast grows with the hours since it was issued; an
 * astronomical prediction leaves out the weather's part of the level, so it is never better than
 * 0.3 m. Not yet calibrated against gauges (plan §4.5 follow-up).
 */
export const S104_SIGMA = {
  forecast: 0.15,
  perLeadHour: 0.02,
  prediction: 0.3,
  /**
   * Added in quadrature when the source serves its level on another datum than its own, through
   * a separation grid (`via`): the grid's own error, which no datum here has been checked for
   * against gauges yet.
   */
  datumConversion: 0.1,
  /** A level with a σ beyond this says next to nothing about the water. */
  max: 1
} as const;

/**
 * A level asked for one point answers this far from it. Tide levels change over short distances
 * in estuaries and narrows, so this is a third of FMI's 30 km; the vessel's point is asked again
 * once it is half this far away.
 */
export const S104_REACH_METRES = 10000;

/**
 * The farthest the grid node a point's level is read at (`node`) may be from the point: the
 * level is served only within `S104_REACH_METRES` of the node, so a point whose node is farther
 * than half the reach would lose its level before the vessel is asked for again.
 */
export const S104_NODE_MAX_METRES = S104_REACH_METRES / 2;

/** A forecast issued longer ago than this is stale, however recently it was asked for. */
export const MAX_FORECAST_AGE_MS = 36 * 3600 * 1000;

/** What a source says of itself. */
export interface S104SourceInfo {
  id: string;
  /** S-100 dataDynamicity: 5 forecast, 2 astronomical prediction; others are taken as forecasts. */
  dataDynamicity: number;
  /** S-100 vertical datum code the heights are above; undefined when it states none. */
  datum: number | undefined;
  /** The source's own 1σ of a height, metres, when it states one. */
  uncertainty?: number;
  /** The separation grid the level is served through onto `datum`, when it is converted. */
  via?: { toDatum: string; grid: string };
}

/** One point's series: [epoch ms, metres above `source.datum`, null for no value]. */
export interface S104Series {
  at: LonLat;
  /** Metres from `at` to the grid node the heights are read at; 0 when the answer names none. */
  nodeOff: number;
  source: S104SourceInfo;
  values: [number, number | null][];
}

/** One answer for the points asked, in their order: a series, or why the point has none. */
export interface S104Answer {
  fetchedAt: number;
  /** When the forecast was issued, epoch ms; undefined when the answer does not say. */
  issued?: number;
  /** Changes whenever the data behind the answer does. */
  etag?: string;
  points: (S104Series | string)[];
}

/**
 * How one ask is made: none once `signal` aborts; `first` marks the vessel's own ask, which goes
 * before a planned region's waiting; `datum` is the S-100 vertical datum code the charts in use
 * are on, asked for when the offer takes it, so the level comes on the datum it can be applied to.
 */
export interface S104Ask {
  signal?: AbortSignal;
  first?: boolean;
  /**
   * Call only if the offer is free now and no ask waits, and give the call up for an ask that
   * comes to wait for it (`S104Busy`), so it costs a planned region or the vessel's due ask none of
   * its wait until it is given up on. Given up on (timed out, or stopped), it gives way no more: it
   * holds the offer, as any call, until it settles or is abandoned, and an ask that comes then may
   * spend its wait on it and fall back, marked. Only an offer that takes a `signal` can be told to
   * stop such a call; another is not asked this way.
   */
  idle?: boolean;
  datum?: number;
  /** The farthest a point's grid node may be from it; `S104_NODE_MAX_METRES` when unset. */
  nodeMax?: number;
}

/** Asks the levels at `points` over [start, end] (epoch ms). */
export type S104Client = ((
  points: readonly LonLat[],
  start: number,
  end: number,
  ask?: S104Ask
) => Promise<S104Answer>) & {
  /**
   * Why an answer the client gave may no longer be taken, if so: its offer was replaced, or
   * stopped being followed, after the answer came.
   */
  readonly dropped?: () => string | undefined;
};

/**
 * How far the place an answer states for a point may be from the point asked: a provider may
 * answer from its nearest grid node. A series is kept at the point asked, so this comes out of
 * the reach's margin (`S104_LATTICE`: 8 km of 10).
 */
export const S104_AT_TOLERANCE_METRES = 1000;

/**
 * Metres from the point asked to the grid node its heights are read at, or why the level cannot
 * be used: a node that is not a place, or one beyond `max`.
 */
function nodeOff(node: unknown, at: LonLat, max: number): number | string {
  if (node === undefined || node === null) {
    return 0;
  }
  const place = lonLatOf(node);
  if (!place) {
    return "the S-104 answer gives the point a grid node that is not [lon, lat]";
  }
  const off = haversine(place, at);
  return off > max
    ? `the S-104 level for the point is read at a grid node ${Math.round(off)} m from it, over ${max} m`
    : off;
}

function placeContradicts(stated: unknown, at: LonLat): string | undefined {
  if (stated === undefined || stated === null) {
    return undefined;
  }
  const place = lonLatOf(stated);
  if (!place) {
    return "the S-104 answer gives the point a place that is not [lon, lat]";
  }
  const off = haversine(place, at);
  return off > S104_AT_TOLERANCE_METRES
    ? `the S-104 answer is for a place ${Math.round(off)} m from the point asked`
    : undefined;
}

/**
 * The separation grid a source's level is served through, undefined when it states none, null
 * when it states one that cannot be read: a conversion may still have been made, so its σ is not
 * left out.
 */
function viaOf(v: unknown): S104SourceInfo["via"] | null {
  if (!stated(v)) {
    return undefined;
  }
  const via = record(v);
  return via && typeof via.toDatum === "string" && typeof via.grid === "string"
    ? { toDatum: via.toDatum, grid: via.grid }
    : null;
}

/**
 * What a source says of itself, or why it cannot be read: a stated uncertainty or
 * dataDynamicity that is not a number of its kind is no reason to take the default, which may
 * claim a smaller σ than the source meant.
 */
function sourceOf(s: Record<string, unknown>, id: string): S104SourceInfo | string {
  const datum = finiteNumber(s.s100VerticalDatum);
  const uncertainty = finiteNumber(s.uncertainty);
  const dynamicity = finiteNumber(s.dataDynamicity);
  if (stated(s.uncertainty) && !(uncertainty !== undefined && uncertainty >= 0)) {
    return `the S-104 answer states an uncertainty of source ${id} that is not a length`;
  }
  if (stated(s.dataDynamicity) && !(dynamicity !== undefined && Number.isInteger(dynamicity))) {
    return `the S-104 answer states a dataDynamicity of source ${id} that is not a code`;
  }
  const via = viaOf(s.via);
  if (via === null) {
    return `the S-104 answer states a datum conversion of source ${id} that cannot be read`;
  }
  return {
    id,
    dataDynamicity: dynamicity ?? DYNAMICITY_FORECAST,
    datum: datum !== undefined && Number.isInteger(datum) ? datum : undefined,
    ...(uncertainty !== undefined && { uncertainty }),
    ...(via && { via })
  };
}

/**
 * The sources an answer describes, by id: each one's description, or why its points have no
 * level. A source described twice has no one datum to trust.
 */
function sourcesOf(list: readonly unknown[]): Map<string, S104SourceInfo | string> {
  const out = new Map<string, S104SourceInfo | string>();
  for (const v of list) {
    const s = record(v);
    if (s && typeof s.id === "string") {
      const id = s.id;
      out.set(
        id,
        out.has(id) ? `the S-104 answer describes source ${id} more than once` : sourceOf(s, id)
      );
    }
  }
  return out;
}

/** A point's values in time order; only a point that has some counts its times (`TimeReader`). */
function valuesOf(
  times: unknown,
  heights: unknown,
  time: TimeReader
): [number, number | null][] | undefined {
  if (!Array.isArray(times) || !Array.isArray(heights) || times.length !== heights.length) {
    return undefined;
  }
  // Every slot, a hole included: `some` skips holes, and a hole is no height.
  for (let i = 0; i < heights.length; i++) {
    const h: unknown = heights[i];
    if (h !== null && finiteNumber(h) === undefined) {
      return undefined;
    }
  }
  const out: [number, number | null][] = [];
  for (let i = 0; i < times.length; i++) {
    const t = time.parse(times[i]);
    if (t === undefined) {
      return undefined;
    }
    out.push([t, heights[i] as number | null]);
  }
  out.sort((a, b) => a[0] - b[0]);
  // Two values at one time leave the level there undecided, a gap's included.
  if (out.some((v, i) => i > 0 && v[0] === (out[i - 1] as [number, number | null])[0])) {
    return undefined;
  }
  time.count(out.map((v) => v[0]));
  return out;
}

/**
 * The answer `raw` of another plugin to the points `asked`, checked: it is that plugin's data, so
 * anything that does not have the shape asked for is no level, never a guess. A string says why
 * the whole answer is unusable. It is read on the server's thread, so its size is bounded before
 * its content is read: a source per point at most, `S104_MAX_TIMES` times per point, a time at most
 * 40 characters, each distinct time string read once, a few spellings per instant at most, and no
 * more than `S104_MAX_TIMES` distinct instants over the points that have values.
 */
export function parseS104Answer(
  raw: unknown,
  asked: readonly LonLat[],
  fetchedAt: number,
  nodeMax: number = S104_NODE_MAX_METRES
): S104Answer | string {
  const a = record(raw);
  if (!a || !Array.isArray(a.points) || !Array.isArray(a.sources)) {
    return "the S-104 answer has no points and sources";
  }
  if (a.points.length !== asked.length) {
    return `the S-104 answer has ${a.points.length} points for ${asked.length} asked`;
  }
  const large = oversized(a.sources, a.points, asked.length);
  if (large) {
    return large;
  }
  const issued = timeOf(a.issued);
  if (stated(a.issued) && issued === undefined) {
    return "the S-104 answer's issue time is not a time";
  }
  const time = timeReader();
  const sources = sourcesOf(a.sources);
  const points = a.points.map((p, i): S104Series | string => {
    const o = record(p);
    const id = o?.source;
    if (!o || id === null || id === undefined) {
      return "no S-104 source covers the point";
    }
    const misplaced = placeContradicts(o.at, asked[i] as LonLat);
    if (misplaced) {
      return misplaced;
    }
    const off = nodeOff(o.node, asked[i] as LonLat, nodeMax);
    if (typeof off === "string") {
      return off;
    }
    const source = typeof id === "string" ? sources.get(id) : undefined;
    if (typeof source === "string") {
      return source;
    }
    if (!source) {
      return `the S-104 answer names source ${String(id)} without describing it`;
    }
    const values = valuesOf(o.times, o.heights, time);
    if (!values) {
      return `the S-104 series of source ${source.id} does not pair one height with each time`;
    }
    return { at: asked[i] as LonLat, nodeOff: off, source, values };
  });
  if (time.over !== undefined) {
    return time.over;
  }
  return {
    fetchedAt,
    ...(issued !== undefined && { issued }),
    ...(typeof a.etag === "string" && { etag: a.etag }),
    points
  };
}

/**
 * The time the series is lowest at, over all its values: linear between them, it is lowest at
 * one. `none` when it has no value.
 */
function lowestAt(values: readonly [number, number | null][], none: number): number {
  let best: [number, number] | undefined;
  for (const [t, h] of values) {
    if (h !== null && (best === undefined || h < best[1])) {
      best = [t, h];
    }
  }
  return best?.[0] ?? none;
}

/** The value at `t`, linear between two values; undefined outside them or next to a gap. */
function interpolate(values: readonly [number, number | null][], t: number): number | undefined {
  let lo = 0;
  let hi = values.length - 1;
  const first = values[lo];
  const last = values[hi];
  if (!first || !last || t < first[0] || t > last[0]) {
    return undefined;
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((values[mid] as [number, number | null])[0] <= t) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const [t0, h0] = values[lo] as [number, number | null];
  const [t1, h1] = values[hi] as [number, number | null];
  if (t === t0 && h0 !== null) {
    return h0;
  }
  if (t === t1 && h1 !== null) {
    return h1;
  }
  if (h0 === null || h1 === null || t1 === t0) {
    return undefined;
  }
  // A weighted mean of the two, held between them against rounding: `h1 - h0` of heights near the
  // largest number is Infinity, and a level that is not finite is none.
  const f = (t - t0) / (t1 - t0);
  const h = Math.min(Math.max(h0 * (1 - f) + h1 * f, Math.min(h0, h1)), Math.max(h0, h1));
  return Number.isFinite(h) ? h : undefined;
}

/** What an `S104Provider` holds (`ProviderState`). */
export interface S104State {
  kind: "s104";
  minSigma: number;
  held?: { fetchedAt: number; issued?: number; series: S104Series };
  error?: string;
  /**
   * Why the latest answer refused the point, and the time the series held is read at for the
   * fallback's floor: that of its lowest level at any of its times.
   */
  refused?: { reason: string; at: number };
  fetches: number;
}

/**
 * The S-104 level at one point. `take` gives it the answer for its point; until one arrives, and
 * once the answer is over 30 minutes old (`STALE_AFTER_MS`), the engine falls back, marked.
 * `minSigma` is the least σ a level takes, raised in the settings, never lowered.
 */
export class S104Provider implements WaterLevelProvider {
  readonly id = "s104";
  readonly reference = "datum";
  readonly timed = true;
  private held?: S104State["held"];
  private error?: string;
  private refused?: S104State["refused"];
  private fetches = 0;

  constructor(private readonly minSigma: number = 0) {}

  static of(state: S104State): S104Provider {
    const p = new S104Provider(state.minSigma);
    p.held = state.held;
    p.error = state.error;
    p.refused = state.refused;
    p.fetches = state.fetches;
    return p;
  }

  /** The series held, shared, not copied: it is not written after it is set. */
  state(): S104State {
    return {
      kind: "s104",
      minSigma: this.minSigma,
      ...(this.held && { held: this.held }),
      ...(this.error !== undefined && { error: this.error }),
      ...(this.refused !== undefined && { refused: this.refused }),
      fetches: this.fetches
    };
  }

  /** Where the held series was asked for, if any. */
  position(): LonLat | undefined {
    return this.held?.series.at;
  }

  /**
   * Takes this point's part of `answer`: a series, or why there is none. A point the answer
   * refuses (no source covers it, or its part cannot be read) is no longer served the series held
   * before: the source's latest word is that it has no level there, so the level falls back,
   * marked, as a point FMI refuses does. The series stays as the fallback's floor
   * (`lastLevel`): its lowest level over all its times, any a look-ahead or a route check may have
   * been served, so a fallback is never above a level it served, on a falling tide or across a gap
   * too. A series with no level when it comes is taken so over the one held: put in its place it
   * would leave the fallback no floor at that time. An ask that fails is `fail`.
   */
  take(point: S104Series | string, answer: Pick<S104Answer, "fetchedAt" | "issued">): void {
    const none =
      typeof point === "string"
        ? point
        : this.held && interpolate(point.values, answer.fetchedAt) === undefined
          ? `the S-104 answer has no level at ${new Date(answer.fetchedAt).toISOString()}`
          : undefined;
    if (none !== undefined) {
      if (this.held) {
        if (this.refused === undefined) {
          this.fetches++;
        }
        this.refused = {
          reason: none,
          at: this.refused?.at ?? lowestAt(this.held.series.values, this.held.fetchedAt)
        };
      }
      this.error = none;
      return;
    }
    point = point as S104Series;
    this.held = {
      fetchedAt: answer.fetchedAt,
      ...(answer.issued !== undefined && { issued: answer.issued }),
      series: point
    };
    this.error = undefined;
    this.refused = undefined;
    this.fetches++;
  }

  /** Records why an ask failed; the series held before stays until it is stale. */
  fail(message: string): void {
    this.error = message;
  }

  /**
   * The level at `position` and `t`: only within the reach of the node it is read at, so within
   * `S104_REACH_METRES` less the node's distance from the point asked (`reach`).
   */
  levelAt(position: LonLat | undefined, t: number): LevelSample | undefined {
    const held = this.held;
    const reach = this.reach();
    if (!held || !reach || (position && haversine(position, reach.centre) > reach.metres)) {
      return undefined;
    }
    const h = interpolate(held.series.values, t);
    const { source } = held.series;
    if (h === undefined || source.datum === undefined) {
      return undefined;
    }
    return {
      h,
      sigma: this.sigmaAt(t),
      source: `s104:${source.id}`,
      datum: source.datum
    };
  }

  /**
   * The source's own σ where it states one, else the default for its kind, with the conversion's
   * in quadrature when the level is served through a separation grid; never under `minSigma`. A
   * forecast's lead counts from its issue, else from when it was asked.
   */
  private sigmaAt(t: number): number {
    const held = this.held as NonNullable<S104State["held"]>;
    const { source } = held.series;
    let sigma: number;
    if (source.uncertainty !== undefined) {
      sigma = source.uncertainty;
    } else if (source.dataDynamicity === DYNAMICITY_PREDICTION) {
      sigma = S104_SIGMA.prediction;
    } else {
      const lead = Math.max(0, t - (held.issued ?? held.fetchedAt)) / 3600000;
      sigma = Math.min(S104_SIGMA.max, S104_SIGMA.forecast + S104_SIGMA.perLeadHour * lead);
    }
    if (source.via) {
      sigma = Math.hypot(sigma, S104_SIGMA.datumConversion);
    }
    return Math.max(sigma, this.minSigma);
  }

  reach(): LevelReach | undefined {
    const series = this.held?.series;
    return series && { centre: series.at, metres: S104_REACH_METRES - series.nodeOff };
  }

  datum(): number | undefined {
    return this.held?.series.source.datum;
  }

  revision(): number {
    return this.fetches;
  }

  knots(start: number, end: number): number[] {
    return (this.held?.series.values ?? []).map(([t]) => t).filter((t) => t >= start && t <= end);
  }

  health(now: number): ProviderHealth {
    const held = this.held;
    if (!held) {
      return { ok: false, message: this.error ?? "no S-104 level asked for yet" };
    }
    if (this.refused !== undefined) {
      return { ok: false, lastUpdate: this.refused.at, message: this.refused.reason };
    }
    const { source } = held.series;
    if (source.datum === undefined) {
      return { ok: false, message: `S-104 source ${source.id} states no vertical datum` };
    }
    const age = held.issued === undefined ? 0 : ageOf(held.issued, now);
    if (source.dataDynamicity !== DYNAMICITY_PREDICTION && age > MAX_FORECAST_AGE_MS) {
      const when =
        age === Infinity ? "after the system clock" : `${Math.round(age / 3600000)} h ago`;
      return {
        ok: false,
        lastUpdate: held.fetchedAt,
        message: `S-104 forecast of ${source.id} was issued ${when}`
      };
    }
    return { ok: true, lastUpdate: held.fetchedAt, ...(this.error && { message: this.error }) };
  }
}

/**
 * The lattice a planned region asks S-104 at (`areaPoints`): rows 0.1° (11 km) high and cells
 * about as wide, so no position in a cell is more than `radiusMetres` from its centre (half the
 * diagonal, 7.9 km, rounded up), inside `S104_REACH_METRES`. Its points all go in one request,
 * so a region may ask many more of them than of FMI. A region's level is taken for every position
 * in it, so a point's grid node may be at most the reach less this from it (`S104Ask.nodeMax`).
 */
export const S104_LATTICE = { rowDeg: 0.1, maxPoints: 400, radiusMetres: 8000 } as const;
