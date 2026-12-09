import type { Rect, XY } from "./geo";
import { emptyRect, extendRect } from "./geo";
import type { MeasuredPolygon } from "./rect-distance";
import {
  apartDistance,
  boundaryDistance,
  emptyPolygon,
  inEdges,
  lineDistance,
  measureLine,
  measurePolygon,
  pointRectDistance2,
  scratchLineDistance,
  scratchPolygon,
  segmentDistance2,
  segmentTouchesRect,
  span
} from "./rect-distance";

/**
 * Planar geometry in Web Mercator metres. Rings are implicitly closed; a
 * repeated closing vertex is harmless.
 */

export type Ring = readonly XY[];

export interface PolygonGeom {
  outer: Ring;
  holes: readonly Ring[];
}

export type Geom =
  | { type: "point"; p: XY }
  | { type: "line"; coords: readonly XY[] }
  | { type: "polygon"; polygons: readonly PolygonGeom[] };

/** Bounding box; for polygons the outer rings suffice, holes lie inside them. */
export function geomBounds(geom: Geom): Rect {
  const rect = emptyRect();
  if (geom.type === "point") {
    extendRect(rect, geom.p[0], geom.p[1]);
  } else if (geom.type === "line") {
    for (const p of geom.coords) {
      extendRect(rect, p[0], p[1]);
    }
  } else {
    for (const poly of geom.polygons) {
      for (const p of poly.outer) {
        extendRect(rect, p[0], p[1]);
      }
    }
  }
  return rect;
}

/** A copy of `geom` moved `dx` Mercator metres east. */
export function shiftGeom(geom: Geom, dx: number): Geom {
  const move = (p: XY): XY => [p[0] + dx, p[1]];
  if (geom.type === "point") {
    return { type: "point", p: move(geom.p) };
  }
  if (geom.type === "line") {
    return { type: "line", coords: geom.coords.map(move) };
  }
  return {
    type: "polygon",
    polygons: geom.polygons.map((poly) => ({
      outer: poly.outer.map(move),
      holes: poly.holes.map((h) => h.map(move))
    }))
  };
}

/** Even-odd ray cast; a point exactly on an edge may fall either side. */
export function pointInRing(p: XY, ring: Ring): boolean {
  return inRing(p[0], p[1], ring);
}

// The query hot path calls these per tile; scalar arguments keep it allocation-free.
// Math.hypot was 27 % of a look-ahead tick's allocation. Mercator metres (< 4e7)
// cannot overflow a square, and the query walk widens its reach by REACH_SLACK
// so a result 1 ulp above Math.hypot's still counts.

