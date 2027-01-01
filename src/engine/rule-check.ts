import type { LonLat, Rect, XY } from "../foundation/geo";
import { emptyRect, extendRect, toMercator, wrapLon } from "../foundation/geo";
import type { CellInfo } from "../ingest/cells";
import type { RuleFeature } from "../ingest/rule-features";
import { FAIRWAY_GAP, OVERHEAD_CLASSES, PREFERENCE_CLASSES } from "../ingest/rule-features";
import type { WaterLevel } from "../model/uncertainty";
import { DEFAULT_DYNAMICS } from "../model/vessel";
import type { ChartIndex } from "../spatial/chart-index";
import { meetsRing } from "../spatial/rules";
import type { LegStatus } from "./route-check";

/**
 * What a corridor is held to besides depth (plan §4.11): the clearance under bridges and
 * overhead cables and pipes against the boat's air height, entry-prohibited restricted areas,
 * and the direction of traffic in a separation scheme's lanes. Each sets a flag and a status
 * that the leg's depth status cannot better.
 */

export type RuleStatus = "ok" | "unverified" | "fail";

export interface RuleVerdict {
  status: RuleStatus;
  flags: string[];
}

/**
 * Clearance kept above the boat's air height where a caller states none, metres: the setting's
 * default (`vessel.airMargin`, `DEFAULT_DYNAMICS`).
 */
export const AIR_MARGIN = DEFAULT_DYNAMICS.airMargin;
/** VERDAT codes of datums the water does not rise above: HAT. */
const HIGHEST_DATUMS = new Set([30]);
/**
 * VERDAT codes of high-water datums the water can rise above: MHW (16), MHWS (17), HW (18), HWS
 * (20), MHHW (21), higher high water large tide (28), nearly highest high water (29). The rise
 * is assumed to be `HIGH_WATER_RISE` and the leg is marked `CLEARANCE_RISE_ASSUMED` (decision,
 * 2026-12-07): the highest tide stands above them by an amount no chart states.
 */
const HIGH_WATER_DATUMS = new Set([16, 17, 18, 20, 21, 28, 29]);
/** How far the water is assumed to rise above a high water datum, metres. */
const HIGH_WATER_RISE = 0.5;
/**
 * How far the water may stand above a clearance's datum when nothing bounds it, metres: the
 * datum is stated and the water level cannot be related to it, or no water level is known. A
 * clearance this much over the air height and margin passes, marked `CLEARANCE_RISE_ASSUMED`; a
 * lower one is unverified.
 */
const UNKNOWN_RISE = 2;

/** RESARE's RESTRN: entry prohibited, entry restricted, area to be avoided. */
const ENTRY_PROHIBITED = 7;
const ENTRY_RESTRICTED = 8;
const TO_BE_AVOIDED = 14;

/** A lane is followed within this of its direction, degrees. */
const FOLLOW_DEG = 60;
/** ...and crossed within this of a right angle to it. */
const CROSS_DEG = 20;

export interface RuleWindow {
  /** The boat's air height, metres; absent, clearances are not checked. */
  airHeight?: number;
  /** Clearance kept above the air height, metres; absent, AIR_MARGIN. */
  airMargin?: number;
  /** The highest water over the corridor's window, above chart datum. */
  highWater?: () => WaterLevel;
  /** The leg's rhumb-line course, degrees true; absent for a box, whose course is not known. */
  course?: number;
}

const RANK: Record<RuleStatus, number> = { ok: 0, unverified: 1, fail: 2 };

/** Rule features no verdict reads: the planner's preferences, and the pilotage check's strips. */
const PREFERENCES: ReadonlySet<string> = new Set([...PREFERENCE_CLASSES, FAIRWAY_GAP]);

/** The width of the Mercator world, metres: a ring past ±180° meets features a world over. */
const WORLD = 2 * toMercator(180, 0)[0];

/**
 * The rule features `rings` meet that `wanted` reads, a leg's corridor pieces or a box. A ring is
 * unwrapped from its first vertex, so one across ±180° stays whole, and is looked up a world
 * over too on the side it reaches past, where the features keep their own longitudes.
 */
