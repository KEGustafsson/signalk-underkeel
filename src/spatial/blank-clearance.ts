import type { Rect } from "../foundation/geo";
import { expandRect, groundToMercator, maxAbsLat } from "../foundation/geo";
import type { Geom } from "../foundation/geometry";
import { geomBounds, geomContainsRect, geomRectDistance } from "../foundation/geometry";
import { isAdvisorySource } from "../ingest/advisory";
import type { CellInfo } from "../ingest/cells";
import { compilationSigma } from "../ingest/cells";
import type { RuleFeature } from "../ingest/rule-features";
import { OVERHEAD_CLASSES } from "../ingest/rule-features";
import type { NodeStore } from "./node-store";
import { spanOverhead } from "./overhead-span";
import { RuleIndex } from "./rules";

/**
 * Blank clearances that give way to a more detailed chart (plan §4.11, decision 2027-01-01, #141).
 * A small-scale cell often draws a bridge or a cable without the clearance the harbour cell
 * states, and a leg is held to every object over it, so the blank left the leg unverified. A
 * blank gives way where a cell of a larger band draws the same class of object at every part of it,
 * within the smaller cell's own drawing accuracy. A stated clearance never does, whatever
 * its cell, so no clearance is raised; and an object only the smaller cell draws keeps its blank.
 *
 * The object stays in the index, marked (`RuleFeature.gaveWay`), since a later build may take it
 * from there without the cell it gave way to; each build marks anew.
 */

/** The least and the most one cell's drawing is taken to be off another's, ground metres. */
const OFFSET_M = { min: 5, max: 100 } as const;

const OVERHEAD = new Set<string>(OVERHEAD_CLASSES);

/** A cell's precedence, as the pyramid build ranks it: its band, an advisory cell below all. */
const rank = (c: CellInfo | undefined): number =>
  isAdvisorySource(c?.source) ? 0 : (c?.band ?? 0);

/** 1 mm at the cell's compilation scale, within `OFFSET_M`. */
const offsetOf = (c: CellInfo | undefined): number =>
  Math.min(OFFSET_M.max, Math.max(OFFSET_M.min, 2 * compilationSigma(c?.compilationScale ?? 0)));

/** The halves of `from` to `to`; a point is its own only one. */
const halves = (from: number, to: number): [number, number][] => {
  const mid = (from + to) / 2;
  return from === to
    ? [[from, to]]
    : [
        [from, mid],
        [mid, to]
      ];
};

/** The quarters of a box; of one without width or height, as round a line along an axis, its halves. */
const quarters = ({ minX, minY, maxX, maxY }: Rect): Rect[] =>
  halves(minX, maxX).flatMap(([x0, x1]) =>
    halves(minY, maxY).map(([y0, y1]) => ({ minX: x0, minY: y0, maxX: x1, maxY: y1 }))
  );

/**
 * Whether every part of `geom` in `box` lies within `offset` of one of `others`: the box lies in
 * one (two bridges held across 2 km of open water: 0.1 s, 4 s without asking), or so near one that
 * all of it does; else its quarters are asked, down to boxes a quarter of the offset across, where
 * one still not near enough means no.
 */
function drawnBy(others: readonly Geom[], geom: Geom, box: Rect, offset: number): boolean {
  if (geomRectDistance(geom, box, 0) > 0 || others.some((g) => geomContainsRect(g, box))) {
    return true;
  }
  const across = Math.hypot(box.maxX - box.minX, box.maxY - box.minY);
  const near = offset - across;
  if (near >= 0 && others.some((g) => geomRectDistance(g, box, near) <= near)) {
    return true;
  }
  return across > offset / 4 && quarters(box).every((q) => drawnBy(others, geom, q, offset));
}

/** The index's rules: the overhead objects held across their water, and the blanks that give way marked. */
export const indexedRules = (
  rules: readonly RuleFeature[],
  cells: readonly CellInfo[],
  store: NodeStore
): RuleIndex => new RuleIndex(blanksGivenWay(spanOverhead(rules, store), cells));

/** `rules` with each blank that gives way marked, and no other. */
export function blanksGivenWay(
  rules: readonly RuleFeature[],
  cells: readonly CellInfo[]
): RuleFeature[] {
  const overhead = new RuleIndex(rules.filter((f) => OVERHEAD.has(f.objectClass)));
  const givesWay = (f: RuleFeature): boolean => {
    const cell = cells[f.cellRef];
    const bounds = geomBounds(f.geom);
    const offset = groundToMercator(offsetOf(cell), maxAbsLat(bounds));
    const finer = overhead
      .near(expandRect(bounds, offset))
      .filter((g) => g.objectClass === f.objectClass && rank(cells[g.cellRef]) > rank(cell))
      .map((g) => g.geom);
    return finer.length > 0 && drawnBy(finer, f.geom, bounds, offset);
  };
  return rules.map((f) => {
    if (!OVERHEAD.has(f.objectClass)) {
      return f;
    }
    const { gaveWay: _was, ...own } = f;
    return f.clearance === undefined && givesWay(f) ? { ...own, gaveWay: true } : own;
  });
}
