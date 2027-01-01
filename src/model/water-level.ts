import { append } from "../foundation/arrays";
import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import { ageOf } from "../foundation/time";
import type { DatumUse, LevelSeries } from "../ingest/datum";
import { depthDatum } from "../ingest/datum";
import type { ProviderState } from "./level-plan";
import type { WaterLevel } from "./uncertainty";

/**
 * Water-level providers (plan §4.5) and the resolution of their readings
 * into the level the engine applies. A provider answers from data it
 * already holds, so the 1 Hz loop never waits on the network; providers
 * that fetch refresh themselves on their own schedule.
 */

export interface LevelSample {
  /** Height of the water above the reference, metres. */
  h: number;
  sigma: number;
  source: string;
  /**
   * The S-100 vertical datum code (S-57 VERDAT) `h` is above, for a provider whose reference is
   * "datum".
   */
  datum?: number;
}

export interface ProviderHealth {
  ok: boolean;
  /** Epoch ms of the newest data. */
  lastUpdate?: number;
  message?: string;
}

/**
 * Where a provider's levelAt answers: the same value at every position within
 * `metres` of `centre`, undefined beyond.
 */
export interface LevelReach {
  readonly centre: LonLat;
  readonly metres: number;
}

export interface WaterLevelProvider {
  readonly id: string;
  /**
   * "chart": samples are already above chart datum (manual, Signal K tide).
   * "series": samples are above a named series and need each cell's datum.
   * "datum": samples state the vertical datum they are above (S-104), and apply only to cells
   * on that same datum: any other cell has no level (decision, 2026-12-17).
   */
  readonly reference: "chart" | "series" | "datum";
  /**
   * True when the levels are indexed by wall time (a forecast, a tide feed), so a wrong system
   * clock gives the level of another time; `WaterLevelService` then holds them back.
   */
  readonly timed?: boolean;
  /**
   * The level at `t`: an estimate, or a bound from below where the source only knows that much
   * (the Signal K tide's next low water). The look-ahead and every depth read take it.
   */
  levelAt(position: LonLat | undefined, t: number, series: LevelSeries): LevelSample | undefined;
  /**
   * A bound from above on the level at `t`, for what passes overhead; undefined when the source
   * cannot bound it. Absent, `levelAt` is an estimate that serves both ways.
   */
  highAt?(position: LonLat | undefined, t: number, series: LevelSeries): LevelSample | undefined;
  health(now: number): ProviderHealth;
  /**
   * Times in [start, end] where the level can turn, e.g. forecast points;
   * an interval minimum is sampled there as well as on a fixed step.
   */
  knots?(start: number, end: number): number[];
  /**
   * Present only for a provider whose answer depends on position: levelAt
   * must be the same at every position within the reach and undefined
   * beyond it. Absent means levelAt ignores position. A planning box's level
   * is taken at its corners and, where the reach can meet the box, within the
   * reach, on the strength of this (`checkFootprint`): a provider whose level
   * varies otherwise must bound a box's interior too.
   */
  reach?(): LevelReach | undefined;
  /** The vertical datum code its levels are above, for `reference` "datum"; undefined if none. */
  datum?(): number | undefined;
  /**
   * A count that changes whenever levelAt or health may answer otherwise, apart from data
   * growing stale: with it, the level over an interval is found once and kept until it changes
   * (`interval-levels.ts`). Absent, nothing is kept.
   */
  revision?(): number;
  /**
   * The data levelAt and health answer from, as plain values the request thread makes an equal
   * provider of (`level-plan.ts`, `providerOf`). Undefined, or absent, when it cannot say: its
   * levels are then found on the thread that holds it.
   */
  state?(): ProviderState | undefined;
}

/** With no usable water level the engine works at chart datum with this σ. */
export const CHART_DATUM_SIGMA = 0.3;

/** A provider whose newest data is older than this is stale (plan §4.5). */
export const STALE_AFTER_MS = 30 * 60 * 1000;

/** Spacing of samples when a level is needed over an interval. */
const INTERVAL_STEP_MS = 10 * 60 * 1000;
const MAX_INTERVAL_SAMPLES = 300;

export const CHART_DATUM: WaterLevel = { h: 0, sigma: CHART_DATUM_SIGMA, source: "chart-datum" };

/**
 * Chart datum, or the last level the source gave when that was lower: Baltic
 * levels are often below chart datum, and falling back to 0 would assume
 * more water than was last seen.
 */
function fallback(reason: string, last: number): WaterLevel {
  return { h: Math.min(0, last), sigma: CHART_DATUM_SIGMA, source: "fallback", degraded: reason };
}

