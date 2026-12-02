import type { XY } from "../foundation/geo";
import type { PolygonGeom } from "../foundation/geometry";
import { pointInPolygon } from "../foundation/geometry";
import type { Grid, Path } from "./fairway-grid";
import { centreOf, degree, emptyGrid, extent, fill, thin, trace } from "./fairway-grid";
import type { GeoJsonFeatureCollection } from "./s57-geojson";
import type { Bbox } from "./wfs-fetch";

/**
 * Centre lines of a cell's fairway areas, for charts that carry the areas but no navigation
 * lines (Open Data Charts, `ingest/odc.ts`). A planner threads a swept fairway a few tens of
 * metres wide only along a line, since its search squares are wider than the water a leg
 * there may cross. The lines are a preference, never a depth: every leg along them is still
 * checked against the depths, and one that does not pass is not taken.
 *
 * The areas are joined into one network by drawing them on a grid of CENTRE_CELL squares, any
 * square an area touches marked, so tile pieces and neighbouring areas meet and a channel
 * narrower than a square stays connected (`fairway-grid.ts`). The marked squares are thinned to
 * lines one square wide, traced into lines between junctions and ends, and the short branches a
 * thinning leaves at corners are pruned. Each point of a line is then moved onto the middle of
 * the water across it, measured against the areas themselves, where they reach at most NARROW
 * on each side.
 */

type Position = number[];

/** Side of the grid squares the areas are joined on, metres. */
export const CENTRE_CELL = 8;
/** The grid holds at most this many squares; past it the squares are coarser. */
const MAX_CELLS = 16_000_000;
/** A point is centred where the water reaches at most this far on each side of it, metres. */
export const NARROW = 60;
/** A branch to an end is a spur when shorter than the water is wide at its junction, up to this, metres. */
const SPUR = 4 * NARROW;
/** A centred segment whose middle lies farther than this from the water's middle is split, metres. */
const SPLIT = 1;
/** Halvings of a segment while centring, at most. */
const SPLIT_DEPTH = 6;
/** Steps of a crossing's search for the water's edge, metres, and bisections after it. */
const EDGE_STEP = 2;
const EDGE_BISECT = 6;
/** Side of the squares the areas are looked up by, metres. */
const BUCKET = 250;
const METRES_PER_DEGREE = 111_320;

/**
 * The layer the centre lines are written to: a recommended track, one way, with no design
 * draft, which a planner keeps to (`ingest/rule-features.ts`).
 */
export const FAIRWAY_LINES = "RECTRC";
/** What a derived centre line says of itself. */
export const FAIRWAY_LINE_INFORM =
  "centre line of the charts' dredged and swept areas, derived; not a charted track";

/** A local plane: metres east and north of the box's south-west corner. */
interface Frame {
  w: number;
  s: number;
  kx: number;
  ky: number;
}

const frameOf = (bbox: Bbox): Frame => ({
  w: bbox[0],
  s: bbox[1],
  kx: METRES_PER_DEGREE * Math.cos((((bbox[1] + bbox[3]) / 2) * Math.PI) / 180),
  ky: METRES_PER_DEGREE
});
const toXY = (f: Frame, p: Position): XY => [
  ((p[0] as number) - f.w) * f.kx,
  ((p[1] as number) - f.s) * f.ky
];
const toLonLat = (f: Frame, [x, y]: XY): Position => [
  Math.round((f.w + x / f.kx) * 1e7) / 1e7,
  Math.round((f.s + y / f.ky) * 1e7) / 1e7
];

/** The areas, looked up by the squares their boxes meet. */
class Areas {
  private readonly buckets = new Map<number, number[]>();
  private readonly boxes: [number, number, number, number][];

  constructor(readonly polys: PolygonGeom[]) {
    this.boxes = polys.map((p) => {
      return extent(p.outer);
    });
    this.boxes.forEach(([x0, y0, x1, y1], i) => {
      for (let by = Math.floor(y0 / BUCKET); by <= Math.floor(y1 / BUCKET); by++) {
        for (let bx = Math.floor(x0 / BUCKET); bx <= Math.floor(x1 / BUCKET); bx++) {
          const key = by * 1_000_003 + bx;
          const list = this.buckets.get(key) ?? [];
          list.push(i);
          this.buckets.set(key, list);
        }
      }
    });
  }

  inside(x: number, y: number): boolean {
    const list = this.buckets.get(Math.floor(y / BUCKET) * 1_000_003 + Math.floor(x / BUCKET));
    return (list ?? []).some((i) => {
      const [x0, y0, x1, y1] = this.boxes[i] as [number, number, number, number];
      const inBox = x >= x0 && x <= x1 && y >= y0 && y <= y1;
      return inBox && pointInPolygon([x, y], this.polys[i] as PolygonGeom);
    });
  }
}

