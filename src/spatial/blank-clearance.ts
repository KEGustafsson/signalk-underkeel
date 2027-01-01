import type { Rect, XY } from "../foundation/geo";
import { expandRect, groundToMercator, maxAbsLat } from "../foundation/geo";
import type { Geom } from "../foundation/geometry";
import { geomBounds, geomRectDistance, pointInPolygon } from "../foundation/geometry";
import { isAdvisorySource } from "../ingest/advisory";
import type { CellInfo } from "../ingest/cells";
import { compilationSigma } from "../ingest/cells";
import type { RuleFeature } from "../ingest/rule-features";
import { OVERHEAD_CLASSES } from "../ingest/rule-features";
import type { NodeStore } from "./node-store";
import { inWater, spanOverhead } from "./overhead-span";
import { RuleIndex } from "./rules";

/**
 * Blank clearances that give way to a more detailed chart (plan §4.11, decision 2027-01-01, #141).
 * A small-scale cell often draws a bridge or a cable without the clearance the harbour cell
 * states, and a leg is held to every object over it, so the blank left the leg unverified. A
 * blank gives way where a cell of a larger band draws the same class of object all along it over
 * water, within the smaller cell's own drawing accuracy. A stated clearance never does, whatever
 * its cell, so no clearance is raised; and an object only the smaller cell draws keeps its blank.
 *
 * The object stays in the index, marked (`RuleFeature.gaveWay`), since a later build may take it
 * from there without the cell it gave way to; each build marks anew.
 */

/** The least and the most one cell's drawing is taken to be off another's, ground metres. */
const OFFSET_M = { min: 5, max: 100 } as const;
/** Points an object is looked at per offset: no part of it is over 1.25 steps from one. */
const STEPS = 5;

const OVERHEAD = new Set<string>(OVERHEAD_CLASSES);

/** A cell's precedence, as the pyramid build ranks it: its band, an advisory cell below all. */
const rank = (c: CellInfo | undefined): number =>
  isAdvisorySource(c?.source) ? 0 : (c?.band ?? 0);

/** 1 mm at the cell's compilation scale, within `OFFSET_M`. */
const offsetOf = (c: CellInfo | undefined): number =>
  Math.min(OFFSET_M.max, Math.max(OFFSET_M.min, 2 * compilationSigma(c?.compilationScale ?? 0)));

/** The points of `geom`, `step` apart: along its lines and outlines, and over its areas. */
function* pointsOf(geom: Geom, step: number): Generator<XY> {
  if (geom.type === "point") {
    yield geom.p;
    return;
  }
  if (geom.type === "line") {
    yield* along(geom.coords, step);
    return;
  }
  for (const poly of geom.polygons) {
    for (const ring of [poly.outer, ...poly.holes]) {
      yield* along([...ring, ring[0] as XY], step);
    }
    const b = geomBounds({ type: "polygon", polygons: [poly] });
    for (let y = b.minY + step / 2; y < b.maxY; y += step) {
      for (let x = b.minX + step / 2; x < b.maxX; x += step) {
        if (pointInPolygon([x, y], poly)) {
          yield [x, y];
        }
      }
    }
  }
}

function* along(path: readonly XY[], step: number): Generator<XY> {
  for (const [i, b] of path.entries()) {
    const a = path[i - 1] ?? b;
    const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
    for (let k = 1; k <= n; k++) {
      yield [a[0] + (k / n) * (b[0] - a[0]), a[1] + (k / n) * (b[1] - a[1])];
    }
  }
}

/** The index's rules: the overhead objects held across their water, and the blanks that give way marked. */
export const indexedRules = (
  rules: readonly RuleFeature[],
  cells: readonly CellInfo[],
  store: NodeStore
): RuleIndex => new RuleIndex(blanksGivenWay(spanOverhead(rules, store), cells, store));

/** `rules` with each blank that gives way marked, and no other. */
export function blanksGivenWay(
  rules: readonly RuleFeature[],
  cells: readonly CellInfo[],
  store: NodeStore
): RuleFeature[] {
  const overhead = new RuleIndex(rules.filter((f) => OVERHEAD.has(f.objectClass)));
  const givesWay = (f: RuleFeature): boolean => {
    const cell = cells[f.cellRef];
    const bounds = geomBounds(f.geom);
    const metre = groundToMercator(1, maxAbsLat(bounds));
    const offset = offsetOf(cell) * metre;
    const finer = overhead
      .near(expandRect(bounds, offset))
      .filter((g) => g.objectClass === f.objectClass && rank(cells[g.cellRef]) > rank(cell));
    const step = offset / STEPS;
    const near = offset - 1.25 * step;
    let wet = false;
    for (const p of finer.length === 0 ? [] : pointsOf(f.geom, step)) {
      if (inWater(store, p)) {
        const at: Rect = { minX: p[0], minY: p[1], maxX: p[0], maxY: p[1] };
        if (!finer.some((g) => geomRectDistance(g.geom, at, near) <= near)) {
          return false;
        }
        wet = true;
      }
    }
    return wet;
  };
  return rules.map((f) => {
    if (!OVERHEAD.has(f.objectClass)) {
      return f;
    }
    const { gaveWay: _was, ...own } = f;
    return f.clearance === undefined && givesWay(f) ? { ...own, gaveWay: true } : own;
  });
}