/** A constant height above chart datum with a user-set σ. */
export function manualProvider(h: number, sigma: number): WaterLevelProvider {
  return {
    id: "manual",
    reference: "chart",
    levelAt: () => ({ h, sigma, source: "manual" }),
    health: (now) => ({ ok: true, lastUpdate: now }),
    state: () => ({ kind: "manual", h, sigma })
  };
}

/** What a `SignalKTideProvider` holds (`ProviderState`). */
export interface TideState {
  kind: "signalk-tide";
  sigma: number;
  now?: { h: number; at: number };
  low?: number;
  /** When heightLow was read. */
  lowRead?: number;
  timeLow?: number;
  high?: number;
  /** When heightHigh was read. */
  highRead?: number;
  timeHigh?: number;
}

/** heightNow stands for the level only this long after it was read. */
const TIDE_NOW_HOLD_MS = 5 * 60 * 1000;
/**
 * The next low water bounds the level until the flood after it has turned:
 * about 6 h past timeLow on a semi-diurnal tide. Without timeLow the low may
 * be due at once, so the bound ends 6 h after heightLow was read, however often
 * heightNow is renewed. The next high
 * water bounds it from above for as long after timeHigh.
 */
const TIDE_LOW_HOLD_MS = 6 * 3600 * 1000;

/**
 * Reads `environment.tide.*` from whatever tide provider is installed in
 * Signal K. Only the current height and the next low and high water are
 * published there: heightNow holds for a few minutes, then the tide may be
 * falling, so the lower of heightNow and heightLow applies until six hours
 * past the next low water, and nothing is known after that. For what passes
 * overhead (`highAt`) the higher of heightNow and heightHigh applies until six
 * hours past the next high water; without heightHigh there is no bound.
 */
/** A next-tide height and when it was read; none without the time. */
function readingOf(
  h: number | undefined,
  at: number | undefined
): { h: number; at: number } | undefined {
  return h === undefined || at === undefined ? undefined : { h, at };
}

export class SignalKTideProvider implements WaterLevelProvider {
  readonly id = "signalk-tide";
  readonly reference = "chart";
  readonly timed = true;
  private now?: { h: number; at: number };
  private low?: { h: number; at: number };
  private timeLow?: number;
  private high?: { h: number; at: number };
  private timeHigh?: number;

  constructor(private readonly sigma: number) {}

  /** A provider holding what `state` says, fed nothing more. */
  static of(state: TideState): SignalKTideProvider {
    const p = new SignalKTideProvider(state.sigma);
    p.now = state.now && { ...state.now };
    p.low = readingOf(state.low, state.lowRead);
    p.timeLow = state.timeLow;
    p.high = readingOf(state.high, state.highRead);
    p.timeHigh = state.timeHigh;
    return p;
  }

  state(): TideState {
    return {
      kind: "signalk-tide",
      sigma: this.sigma,
      ...(this.now && { now: { ...this.now } }),
      ...(this.low && { low: this.low.h, lowRead: this.low.at }),
      ...(this.timeLow !== undefined && { timeLow: this.timeLow }),
      ...(this.high && { high: this.high.h, highRead: this.high.at }),
      ...(this.timeHigh !== undefined && { timeHigh: this.timeHigh })
    };
  }

  /** Feeds one Signal K value; returns whether the path was a tide path. */
  record(path: string, value: unknown, at: number): boolean {
    const h = typeof value === "number" && Number.isFinite(value) ? value : undefined;
    if (path === "environment.tide.heightNow") {
      this.now = h === undefined ? undefined : { h, at };
      return true;
    }
    if (path === "environment.tide.heightLow") {
      this.low = h === undefined ? undefined : { h, at };
      return true;
    }
    if (path === "environment.tide.timeLow") {
      this.timeLow = timeOf(value);
      return true;
    }
    if (path === "environment.tide.heightHigh") {
      this.high = h === undefined ? undefined : { h, at };
      return true;
    }
    if (path === "environment.tide.timeHigh") {
      this.timeHigh = timeOf(value);
      return true;
    }
    return false;
  }

  levelAt(_position: LonLat | undefined, t: number): LevelSample | undefined {
    return this.bound(t, this.low, this.timeLow, Math.min);
  }

  highAt(_position: LonLat | undefined, t: number): LevelSample | undefined {
    return this.bound(t, this.high, this.timeHigh, Math.max);
  }