/** How far from p along unit u the areas go on, metres; Infinity past `reach`. */
function edge(areas: Areas, p: XY, u: XY, reach: number): number {
  const at = (d: number): boolean => areas.inside(p[0] + u[0] * d, p[1] + u[1] * d);
  let inside = 0;
  let out = EDGE_STEP;
  while (out <= reach + EDGE_STEP && at(out)) {
    inside = out;
    out += EDGE_STEP;
  }
  if (out > reach + EDGE_STEP) {
    return Infinity;
  }
  for (let k = 0; k < EDGE_BISECT; k++) {
    const mid = (inside + out) / 2;
    [inside, out] = at(mid) ? [mid, out] : [inside, mid];
  }
  return (inside + out) / 2;
}

/**
 * The middle of the water across direction d at p, where p lies in the areas and they end
 * within NARROW on both sides; else p itself.
 */
function centred(areas: Areas, p: XY, d: XY): XY {
  const len = Math.hypot(d[0], d[1]);
  if (len === 0 || !areas.inside(p[0], p[1])) {
    return p;
  }
  const u: XY = [-d[1] / len, d[0] / len];
  const left = edge(areas, p, u, NARROW);
  const right = edge(areas, p, [-u[0], -u[1]], NARROW);
  if (left === Infinity || right === Infinity) {
    return p;
  }
  const shift = (left - right) / 2;
  return [p[0] + u[0] * shift, p[1] + u[1] * shift];
}

/**
 * Douglas–Peucker over `pts`, its ends kept, within `tol` metres. A closed line (a loop round an
 * island, its ends one point) is split at its point farthest from the ends and each half
 * simplified: measured from a base of no length, every point would lie on it and go.
 */
export function simplify(pts: XY[], tol: number): XY[] {
  const first = pts[0] as XY;
  const last = pts[pts.length - 1] as XY;
  if (pts.length > 2 && first[0] === last[0] && first[1] === last[1]) {
    const far = pts.reduce(
      (best, p, k) =>
        Math.hypot(p[0] - first[0], p[1] - first[1]) > best.d
          ? { k, d: Math.hypot(p[0] - first[0], p[1] - first[1]) }
          : best,
      { k: 0, d: -1 }
    ).k;
    return far === 0
      ? pts
      : [...simplify(pts.slice(0, far + 1), tol), ...simplify(pts.slice(far), tol).slice(1)];
  }
  return openSimplified(pts, tol);
}

/** Douglas–Peucker over an open line. */
function openSimplified(pts: XY[], tol: number): XY[] {
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [i, j] = stack.pop() as [number, number];
    const a = pts[i] as XY;
    const b = pts[j] as XY;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    let far = -1;
    let at = -1;
    for (let k = i + 1; k < j; k++) {
      const p = pts[k] as XY;
      const d = Math.abs((p[0] - a[0]) * (b[1] - a[1]) - (p[1] - a[1]) * (b[0] - a[0])) / len;
      [far, at] = d > far ? [d, k] : [far, at];
    }
    if (far > tol) {
      keep[at] = 1;
      stack.push([i, at], [at, j]);
    }
  }
  return pts.filter((_, k) => keep[k]);
}

/**
 * `line`'s inner points centred, its ends as they are, and points added where a segment's
 * middle lies off the water's.
 */
function centreLine(areas: Areas, line: XY[]): XY[] {
  const last = line.length - 1;
  const pts = line.map((p, k) => {
    const a = line[Math.max(0, k - 1)] as XY;
    const b = line[Math.min(last, k + 1)] as XY;
    return k === 0 || k === last ? p : centred(areas, p, [b[0] - a[0], b[1] - a[1]]);
  });
  const out: XY[] = [pts[0] as XY];
  const split = (a: XY, b: XY, depth: number): void => {
    const m: XY = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const c = centred(areas, m, [b[0] - a[0], b[1] - a[1]]);
    if (depth < SPLIT_DEPTH && Math.hypot(c[0] - m[0], c[1] - m[1]) > SPLIT) {
      split(a, c, depth + 1);
      out.push(c);
      split(c, b, depth + 1);
    }
  };
  for (let k = 1; k <= last; k++) {
    split(pts[k - 1] as XY, pts[k] as XY, 0);
    out.push(pts[k] as XY);
  }
  return out;
}

/** The narrowest the water is across square p's centre, eight ways, SPUR at most. */
function widthAt(g: Grid, areas: Areas, p: number): number {
  const here = centreOf(g, p);
  let w = SPUR;
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 8;
    const u: XY = [Math.cos(a), Math.sin(a)];
    w = Math.min(w, edge(areas, here, u, SPUR) + edge(areas, here, [-u[0], -u[1]], SPUR));
  }
  return w;
}

/**
 * The traced lines less the short branches thinning leaves at an area's corners and ends: a
 * line from a junction to an end shorter than the water is wide at the junction (`widthAt`),
 * and four squares at least. Repeated, since a pruned branch can leave another.
 */