function inRing(x: number, y: number, ring: Ring): boolean {
  let inside = false;
  const n = ring.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = ring[i] as XY;
    const b = ring[j] as XY;
    if (a[1] > y !== b[1] > y) {
      const xCross = ((b[0] - a[0]) * (y - a[1])) / (b[1] - a[1]) + a[0];
      if (x < xCross) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function inPolygon(x: number, y: number, poly: PolygonGeom): boolean {
  if (!inRing(x, y, poly.outer)) {
    return false;
  }
  for (const hole of poly.holes) {
    if (inRing(x, y, hole)) {
      return false;
    }
  }
  return true;
}

/** Inside the outer ring and outside every hole. */
export function pointInPolygon(p: XY, poly: PolygonGeom): boolean {
  return inPolygon(p[0], p[1], poly);
}

function segmentDistance(x: number, y: number, a: XY, b: XY): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return Math.sqrt(segmentDistance2(x, y, a[0], a[1], dx, dy, dx * dx + dy * dy));
}

/** Distance from p to the closest point of segment a→b (a point segment when a = b). */
export function pointSegmentDistance(p: XY, a: XY, b: XY): number {
  return segmentDistance(p[0], p[1], a, b);
}

/** 0 inside or on the rectangle, else the distance to its nearest edge or corner. */
export function pointRectDistance(p: XY, r: Rect): number {
  return Math.sqrt(pointRectDistance2(p[0], p[1], r));
}

/** Liang–Barsky: does segment a→b touch the closed rectangle? */
export function segmentIntersectsRect(a: XY, b: XY, r: Rect): boolean {
  return segmentTouchesRect(a[0], a[1], b[0], b[1], r);
}

/** The fractions [t0, t1] of segment a→b that `segmentIntersectsRect` finds in `r`; undefined when it misses. */
export function segmentRectSpan(a: XY, b: XY, r: Rect): [number, number] | undefined {
  return segmentIntersectsRect(a, b, r) ? [span.t0, span.t1] : undefined;
}

function rectCorners(r: Rect): XY[] {
  return [
    [r.minX, r.minY],
    [r.maxX, r.minY],
    [r.maxX, r.maxY],
    [r.minX, r.maxY]
  ];
}

/** Shortest distance between segment a→b and a rectangle (0 when they touch). */
export function segmentRectDistance(a: XY, b: XY, r: Rect): number {
  if (segmentIntersectsRect(a, b, r)) {
    return 0;
  }
  return apartDistance(a[0], a[1], b[0], b[1], r);
}

function polygonBoundaryRectDistance(poly: PolygonGeom, r: Rect, limit: number): number {
  return boundaryDistance(scratchPolygon(poly), r, limit);
}

/**
 * `inPolygon` for a point, which off the outer ring's box is out without the
 * ray cast: at or above its top or below its bottom no edge straddles it,
 * and a crossing rounds past its sides by far less than the ROUNDING the box
 * is widened by, so beyond them every straddling edge crosses the ray or none
 * does.
 */
function inMeasured(x: number, y: number, m: MeasuredPolygon): boolean {
  if (!(y >= m.minY && y < m.maxY && x >= m.xLo && x <= m.xHi)) {
    return false;
  }
  // `inPolygon` over the laid-out edges: inside the outer ring and outside every hole.
  const { edges, ends, nonZero } = m;
  if (!inEdges(x, y, edges, 0, ends[0] as number, nonZero)) {
    return false;
  }
  for (let h = 1; h < ends.length; h++) {
    if (inEdges(x, y, edges, ends[h - 1] as number, ends[h] as number, nonZero)) {
      return false;
    }
  }
  return true;
}

function cornerInPolygon(r: Rect, m: MeasuredPolygon): boolean {
  return (
    inMeasured(r.minX, r.minY, m) ||
    inMeasured(r.maxX, r.minY, m) ||
    inMeasured(r.maxX, r.maxY, m) ||
    inMeasured(r.minX, r.maxY, m)
  );
}

/**
 * If no rectangle corner lies in the area, any overlap must cross the area's
 * boundary, so the boundary distance is exact.
 */
function measuredPolygonDistance(m: MeasuredPolygon, r: Rect, limit: number): number {
  return cornerInPolygon(r, m) ? 0 : boundaryDistance(m, r, limit);
}

/** Distance from a rectangle to the area of a polygon (0 when they overlap). */
export function polygonRectDistance(poly: PolygonGeom, r: Rect, limit = Infinity): number {
  return measuredPolygonDistance(scratchPolygon(poly), r, limit);
}

/**
 * Shortest distance from a rectangle to a geometry, in Mercator metres.
 * Distances greater than `limit` may be reported as Infinity, which lets
 * callers that only compare against a threshold skip far segments.
 */
export function geomRectDistance(geom: Geom, r: Rect, limit = Infinity): number {
  if (geom.type === "point") {
    return pointRectDistance(geom.p, r);
  }
  if (geom.type === "line") {
    return scratchLineDistance(geom.coords, r, limit);
  }
  let d = Infinity;
  for (const poly of geom.polygons) {
    d = Math.min(d, measuredPolygonDistance(scratchPolygon(poly), r, Math.min(limit, d)));
    if (d === 0) {
      break;
    }
  }
  return d;
}

/** A geometry laid out once for the many `measuredRectDistance` calls of a query walk. */
export interface MeasuredGeom {
  geom: Geom;
  polygons: MeasuredPolygon[];
  /** A line's edges; empty for a point or polygons. */
  line: Float64Array;
}

/** The edges of a geometry that is no line: none, and nothing writes to it. */
const NO_LINE = new Float64Array(0);

/**
 * Lays out a footprint `geom` for `measuredRectDistance`. A footprint's polygons hold a point
 * by the non-zero winding rule; a chart area's (`geomRectDistance`) by even-odd.
 */
export function measureGeom(geom: Geom): MeasuredGeom {
  return {
    geom,
    polygons:
      geom.type === "polygon"
        ? geom.polygons.map((p) => measurePolygon(p, emptyPolygon(), true))
        : [],
    line: geom.type === "line" ? measureLine(geom.coords) : NO_LINE
  };
}

/** The geometry of a layout that holds none. */
const NO_GEOM: Geom = { type: "polygon", polygons: [] };

/** A layout of nothing, for `measureGeomInto` to lay a geometry out in. */
export function emptyMeasured(): MeasuredGeom {
  return { geom: NO_GEOM, polygons: [], line: NO_LINE };
}

/** A layout kept for reuse holds at most this many polygons, each of at most this many edge values. */
const KEPT_POLYGONS = 8;
const KEPT_EDGE_VALUES = 4096 * 9;

/**
 * `measureGeom` laid out in `into`, which it returns: the polygon layouts and edge arrays
 * `into` holds from the geometry before are written over, so a caller that measures one
 * footprint after another allocates none. A geometry of many polygons, or a polygon of many
 * edges, is laid out afresh and not kept past the next call.
 */
export function measureGeomInto(geom: Geom, into: MeasuredGeom): MeasuredGeom {
  if (geom.type !== "polygon" || geom.polygons.length > KEPT_POLYGONS) {
    // Nothing of the geometry laid out before is kept: neither its layouts nor its coordinates.
    into.polygons.length = 0;
    into.geom = NO_GEOM;
    return measureGeom(geom);
  }
  const n = geom.polygons.length;
  for (let k = 0; k < n; k++) {
    const held = into.polygons[k];
    const reuse = held !== undefined && held.edges.length <= KEPT_EDGE_VALUES;
    into.polygons[k] = measurePolygon(
      geom.polygons[k] as PolygonGeom,
      reuse ? held : emptyPolygon(),
      true
    );
  }
  into.polygons.length = n;
  into.geom = geom;
  into.line = NO_LINE;
  return into;
}

/** `geomRectDistance` of the geometry `m` was measured from. */
export function measuredRectDistance(m: MeasuredGeom, r: Rect, limit = Infinity): number {
  const geom = m.geom;
  if (geom.type === "point") {
    return pointRectDistance(geom.p, r);
  }
  if (geom.type === "line") {
    return lineDistance(m.line, r, limit);
  }
  let d = Infinity;
  for (const poly of m.polygons) {
    d = Math.min(d, measuredPolygonDistance(poly, r, Math.min(limit, d)));
    if (d === 0) {
      break;
    }
  }
  return d;
}

/**
 * True only when the rectangle lies wholly inside one polygon of the area.
 * A rectangle spanning two touching polygons returns false; callers treat
 * false as "subdivide", so a false negative costs work, never safety.
 */
export function geomContainsRect(geom: Geom, r: Rect): boolean {
  if (geom.type !== "polygon") {
    return false;
  }
  const corners = rectCorners(r);
  return geom.polygons.some(
    (poly) =>
      corners.every((c) => pointInPolygon(c, poly)) && polygonBoundaryRectDistance(poly, r, 0) > 0
  );
}

/** All four corners of `r` lie within `d` of segment a→b. */
function cornersNearSegment(r: Rect, a: XY, b: XY, d: number): boolean {
  return (
    segmentDistance(r.minX, r.minY, a, b) <= d &&
    segmentDistance(r.maxX, r.minY, a, b) <= d &&
    segmentDistance(r.maxX, r.maxY, a, b) <= d &&
    segmentDistance(r.minX, r.maxY, a, b) <= d
  );
}

function pathHoldsRect(coords: readonly XY[], closed: boolean, r: Rect, d: number): boolean {
  const n = coords.length;
  for (let i = closed ? 0 : 1; i < n; i++) {
    if (cornersNearSegment(r, coords[i === 0 ? n - 1 : i - 1] as XY, coords[i] as XY, d)) {
      return true;
    }
  }
  return false;
}

/**
 * True only when every point of the rectangle lies within `d` of the
 * geometry: inside one of its polygons, or with all four corners within `d`
 * of one vertex or one edge. A disc or a capsule is convex, so it then
 * holds the whole rectangle. False costs a caller work, never safety.
 */
export function rectWithin(geom: Geom, r: Rect, d: number): boolean {
  if (geom.type === "point") {
    return cornersNearSegment(r, geom.p, geom.p, d);
  }
  if (geom.type === "line") {
    return d > 0 && pathHoldsRect(geom.coords, false, r, d);
  }
  for (const poly of geom.polygons) {
    const inside =
      inPolygon(r.minX, r.minY, poly) &&
      inPolygon(r.maxX, r.minY, poly) &&
      inPolygon(r.maxX, r.maxY, poly) &&
      inPolygon(r.minX, r.maxY, poly) &&
      polygonBoundaryRectDistance(poly, r, 0) > 0;
    if (inside || (d > 0 && pathHoldsRect(poly.outer, true, r, d))) {
      return true;
    }
  }
  return false;
}

/**
 * `rectWithin` of the geometry `m` was measured from, at the same answer: a polygon's boundary
 * is read from the layout `m` holds, where `rectWithin` lays it out again for every rectangle.
 */
export function measuredRectWithin(m: MeasuredGeom, r: Rect, d: number): boolean {
  const geom = m.geom;
  if (geom.type !== "polygon") {
    return rectWithin(geom, r, d);
  }
  for (let k = 0; k < geom.polygons.length; k++) {
    const poly = geom.polygons[k] as PolygonGeom;
    const mp = m.polygons[k] as MeasuredPolygon;
    // The corners by the layout's own rule, as `measuredRectDistance` reads them.
    const inside =
      inMeasured(r.minX, r.minY, mp) &&
      inMeasured(r.maxX, r.minY, mp) &&
      inMeasured(r.maxX, r.maxY, mp) &&
      inMeasured(r.minX, r.maxY, mp) &&
      boundaryDistance(mp, r, 0) > 0;
    if (inside || (d > 0 && pathHoldsRect(poly.outer, true, r, d))) {
      return true;
    }
  }
  return false;
}

function turn(a: XY, b: XY, c: XY): number {
  return Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
}

/** c, known to be on the line through a and b, lies within the segment's box. */
function onSegment(a: XY, b: XY, c: XY): boolean {
  return (
    Math.min(a[0], b[0]) <= c[0] &&
    c[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= c[1] &&
    c[1] <= Math.max(a[1], b[1])
  );
}

/** Segments a→b and c→d share a point, an end touching included. */
function segmentsTouch(a: XY, b: XY, c: XY, d: XY): boolean {
  const [t1, t2, t3, t4] = [turn(a, b, c), turn(a, b, d), turn(c, d, a), turn(c, d, b)];
  if (t1 !== t2 && t3 !== t4) {
    return true;
  }
  return (
    (t1 === 0 && onSegment(a, b, c)) ||
    (t2 === 0 && onSegment(a, b, d)) ||
    (t3 === 0 && onSegment(c, d, a)) ||
    (t4 === 0 && onSegment(c, d, b))
  );
}

/** Edge b→c turns straight back along a→b. */
function foldsBack(a: XY, b: XY, c: XY): boolean {
  return turn(a, b, c) === 0 && (a[0] - b[0]) * (c[0] - b[0]) + (a[1] - b[1]) * (c[1] - b[1]) > 0;
}

/**
 * The implicitly closed `ring` crosses, touches or runs back along itself: two edges that are not
 * neighbours share a point, or one edge folds back along the one before. A repeated vertex is
 * skipped; a ring left with fewer than three vertices (one point, or out to a point and back)
 * encloses nothing and runs back along itself. O(n²) in the vertices.
 */
export function ringSelfIntersects(ring: Ring): boolean {
  const pts = ring.filter((p, i) => {
    const q = ring[(i + ring.length - 1) % ring.length] as XY;
    return p[0] !== q[0] || p[1] !== q[1];
  });
  const n = pts.length;
  if (n < 3) {
    return true;
  }
  const at = (i: number): XY => pts[i % n] as XY;
  for (let i = 0; i < n; i++) {
    if (foldsBack(at(i), at(i + 1), at(i + 2))) {
      return true;
    }
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) {
        continue;
      }
      if (segmentsTouch(at(i), at(i + 1), at(j), at(j + 1))) {
        return true;
      }
    }
  }
  return false;
}
