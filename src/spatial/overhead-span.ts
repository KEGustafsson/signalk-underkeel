import { maxOf } from "../foundation/arrays";
import type { XY } from "../foundation/geo";
import { MERCATOR_HALF_WORLD, mercatorYToLat, tileAt, tileSize } from "../foundation/geo";
import type { Geom } from "../foundation/geometry";
import type { RuleFeature } from "../ingest/rule-features";
import { cutAtAntimeridian, OVERHEAD_CLASSES } from "../ingest/rule-features";
import type { NodeStore } from "./node-store";
import { FLAGS } from "./node-store";

/**
 * Overhead objects held across the water they span (plan §4.11, decision 2026-12-07). A source
 * can draw a bridge or cable shorter than the water under it: an FTIA bridge is a 100 m stub
 * across the navigation line, or a 50 m disk. An unknown span is taken wide. At index build,
 * where land is known, an overhead line whose end lies in water is extended along its end
 * segment until it reaches land or leaves the chart coverage, at most SPAN_LIMIT_M per end. A
 * point in water, or a polygon whose every vertex lies in water, becomes the water seen from its
 * centre: RAYS rays, each as far, and the polygon of their ends holding the object's own extent.
 * A line end, a point or a polygon vertex on land or outside the coverage is left as drawn. Water
 * past ±180° is read on the far side, and the spanned object is cut there as at ingest.
 */

/** The farthest an overhead object is extended, ground metres. */
export const SPAN_LIMIT_M = 2000;
/** Rays a point or disk is grown along. */
const RAYS = 32;

const OVERHEAD = new Set<string>(OVERHEAD_CLASSES);

/**
 * Whether Mercator point `p` lies in charted water: in a tile of the pyramid with a finite depth
 * and full coverage. Land, a tile no chart covers, one with no charted depth and one whose block
 * is not loaded are not water.
 */
export function inWater(store: NodeStore, p: XY): boolean {
  // Past ±180° the tile is on the far side; `tileAt` would clamp it to this side's last.
  const world = 2 * MERCATOR_HALF_WORLD;
  const x = p[0] - world * Math.round(p[0] / world);
  for (let z = store.minZoom; z <= store.leafZoom; z++) {
    const t = tileAt(z, x, p[1]);
    const i = store.find(z, t.x, t.y);
    if (i < 0) {
      return false;
    }
    const v = store.values(i);
    // A parent holds the shallowest of its children and their flags OR'd: all water below.
    if (Number.isFinite(v.dMin) && (v.flags & FLAGS.NO_COVERAGE) === 0) {
      return true;
    }
    if (!store.isSplit(i) || store.standIn(i, z, t.x, t.y) !== undefined) {
      return false;
    }
  }
  return false;
}

/**
 * The first point from `from` along the unit Mercator direction `d` that is not in water,
 * stepping half a leaf tile, or the point `limit` Mercator metres out.
 */
function reach(store: NodeStore, from: XY, d: XY, limit: number): XY {
  const step = tileSize(store.leafZoom) / 2;
  for (let s = step; s < limit; s += step) {
    const p: XY = [from[0] + d[0] * s, from[1] + d[1] * s];
    if (!inWater(store, p)) {
      return p;
    }
  }
  return [from[0] + d[0] * limit, from[1] + d[1] * limit];
}

/** SPAN_LIMIT_M in Mercator metres at `p`. */
function limitAt(p: XY): number {
  return SPAN_LIMIT_M / Math.cos((mercatorYToLat(p[1]) * Math.PI) / 180);
}

/** The unit direction from `a` to `b`, undefined when they coincide. */
function unit(a: XY, b: XY): XY | undefined {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 0 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : undefined;
}

/** `coords` with the last point extended outward when it lies in water. */
function extendEnd(store: NodeStore, coords: readonly XY[]): XY[] {
  const end = coords[coords.length - 1] as XY;
  const before = [...coords].reverse().find((p) => p[0] !== end[0] || p[1] !== end[1]);
  const d = before && unit(before, end);
  return d && inWater(store, end) ? [...coords, reach(store, end, d, limitAt(end))] : [...coords];
}

/**
 * The water seen from `centre`, each of RAYS rays reaching land, the coverage edge or
 * SPAN_LIMIT_M, and holding the disk of `r0` Mercator metres: every ray at least r0 / cos(π/RAYS)
 * long, so the chord between two adjacent ray ends, both that far out, passes at least r0 from
 * the centre.
 */
function grown(store: NodeStore, centre: XY, r0: number): Geom {
  const limit = limitAt(centre);
  const least = r0 / Math.cos(Math.PI / RAYS);
  const outer = Array.from({ length: RAYS }, (_, k): XY => {
    const a = (2 * Math.PI * k) / RAYS;
    const d: XY = [Math.cos(a), Math.sin(a)];
    const p = reach(store, centre, d, limit);
    const r = Math.max(Math.hypot(p[0] - centre[0], p[1] - centre[1]), least);
    return [centre[0] + d[0] * r, centre[1] + d[1] * r];
  });
  return { type: "polygon", polygons: [{ outer, holes: [] }] };
}

/** `geom` held across the water it spans; `geom` itself when it reaches land at its ends. */
export function spanned(store: NodeStore, geom: Geom): Geom {
  if (geom.type === "line") {
    const coords = extendEnd(store, [...extendEnd(store, geom.coords)].reverse()).reverse();
    return coords.length === geom.coords.length ? geom : { type: "line", coords };
  }
  const vertices = geom.type === "point" ? [geom.p] : geom.polygons.flatMap((p) => p.outer);
  if (vertices.length === 0 || !vertices.every((v) => inWater(store, v))) {
    return geom;
  }
  const centre: XY = [
    vertices.reduce((s, v) => s + v[0], 0) / vertices.length,
    vertices.reduce((s, v) => s + v[1], 0) / vertices.length
  ];
  if (!inWater(store, centre)) {
    return geom;
  }
  const r0 = maxOf(vertices.map((v) => Math.hypot(v[0] - centre[0], v[1] - centre[1])));
  return grown(store, centre, r0);
}

/**
 * `rules` with every overhead object held across the water it spans (`spanned`), each part
 * within ±180°. A spanned object keeps the geometry as charted (`drawn`), and its parts past
 * the first are marked (`spanPart`): rules a build takes from a saved index are spanned again
 * from what was charted, never extended twice.
 */
export function spanOverhead(rules: readonly RuleFeature[], store: NodeStore): RuleFeature[] {
  return rules.flatMap((f): RuleFeature[] => {
    if (!OVERHEAD.has(f.objectClass)) {
      return [f];
    }
    if (f.spanPart) {
      return [];
    }
    const { drawn, spanPart: _part, ...own } = f;
    const charted = drawn ?? f.geom;
    const geom = spanned(store, charted);
    if (geom === charted) {
      return drawn ? [{ ...own, geom: charted }] : [f];
    }
    const [first, ...rest] = cutAtAntimeridian(geom);
    return first
      ? [
          { ...own, geom: first, drawn: charted },
          ...rest.map((g): RuleFeature => ({ ...own, geom: g, spanPart: true }))
        ]
      : [{ ...own, geom: charted }];
  });
}
