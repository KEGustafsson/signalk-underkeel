import type { Rect, XY } from "../foundation/geo";
import { expandRect, groundToMercator, maxAbsLat } from "../foundation/geo";
import type { Geom } from "../foundation/geometry";
import { geomBounds, geomRectDistance } from "../foundation/geometry";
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

/** The most one cell's drawing is taken to be off another's, ground metres. */
const MAX_OFFSET_M = 100;
/** The least, for objects both cells draw in one place: their points differ by rounding. */
const MIN_OFFSET_M = 1;
/** Ground metres between the points an object is looked at, about a leaf tile. */
const SAMPLE_M = 20;

const OVERHEAD = new Set<string>(OVERHEAD_CLASSES);

/** A cell's precedence, as the pyramid build ranks it: its band, an advisory cell below all. */
const rank = (c: CellInfo | undefined): number =>
  isAdvisorySource(c?.source) ? 0 : (c?.band ?? 0);

/** 1 mm at the cell's compilation scale, within the bounds above. */
const offsetOf = (c: CellInfo | undefined): number =>
  Math.min(MAX_OFFSET_M, Math.max(MIN_OFFSET_M, 2 * compilationSigma(c?.compilationScale ?? 0)));

const pathsOf = (geom: Geom): readonly (readonly XY[])[] => {
  if (geom.type === "point") {
    return [[geom.p]];
  }
  return geom.type === "line"
    ? [geom.coords]
    : geom.polygons.flatMap((p) => [p.outer, ...p.holes].map((r) => [...r, r[0] as XY]));
};

/** The points along `geom`'s lines and outlines, at most `step` apart. */
function pointsAlong(geom: Geom, step: number): XY[] {
  return pathsOf(geom).flatMap((path) =>
    path.flatMap((b, i): XY[] => {
      const a = path[i - 1] ?? b;
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / step));
      return Array.from({ length: n }, (_, k): XY => {
        const t = (k + 1) / n;
        return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
      });
    })
  );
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
    if (finer.length === 0) {
      return false;
    }
    const wet = pointsAlong(f.geom, SAMPLE_M * metre).filter((p) => inWater(store, p));
    const at = ([x, y]: XY): Rect => ({ minX: x, minY: y, maxX: x, maxY: y });
    return (
      wet.length > 0 &&
      wet.every((p) => finer.some((g) => geomRectDistance(g.geom, at(p), offset) <= offset))
    );
  };
  return rules.map((f) => {
    if (!OVERHEAD.has(f.objectClass)) {
      return f;
    }
    const { gaveWay: _was, ...own } = f;
    return f.clearance === undefined && givesWay(f) ? { ...own, gaveWay: true } : own;
  });
}
