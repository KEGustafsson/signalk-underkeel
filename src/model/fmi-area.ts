import type { LonLat } from "../foundation/geo";
import { wrapLon } from "../foundation/geo";
import { ageOf } from "../foundation/time";
import type { LevelSeries } from "../ingest/datum";
import type { ProviderState } from "./level-plan";
import type { LevelSample, ProviderHealth, WaterLevelProvider } from "./water-level";

/**
 * The water level of a planned region (plan §4.5, decision 2026-12-03). A plan takes the level
 * of the water it crosses, never the vessel's: FMI's forecast is asked at points across the
 * region, and the region's level is the lowest of them for depth and the highest for what
 * passes overhead, the same at every position in it. A point FMI has no forecast for (inland,
 * or outside its model) is left out; one it did not answer, or whose forecast is stale, leaves
 * the region with no level (decision, 2026-12-07). With no level the engine falls back to
 * chart datum, marked.
 */

/** [west, south, east, north], degrees. */
type Box = readonly [number, number, number, number];

/** Height of a lattice row, degrees of latitude: 33 km. */
const ROW_DEG = 0.3;
const RAD = Math.PI / 180;
/** The most points a region is asked at: one over it reads no forecast, and falls back. */
export const MAX_AREA_POINTS = 48;

/** The width of the cells in row `row`, degrees of longitude: about a row's height. */
function cellWidth(row: number, rowDeg: number): number {
  const centre = (row + 0.5) * rowDeg;
  return rowDeg / Math.max(0.05, Math.cos(centre * RAD));
}

/**
 * The points a region's forecast is asked at: the centres of the cells of a fixed lattice,
 * about 33 km on a side, that `region` meets. No position in a cell is more than 24 km from its
 * centre, inside the 30 km a forecast is held to reach (`FORECAST_REACH_METRES`), and two
 * regions over the same water ask the same points. Undefined for a region over MAX_AREA_POINTS
 * cells, or one that is not a box. `rowDeg` and `maxPoints` give another lattice: S-104 asks
 * one about 11 km on a side, whose points all go in one request (`S104_LATTICE`).
 */
export function areaPoints(
  region: Box,
  rowDeg = ROW_DEG,
  maxPoints = MAX_AREA_POINTS
): LonLat[] | undefined {
  const [west, south, east, north] = region;
  if (![west, south, east, north].every(Number.isFinite) || west > east || south > north) {
    return undefined;
  }
  const out: LonLat[] = [];
  const top = Math.floor(Math.min(north, 89.9) / rowDeg);
  for (let row = Math.floor(Math.max(south, -89.9) / rowDeg); row <= top; row++) {
    const width = cellWidth(row, rowDeg);
    const last = Math.floor(east / width);
    for (let col = Math.floor(west / width); col <= last; col++) {
      if (out.length >= maxPoints) {
        return undefined;
      }
      // A cell past 180° E is asked at its longitude west of it, as a source states it.
      out.push([wrapLon((col + 0.5) * width), (row + 0.5) * rowDeg]);
    }
  }
  return out;
}

/** A lattice point's key: its coordinates to 1 m. */
export const pointKey = (p: LonLat): string => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;

/**
 * One level for a region from `points`, the sources that hold a forecast for it: at each time
 * the lowest of them (`pick` "low") or the highest ("high"), with the widest σ, whatever the
 * position asked. A time one of them has no value for has none: a level missing at one point is
 * no bound on the region's. With no points the provider has no data, for the reason `why`.
 */
export function regionProvider(
  points: readonly WaterLevelProvider[],
  pick: "low" | "high",
  why = "no forecast for the planned region",
  id = "fmi",
  reference: WaterLevelProvider["reference"] = "series"
): WaterLevelProvider {
  return {
    id,
    timed: true,
    reference,
    levelAt(_position: LonLat | undefined, t: number, series: LevelSeries) {
      let out: LevelSample | undefined;
      for (const p of points) {
        // The highest takes each point's bound from above where it gives one.
        const s =
          pick === "high" && p.highAt
            ? p.highAt(undefined, t, series)
            : p.levelAt(undefined, t, series);
        if (!s) {
          return undefined;
        }
        if (!out) {
          out = { ...s };
        } else if (s.datum !== out.datum) {
          // Levels above two datums give no one level for the region.
          return undefined;
        } else {
          const better = pick === "low" ? s.h < out.h : s.h > out.h;
          out = { ...(better ? s : out), sigma: Math.max(out.sigma, s.sigma) };
        }
      }
      return out;
    },
    health(now: number): ProviderHealth {
      if (points.length === 0) {
        return { ok: false, message: why };
      }
      // A point with no forecast (FMI did not answer there) leaves the region with no level.
      const lost = points.map((p) => p.health(now)).find((h) => !h.ok);
      if (lost) {
        return {
          ok: false,
          message: `a point of the planned region: ${lost.message ?? "no data"}`
        };
      }
      // Levels above two datums give no one level for the region (`levelAt`): say so.
      const datums = [...new Set(points.map((p) => p.datum?.()))].filter((d) => d !== undefined);
      if (datums.length > 1) {
        return {
          ok: false,
          message: `the planned region's levels are above more than one vertical datum (VERDAT ${datums.sort((a, b) => a - b).join(", ")})`
        };
      }
      // As old as its oldest forecast (one dated after the clock is the oldest, `ageOf`): the
      // region's level is stale once any of them is.
      const updates = points.map((p) => p.health(now).lastUpdate ?? -Infinity);
      const oldest = updates.reduce((a, b) => (ageOf(b, now) > ageOf(a, now) ? b : a));
      return { ok: true, lastUpdate: oldest };
    },
    knots(start: number, end: number): number[] {
      return [...new Set(points.flatMap((p) => p.knots?.(start, end) ?? []))];
    },
    // Changes when any point's forecast is fetched again, so a level kept for it is dropped.
    revision: () => points.reduce((n, p) => n + (p.revision?.() ?? 0), 0),
    state(): RegionState | undefined {
      const states = points.map((p) => p.state?.());
      return states.every((s) => s !== undefined)
        ? { kind: "region", points: states as ProviderState[], pick, why, id, reference }
        : undefined;
    }
  };
}

/** What a `regionProvider` holds (`ProviderState`): its points' states and how it picks. */
export interface RegionState {
  kind: "region";
  points: ProviderState[];
  pick: "low" | "high";
  why: string;
  /** The points' provider id and reference; absent, FMI's. */
  id?: string;
  reference?: WaterLevelProvider["reference"];
}