  /**
   * heightNow within the hold, then `pick` of it and the next tide until 6 h past its time `at`,
   * or past when it was read.
   */
  private bound(
    t: number,
    next: { h: number; at: number } | undefined,
    at: number | undefined,
    pick: (a: number, b: number) => number
  ): LevelSample | undefined {
    if (!this.now) {
      return undefined;
    }
    if (t - this.now.at <= TIDE_NOW_HOLD_MS) {
      return { h: this.now.h, sigma: this.sigma, source: "signalk-tide" };
    }
    if (!next || t > (at ?? next.at) + TIDE_LOW_HOLD_MS) {
      return undefined;
    }
    return { h: pick(this.now.h, next.h), sigma: this.sigma, source: "signalk-tide" };
  }

  health(): ProviderHealth {
    return this.now
      ? { ok: true, lastUpdate: this.now.at }
      : { ok: false, message: "no environment.tide.heightNow received" };
  }
}

function timeOf(value: unknown): number | undefined {
  const t = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : undefined;
}

/** Which bound of the level a reading takes: `levelAt` (depth) or `highAt` (overhead). */
export type LevelBound = "low" | "high";

function read(
  p: WaterLevelProvider,
  position: LonLat | undefined,
  t: number,
  series: LevelSeries,
  bound: LevelBound
): LevelSample | undefined {
  return bound === "high" && p.highAt
    ? p.highAt(position, t, series)
    : p.levelAt(position, t, series);
}

/** What a `heldBack` provider holds (`ProviderState`): the reason and the held provider's data. */
export interface HeldState {
  kind: "held";
  reason: string;
  of: ProviderState;
}

/**
 * `p` with its data held back for `reason`: its health is never ok, so every level read through
 * it is the marked fallback, at no more than the last level `p` gave. Its state carries the
 * reason, so the request thread holds the data back too.
 */
export function heldBack(p: WaterLevelProvider, reason: string): WaterLevelProvider {
  return {
    id: p.id,
    reference: p.reference,
    timed: p.timed,
    levelAt: (position, t, series) => p.levelAt(position, t, series),
    ...(p.highAt && {
      highAt: (position: LonLat | undefined, t: number, series: LevelSeries) =>
        p.highAt?.(position, t, series)
    }),
    health: (now) => ({ ok: false, lastUpdate: p.health(now).lastUpdate, message: reason }),
    ...(p.knots && { knots: (start: number, end: number) => p.knots?.(start, end) ?? [] }),
    ...(p.reach && { reach: () => p.reach?.() }),
    ...(p.revision && { revision: () => p.revision?.() ?? 0 }),
    state(): HeldState | undefined {
      const of = p.state?.();
      return of && { kind: "held", reason, of };
    }
  };
}

/** Why the provider cannot be used now, or undefined when it can. */
function unusable(p: WaterLevelProvider, now: number): string | undefined {
  const health = p.health(now);
  if (!health.ok) {
    return `water level from ${p.id}: ${health.message ?? "no data"}`;
  }
  if (health.lastUpdate === undefined) {
    return `water level from ${p.id}: no data`;
  }
  const age = ageOf(health.lastUpdate, now);
  if (age === Infinity) {
    return `water level from ${p.id} is dated after the system clock`;
  }
  if (age > STALE_AFTER_MS) {
    return `water level from ${p.id} is ${Math.round(age / 60000)} min old`;
  }
  return undefined;
}

/** Whether the provider's data can be used at `now`: healthy and not stale. */
export function usable(p: WaterLevelProvider, now: number): boolean {
  return unusable(p, now) === undefined;
}

/** Why `p` has no level at `position` and `t`: past its reach, or no value for the time. */
function noValue(
  p: WaterLevelProvider,
  position: LonLat | undefined,
  t: number,
  series?: LevelSeries
): string {
  const from = `water level from ${p.id}`;
  const reach = position && p.reach?.();
  if (reach && haversine(position, reach.centre) > reach.metres) {
    return `${from}: more than ${reach.metres / 1000} km from where its forecast was fetched`;
  }
  return `${from}: no ${series === undefined ? "" : `${series} `}value for ${iso(t)}`;
}