function met(
  index: ChartIndex,
  rings: readonly (readonly LonLat[])[],
  wanted: (f: RuleFeature) => boolean
): RuleFeature[] {
  if (index.rules.size === 0) {
    return [];
  }
  const out = new Set<RuleFeature>();
  for (const ring of rings) {
    const lon0 = ring[0]?.[0] ?? 0;
    const merc: XY[] = ring.map((p) => toMercator(lon0 + wrapLon(p[0] - lon0), p[1]));
    const r: Rect = emptyRect();
    merc.forEach((p) => extendRect(r, p[0], p[1]));
    const shifts = [
      0,
      ...(r.maxX > WORLD / 2 ? [-WORLD] : []),
      ...(r.minX < -WORLD / 2 ? [WORLD] : [])
    ];
    for (const dx of shifts) {
      const moved: XY[] = merc.map((p) => [p[0] + dx, p[1]]);
      const box: Rect = { minX: r.minX + dx, minY: r.minY, maxX: r.maxX + dx, maxY: r.maxY };
      for (const f of index.rules.near(box)) {
        if (wanted(f) && meetsRing(f.geom, moved)) {
          out.add(f);
        }
      }
    }
  }
  return [...out];
}

/** The datum of `f`'s clearance: its own VERDAT, else its cell's, unless the cell has datum areas. */
function clearanceDatum(f: RuleFeature, cell: CellInfo | undefined): number | undefined {
  if (f.verdat !== undefined) {
    return f.verdat;
  }
  return cell?.datumAreas === undefined ? cell?.verticalDatum : undefined;
}

/** A rise above a clearance's datum, metres, and whether it is assumed rather than bounded. */
interface Rise {
  m: number;
  assumed: boolean;
}

/**
 * How far the water may stand above `vdat`, the datum a clearance is given from, or undefined
 * when it cannot be told: the level is a fallback, or on another datum than the cell's depths.
 */
function rise(
  vdat: number,
  cell: CellInfo | undefined,
  hw: WaterLevel | undefined
): Rise | undefined {
  if (HIGHEST_DATUMS.has(vdat)) {
    return { m: 0, assumed: false };
  }
  if (HIGH_WATER_DATUMS.has(vdat)) {
    return { m: HIGH_WATER_RISE, assumed: true };
  }
  // Heights and depths on one datum: the level above chart datum is the rise above the clearance's.
  const same = (cell?.soundingDatum ?? cell?.verticalDatum) === vdat;
  const m = same ? levelRise(hw) : undefined;
  return m === undefined ? undefined : { m, assumed: false };
}

/** The highest water above chart datum with 2σ, or undefined when the level is a fallback. */
function levelRise(hw: WaterLevel | undefined): number | undefined {
  return hw && hw.degraded === undefined ? Math.max(0, hw.h + 2 * hw.sigma) : undefined;
}

/**
 * The rise taken for a clearance that states no datum (decision, 2026-12-03): the highest water
 * above chart datum with 2σ, where a water level is known. Charts give clearances from mean
 * water or a high water and depths from mean water or a low water, so a clearance's datum lies
 * no lower than the depths' and the water stands no higher above it than above chart datum.
 * With no level known, UNKNOWN_RISE.
 */
function assumedRise(vdat: number | undefined, hw: WaterLevel | undefined): number {
  return (vdat === undefined ? levelRise(hw) : undefined) ?? UNKNOWN_RISE;
}

function clearanceVerdict(
  f: RuleFeature,
  cell: CellInfo | undefined,
  needed: number,
  hw: () => WaterLevel | undefined
): RuleVerdict {
  if (f.clearance === undefined) {
    return { status: "unverified", flags: ["CLEARANCE_UNKNOWN"] };
  }
  if (f.clearance < needed) {
    return { status: "fail", flags: ["AIR_DRAFT"] };
  }
  const vdat = clearanceDatum(f, cell);
  const high = hw();
  const up = vdat === undefined ? undefined : rise(vdat, cell, high);
  // A rise not known is assumed, never silently: the leg is marked for it.
  if (up === undefined) {
    return f.clearance - assumedRise(vdat, high) < needed
      ? { status: "unverified", flags: ["CLEARANCE_UNKNOWN"] }
      : { status: "ok", flags: ["CLEARANCE_RISE_ASSUMED"] };
  }
  if (f.clearance - up.m < needed) {
    return { status: "fail", flags: ["AIR_DRAFT"] };
  }
  return { status: "ok", flags: up.assumed ? ["CLEARANCE_RISE_ASSUMED"] : [] };
}

function areaVerdict(f: RuleFeature): RuleVerdict {
  const r = f.restrictions ?? [];
  if (r.includes(ENTRY_PROHIBITED)) {
    return { status: "fail", flags: ["ENTRY_PROHIBITED"] };
  }
  const flags = [
    ...(r.includes(ENTRY_RESTRICTED) ? ["ENTRY_RESTRICTED"] : []),
    ...(r.includes(TO_BE_AVOIDED) ? ["AREA_TO_BE_AVOIDED"] : [])
  ];
  return { status: "ok", flags };
}

