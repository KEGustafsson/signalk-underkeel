import { maxOf, minOf } from "../foundation/arrays";
import type { LonLat } from "../foundation/geo";
import { haversine } from "../foundation/geo";
import type { DatumUse } from "../ingest/datum";
import type { IntervalLevels } from "./interval-levels";
import type { WaterLevel } from "./uncertainty";
import type { WaterLevelProvider } from "./water-level";
import { higherLevel, lowerLevel } from "./water-level";

/**
 * The lowest and the highest level over an interval at a set of positions, from one provider
 * and the levels kept for it. The water-level service answers with these on the server's
 * thread, and the request thread with the same functions over a provider made from the
 * service's state (`level-plan.ts`), so both give one answer.
 */

/** A provider, none for no source, and the levels kept for it. */
export interface LevelSource {
  readonly provider: WaterLevelProvider | undefined;
  readonly intervals: IntervalLevels;
}

/** One question: the interval, the positions, the time it is asked at. */
export interface LevelQuestion {
  start: number;
  end: number;
  at: readonly LonLat[];
  now: number;
  /** `at` is a convex ring and the level holds for every point inside it too. */
  area: boolean;
}

/**
 * `at` less each position whose level is one an earlier one has (`IntervalLevels.sideOf`):
 * folding a level in twice changes nothing, so a ring's corners ask once where they all lie
 * within the source's reach.
 */
function distinct(src: LevelSource, at: readonly LonLat[], now: number): readonly LonLat[] {
  const out: LonLat[] = [];
  // The sides are 0, 1 and 2 (`IntervalLevels.sideOf`): one bit each.
  let seen = 0;
  for (const p of at) {
    const k = src.intervals.sideOf(src.provider, p, now);
    if (k === undefined) {
      out.push(p);
    } else if ((seen & (1 << k)) === 0) {
      seen |= 1 << k;
      out.push(p);
    }
  }
  return out;
}

/**
 * False only when no point of the box round `ring` lies within `metres` of
 * `centre`. The box's point nearest `centre` in degrees is at most the box's
 * diagonal from the true nearest point, so allowing that much never misses a
 * box the disk meets.
 */
function mayMeet(ring: readonly LonLat[], centre: LonLat, metres: number): boolean {
  if (ring.length === 0) {
    return false;
  }
  const lons = ring.map((p) => p[0]);
  const lats = ring.map((p) => p[1]);
  const sw: LonLat = [minOf(lons), minOf(lats)];
  const ne: LonLat = [maxOf(lons), maxOf(lats)];
  const q: LonLat = [
    Math.min(Math.max(centre[0], sw[0]), ne[0]),
    Math.min(Math.max(centre[1], sw[1]), ne[1])
  ];
  return haversine(q, centre) <= metres + haversine(sw, ne);
}

function over(
  src: LevelSource,
  datums: readonly DatumUse[],
  q: LevelQuestion,
  find: IntervalLevels["lowest"],
  fold: (a: WaterLevel | undefined, b: WaterLevel) => WaterLevel
): WaterLevel {
  const p = src.provider;
  let out: WaterLevel | undefined;
  for (const at of distinct(src, q.at, q.now)) {
    out = fold(out, find(p, datums, at, q.start, q.end, q.now));
  }
  const reach = q.area ? p?.reach?.() : undefined;
  if (reach && mayMeet(q.at, reach.centre, reach.metres)) {
    out = fold(out, find(p, datums, reach.centre, q.start, q.end, q.now));
  }
  return out ?? find(p, datums, undefined, q.start, q.end, q.now);
}

/**
 * The lowest level over [start, end] (epoch ms) at any of `at`, for
 * route checks; a fallback at any position makes it degraded, at no more
 * water than the lowest level found elsewhere. FMI answers only within
 * its forecast distance of where the forecast was fetched, so a leg far
 * from the vessel falls back rather than taking the vessel's level.
 *
 * With `area`, `at` is a convex ring and the level holds for every point
 * inside it too: where the source's reach can meet the ring's box, the level
 * within the reach counts as well, so a ring whose vertices all lie beyond the
 * reach never gets more water than a point inside it that lies within it.
 */
export function lowestOver(
  src: LevelSource,
  datums: readonly DatumUse[],
  q: LevelQuestion
): WaterLevel {
  return over(src, datums, q, src.intervals.lowest, lowerLevel);
}

/**
 * The highest level over [start, end] at any of `at`, each cell datum on its own, for what
 * passes overhead; with `area`, also within the source's reach where it can meet the ring.
 */
export function highestOver(
  src: LevelSource,
  datums: readonly DatumUse[],
  q: LevelQuestion
): WaterLevel {
  return over(src, datums, q, src.intervals.highest, higherLevel);
}