/** The level at `t` by `bound`, or why there is none. */
function sampleAt(
  p: WaterLevelProvider,
  uses: readonly DatumUse[],
  position: LonLat | undefined,
  t: number,
  bound: LevelBound = "low"
): WaterLevel | string {
  if (p.reference === "chart") {
    const s = read(p, position, t, "mw", bound);
    return s ? { ...s } : noValue(p, position, t);
  }
  if (p.reference === "datum") {
    return onDatum(p, uses, position, t, bound);
  }
  // Cells on different datums share one level: take the lowest and the
  // widest σ, which per invariant 2 can only raise P(UKC < 0).
  let out: WaterLevel | undefined;
  const unknown: string[] = [];
  for (const use of uses) {
    const s = read(p, position, t, use.series, bound);
    if (!s) {
      return noValue(p, position, t, use.series);
    }
    if (!use.known) {
      append(unknown, use.cells);
    }
    const sigma = Math.hypot(s.sigma, use.sigma);
    out = out
      ? { ...out, h: Math.min(out.h, s.h), sigma: Math.max(out.sigma, sigma) }
      : { h: s.h, sigma, source: s.source };
  }
  if (!out) {
    return "no chart cells to relate the water level to";
  }
  if (unknown.length > 0) {
    out.note = `vertical datum unknown for ${unknown.join(", ")}`;
  }
  return out;
}

/**
 * The level of a provider whose samples state their vertical datum (S-104), for every cell group
 * in `uses`: it applies only where the group's depths are on that same datum. Any group on
 * another datum, or on none, leaves no level, so the engine falls back, marked, naming both
 * datums. A level on mean sea level added to depths on LAT claims metres of water that are not
 * there; no σ prices that in (decision, 2026-12-17). Groups on the datum share the lowest level
 * with the widest σ.
 */
function onDatum(
  p: WaterLevelProvider,
  uses: readonly DatumUse[],
  position: LonLat | undefined,
  t: number,
  bound: LevelBound
): WaterLevel | string {
  const s = read(p, position, t, "mw", bound);
  if (!s) {
    return noValue(p, position, t);
  }
  if (s.datum === undefined) {
    return `water level from ${p.id} states no vertical datum`;
  }
  if (uses.length === 0) {
    return "no chart cells to relate the water level to";
  }
  for (const use of uses) {
    const datum = depthDatum(use);
    if (datum !== s.datum) {
      const cells = use.cells.slice(0, 3).join(", ") + (use.cells.length > 3 ? ", …" : "");
      const why = typeof datum === "string" ? datum : `its depths are on VERDAT ${datum}`;
      return `water level from ${p.id} is above VERDAT ${s.datum}, not usable for ${cells}: ${why}`;
    }
  }
  return { h: s.h, sigma: s.sigma, source: s.source };
}

/**
 * The level at the source's newest data, from wherever it was fetched, or 0
 * when there is none.
 */
function lastLevel(p: WaterLevelProvider, uses: readonly DatumUse[], now: number): number {
  const at = p.health(now).lastUpdate;
  const wl = at === undefined ? undefined : sampleAt(p, uses, undefined, at);
  return typeof wl === "object" ? wl.h : 0;
}

function iso(t: number): string {
  return new Date(t).toISOString();
}

/**
 * S-57 VERDAT codes of low-water datums: the tide seldom leaves less water
 * than charted, so chart datum with σ 0.3 m stands in for an unknown level.
 * 25, the International Great Lakes Datum 1985, is how NOAA's cells state the
 * lakes' Low Water Datum: Detroit's hourly levels of 2000–2025 were below it
 * 0.16 % of the time, by 0.29 m at most (#141).
 * The Inland ENC encoding guide adds 31 (local low water reference level),
 * 36 (the Danube Commission's low water level), 38 (the Dutch river low
 * water reference level, OLR) and 42 (approximate LAT, Rijkswaterstaat's
 * Waddenzee cells).
 */
const LOW_WATER_DATUMS = new Set([
  1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 22, 23, 25, 27, 31, 36, 38, 42
]);

export function isLowWaterDatum(verdat: number): boolean {
  return LOW_WATER_DATUMS.has(verdat);
}

/**
 * Chart datum, as the level with no source. Where a cell states a datum that
 * is not low water (mean water in the Baltic, high water, local) the water
 * is often well below it, so the level is degraded rather than applied as if
 * measured. The reason names those datums and the source to set: fmi when
 * one of them is mapped to an FMI series, else signalk-tide or manual. It
 * never suggests adding a datum mapping, and holds no colon, since
 * describe() adds one before its explanation. A cell that states none, in
 * practice the advisory Traficom WFS cell, is taken at chart datum as before.
 */