/** The angle between two courses, 0..180 degrees. */
const apart = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);

function laneVerdict(f: RuleFeature, course: number | undefined): RuleVerdict {
  if (course === undefined || f.orient === undefined) {
    return { status: "ok", flags: ["TRAFFIC_LANE"] };
  }
  const d = apart(course, f.orient);
  const along = d <= FOLLOW_DEG;
  const across = Math.abs(d - 90) <= CROSS_DEG;
  return along || across
    ? { status: "ok", flags: ["TRAFFIC_LANE"] }
    : { status: "fail", flags: ["TRAFFIC_LANE", "TSS_WRONG_WAY"] };
}

/** The rules a corridor of `rings` meets, at the window `w`. */
export function checkRules(
  index: ChartIndex,
  rings: readonly (readonly LonLat[])[],
  w: RuleWindow
): RuleVerdict {
  // A preference (a leading line, an anchorage) is the planner's: no verdict reads it. Without
  // an air height nothing overhead is read: its geometry is not tested either.
  const reads = (objectClass: string): boolean =>
    !PREFERENCES.has(objectClass) &&
    (w.airHeight !== undefined || !(OVERHEAD_CLASSES as readonly string[]).includes(objectClass));
  // An index holding no feature of a class read here meets none: the rings are not looked up.
  const found = [...index.rules.classes].some(reads)
    ? met(index, rings, (f) => reads(f.objectClass) && !f.gaveWay)
    : [];
  let status: RuleStatus = "ok";
  const flags = new Set<string>();
  let hw: WaterLevel | undefined;
  const highWater = (): WaterLevel | undefined => (hw ??= w.highWater?.());
  for (const f of found) {
    let v: RuleVerdict;
    if ((OVERHEAD_CLASSES as readonly string[]).includes(f.objectClass)) {
      if (w.airHeight === undefined) {
        continue;
      }
      v = clearanceVerdict(
        f,
        index.catalogue.cells[f.cellRef],
        w.airHeight + (w.airMargin ?? AIR_MARGIN),
        highWater
      );
    } else if (f.objectClass === "RESARE") {
      v = areaVerdict(f);
    } else if (f.objectClass === "TSSLPT") {
      v = laneVerdict(f, w.course);
    } else {
      // A preference (a leading line, an anchorage) is the planner's: no verdict reads it.
      continue;
    }
    v.flags.forEach((x) => flags.add(x));
    if (RANK[v.status] > RANK[status]) {
      status = v.status;
    }
  }
  return { status, flags: [...flags] };
}

const STATUS_RANK: Record<LegStatus, number> = { ok: 0, marginal: 1, unverified: 2, fail: 3 };

/** A corridor of a route check: its rings, its window and, for a leg, its course. */
export interface RuleCorridor {
  rings: readonly (readonly LonLat[])[];
  start: number;
  end: number;
  at: readonly LonLat[];
  /** The ring is an area, a box: the level holds for every point inside it. */
  area?: boolean;
  course?: number;
}

/**
 * `status`, a corridor's depth status, made no better than its rules allow, their flags added
 * to `c.flags`: the boat's air height against what passes overhead, at the window's highest
 * water, and the rules of the areas the corridor meets.
 */
export function applyRules(
  status: LegStatus,
  c: {
    index: ChartIndex;
    input: {
      vessel: { airHeight?: number };
      dynamics?: { airMargin?: number };
      highWater?(start: number, end: number, at: readonly LonLat[], area?: boolean): WaterLevel;
    };
    flags: string[];
  },
  corridor: RuleCorridor
): LegStatus {
  const high = c.input.highWater;
  const { start, end, at, area } = corridor;
  const rules = checkRules(c.index, corridor.rings, {
    airHeight: c.input.vessel.airHeight,
    ...(c.input.dynamics?.airMargin !== undefined && { airMargin: c.input.dynamics.airMargin }),
    ...(high && { highWater: () => high(start, end, at, area) }),
    ...(corridor.course !== undefined && { course: corridor.course })
  });
  for (const f of rules.flags) {
    if (!c.flags.includes(f)) {
      c.flags.push(f);
    }
  }
  return STATUS_RANK[rules.status] > STATUS_RANK[status] ? rules.status : status;
}