function prune(g: Grid, paths: Path[], areas: Areas): Path[] {
  const widths = new Map<number, number>();
  const width = (p: number): number => {
    const w = widths.get(p) ?? widthAt(g, areas, p);
    widths.set(p, w);
    return w;
  };
  let live = paths;
  for (let again = true; again;) {
    again = false;
    const kept: Path[] = [];
    for (const path of live) {
      const end = path[path.length - 1] as number;
      const toJunction = degree(g, path[0] as number) === 1 ? [...path].reverse() : path;
      const branch = (degree(g, path[0] as number) === 1) !== (degree(g, end) === 1);
      const length = (path.length - 1) * g.cell;
      if (branch && length < Math.max(4 * g.cell, width(toJunction[0] as number))) {
        // Off the grid but for the junction, whose lines are traced again.
        toJunction.slice(1).forEach((p) => (g.on[p] = 0));
        again = true;
      } else {
        kept.push(path);
      }
    }
    live = again ? trace(g) : kept;
  }
  return live;
}

/** Every vertex of the polygons' outer rings, one at a time: no copy of them all. */
function* outerVertices(polys: readonly PolygonGeom[]): Generator<XY> {
  for (const p of polys) {
    yield* p.outer;
  }
}

/** The grid over the polygons within the box, in squares of `cell` or coarser; none if none meet it. */
function gridOver(polys: PolygonGeom[], bbox: Bbox, f: Frame, cell: number): Grid | undefined {
  const [bx1, by1] = toXY(f, [bbox[2], bbox[3]]);
  const [x0, y0, x1, y1] = extent(outerVertices(polys));
  const lo: XY = [Math.max(0, x0), Math.max(0, y0)];
  const hi: XY = [Math.min(bx1, x1), Math.min(by1, y1)];
  if (!(lo[0] < hi[0] && lo[1] < hi[1])) {
    return undefined;
  }
  let c = cell;
  while (((hi[0] - lo[0]) / c + 4) * ((hi[1] - lo[1]) / c + 4) > MAX_CELLS) {
    c *= 1.5;
  }
  const g = emptyGrid(lo, hi, c);
  polys.forEach((p) => fill(g, p));
  return g;
}

/** Each traced path as a centred line, a junction's or end's point shared by every line there. */
function linesOf(g: Grid, paths: Path[], areas: Areas): XY[][] {
  const ends = new Map<number, XY>();
  const endPoint = (p: number, next: number): XY => {
    const here = centreOf(g, p);
    const other = centreOf(g, next);
    const q =
      ends.get(p) ??
      (degree(g, p) === 1 ? centred(areas, here, [here[0] - other[0], here[1] - other[1]]) : here);
    ends.set(p, q);
    return q;
  };
  return paths.map((path) => {
    const pts = simplify(
      path.map((p) => centreOf(g, p)),
      g.cell / 2
    );
    const last = path.length - 1;
    pts[0] = endPoint(path[0] as number, path[1] as number);
    pts[pts.length - 1] = endPoint(path[last] as number, path[last - 1] as number);
    return centreLine(areas, pts);
  });
}

/**
 * The centre lines of `areas` (polygons, each its rings in lon/lat, exterior first) within
 * `bbox`, in lon/lat: lines between junctions and ends, a junction's point shared by every line
 * meeting there. None for no areas.
 */
export function fairwayCentreLines(
  areas: readonly Position[][][],
  bbox: Bbox,
  cell = CENTRE_CELL
): Position[][] {
  const f = frameOf(bbox);
  const polys: PolygonGeom[] = areas
    .filter((rings) => (rings[0]?.length ?? 0) >= 4)
    .map((rings) => ({
      outer: (rings[0] as Position[]).map((p) => toXY(f, p)),
      holes: rings.slice(1).map((r) => r.map((p) => toXY(f, p)))
    }));
  const g = polys.length > 0 ? gridOver(polys, bbox, f, cell) : undefined;
  if (!g) {
    return [];
  }
  thin(g);
  const index = new Areas(polys);
  return linesOf(g, prune(g, trace(g), index), index).map((l) => l.map((p) => toLonLat(f, p)));
}

/** The centre lines of `areas` as the cell's FAIRWAY_LINES layer; undefined for none. */
export function fairwayLineLayer(
  areas: readonly Position[][][],
  bbox: Bbox
): GeoJsonFeatureCollection | undefined {
  const lines = fairwayCentreLines(areas, bbox);
  if (lines.length === 0) {
    return undefined;
  }
  return {
    type: "FeatureCollection",
    features: lines.map((coordinates) => ({
      type: "Feature",
      geometry: { type: "LineString", coordinates },
      properties: { INFORM: FAIRWAY_LINE_INFORM }
    }))
  } as GeoJsonFeatureCollection;
}