function noSource(uses: readonly DatumUse[]): WaterLevel {
  const other = new Set<number>();
  let fmi = false;
  for (const use of uses) {
    for (const verdat of [use.verdat, ...(use.datumAreas ?? [])]) {
      if (verdat !== undefined && !LOW_WATER_DATUMS.has(verdat)) {
        other.add(verdat);
        // A known use has no datum areas: this is its own datum, mapped to an FMI series.
        fmi ||= use.known;
      }
    }
  }
  if (other.size === 0) {
    return CHART_DATUM;
  }
  const datums = [...other].map((v) => `VERDAT ${v}`).join(", ");
  const fix = fmi
    ? "fmi in Finnish waters, or to signalk-tide or manual"
    : "signalk-tide or manual";
  return {
    ...CHART_DATUM,
    degraded: `no water-level source, and chart datum is not low water (${datums}); set Water level source to ${fix}`
  };
}

/**
 * The level to apply at time `t`. No provider means chart datum, degraded
 * where a cell states a datum that is not low water, with a reason naming
 * those datums and the source to set; a provider that is unhealthy,
 * stale for more than 30 minutes or without a value for `t` falls back to
 * chart datum, or its last level when lower, with σ 0.3 m and a `degraded`
 * reason, never silently.
 */
export function resolveWaterLevel(
  p: WaterLevelProvider | undefined,
  uses: readonly DatumUse[],
  position: LonLat | undefined,
  t: number,
  now: number,
  bound: LevelBound = "low"
): WaterLevel {
  if (!p) {
    return noSource(uses);
  }
  const wl = unusable(p, now) ?? sampleAt(p, uses, position, t, bound);
  return typeof wl === "string" ? fallback(wl, lastLevel(p, uses, now)) : wl;
}

/**
 * The lower of two levels with the wider σ. A fallback's reason and source
 * win, but not its height: a lower level already found still applies, since
 * the fallback can sit well above what the source forecast.
 */
export function lowerLevel(a: WaterLevel | undefined, b: WaterLevel): WaterLevel {
  if (!a) {
    return b;
  }
  const base = a.degraded === undefined && b.degraded !== undefined ? b : a;
  return { ...base, h: Math.min(a.h, b.h), sigma: Math.max(a.sigma, b.sigma) };
}

/** The times [start, end] is sampled at: both ends, the provider's knots and a fixed step. */
function sampleTimes(p: WaterLevelProvider | undefined, start: number, end: number): number[] {
  const step = Math.max(INTERVAL_STEP_MS, (end - start) / MAX_INTERVAL_SAMPLES);
  const times = [start, end, ...(p?.knots?.(start, end) ?? [])];
  for (let t = start + step; t < end; t += step) {
    times.push(t);
  }
  return times.sort((a, b) => a - b);
}

/**
 * The lowest level, with the widest σ, over [start, end]. Any fallback makes
 * the result degraded, at no more water than the lowest level found.
 */
export function lowestWaterLevel(
  p: WaterLevelProvider | undefined,
  uses: readonly DatumUse[],
  position: LonLat | undefined,
  start: number,
  end: number,
  now: number
): WaterLevel {
  let out: WaterLevel | undefined;
  for (const t of sampleTimes(p, start, end)) {
    out = lowerLevel(out, resolveWaterLevel(p, uses, position, t, now));
  }
  return out as WaterLevel;
}

/** The higher of two levels with the wider σ; a fallback's reason and source win. */
export function higherLevel(a: WaterLevel | undefined, b: WaterLevel): WaterLevel {
  if (!a) {
    return b;
  }
  const base = a.degraded === undefined && b.degraded !== undefined ? b : a;
  return { ...base, h: Math.max(a.h, b.h), sigma: Math.max(a.sigma, b.sigma) };
}

/**
 * The highest level, with the widest σ, over [start, end], each cell datum taken on its own,
 * for what passes overhead: a bridge's clearance shrinks as the water rises. Each sample is the
 * provider's bound from above (`highAt`) where it gives one. Any fallback
 * makes the result degraded, and a degraded level is no bound on the water: a fallback stands
 * at chart datum or below the source's last level.
 */
export function highestWaterLevel(
  p: WaterLevelProvider | undefined,
  uses: readonly DatumUse[],
  position: LonLat | undefined,
  start: number,
  end: number,
  now: number
): WaterLevel {
  // With no source, chart datum is no bound on the water above it.
  if (!p) {
    return { ...CHART_DATUM, degraded: "no water-level source to bound the high water" };
  }
  const each = uses.length > 0 ? uses.map((u) => [u]) : [uses];
  let out: WaterLevel | undefined;
  for (const t of sampleTimes(p, start, end)) {
    for (const use of each) {
      out = higherLevel(out, resolveWaterLevel(p, use, position, t, now, "high"));
    }
  }
  return out as WaterLevel;
}
