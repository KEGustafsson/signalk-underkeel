import type { Rect, XY } from "./geo";
import type { Geom, PolygonGeom } from "./geometry";
import { pointInPolygon, segmentIntersectsRect, segmentRectSpan } from "./geometry";
import type { SeamEdge } from "./area-seam";
import {
  crossings,
  SEAM_TOLERANCE,
  seamAt,
  seamCuts,
  seamOpenAt,
  someInside,
  widestSeam,
  widestStated
} from "./area-seam";

export { SEAM_TOLERANCE, seamAt, widestSeam } from "./area-seam";

/** Whether areas together cover a rectangle, gaps of SEAM_TOLERANCE between them aside. */

/** Below this length (metres) an edge is not matched against its neighbours. */
const MIN_SHARED_EDGE = 1e-3;
/** Offset (metres) of the side probes from an edge's midpoint. */
const SIDE_PROBE = 1e-5;
const LEFT = 1;
const RIGHT = 2;

/**
 * An edge whose box lies farther than this (Mercator metres) from a rectangle
 * does not touch it: `segmentIntersectsRect` rounds past an edge's box by
 * about 1e-8 m.
 */
const TOUCH_MARGIN = 1e-3;

/**
 * The areas `areasCover` reads. Each edge handed over is tested as the walk
 * over all of them tests it, so an index that hands over only the edges near
 * a rectangle (spatial/polygon-index.ts) gives the same answer.
 */
export interface CoverAreas {
  readonly count: number;
  /**
   * The seam area k's cell states (`FeatureBase.seam`): the widest gap between its areas read
   * as a seam, Mercator metres. Undefined, or no `seamOf`: the cell states none, and a gap
   * beside its areas is a seam only within SEAM_TOLERANCE (`seamAt`).
   */
  seamOf?(k: number): number | undefined;
  /** Inside area k's outer ring and outside its holes, as `pointInPolygon`. */
  inside(k: number, x: number, y: number): boolean;
  /**
   * Calls `each` with edges a→b of area k's rings, a the vertex before b, until
   * it returns false: every edge whose box comes within `margin` of `r`, maybe
   * others, none twice. `a` and `b` may be reused once `each` returns.
   */
  edgesNear(k: number, r: Rect, margin: number, each: (a: XY, b: XY) => boolean): void;
}

/** Which sides of edge a→b, a before b, lie inside area k: LEFT | RIGHT bits. */
function interiorSides(a: XY, b: XY, len: number, areas: CoverAreas, k: number): number {
  const mx = (a[0] + b[0]) / 2;
  const my = (a[1] + b[1]) / 2;
  const nx = (-(b[1] - a[1]) / len) * SIDE_PROBE;
  const ny = ((b[0] - a[0]) / len) * SIDE_PROBE;
  return (
    (areas.inside(k, mx + nx, my + ny) ? LEFT : 0) | (areas.inside(k, mx - nx, my - ny) ? RIGHT : 0)
  );
}

/**
 * Adds the sides of every edge of area k that touches `r` to `sides`, keyed
 * by the edge with its endpoints in lexicographic order. False when an edge
 * is too short to probe.
 */
function collectEdges(areas: CoverAreas, k: number, r: Rect, sides: Map<string, number>): boolean {
  let probed = true;
  areas.edgesNear(k, r, TOUCH_MARGIN, (p, q) => {
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len === 0 || !segmentIntersectsRect(p, q, r)) {
      return true;
    }
    if (len < MIN_SHARED_EDGE) {
      probed = false;
      return false;
    }
    const [a, b] = p[0] < q[0] || (p[0] === q[0] && p[1] < q[1]) ? [p, q] : [q, p];
    const key = `${a[0]},${a[1]},${b[0]},${b[1]}`;
    sides.set(key, (sides.get(key) ?? 0) | interiorSides(a, b, len, areas, k));
    return true;
  });
  return probed;
}

/**
 * `outsideCovered` where an area states a seam. First along the line the edge's own seam out,
 * cut where it crosses an edge: a stretch whose middle lies in an area is covered all along
 * (the normal enters an area within the seam), and a stretch whose middle `seamOpenAt` finds
 * open shows the edge open. Only when every other stretch's middle is covered by what lies
 * farther or by a hairline are the stretches `seamCuts` gives looked at, each at its middle.
 */
function seamCovered(
  edge: SeamEdge,
  areas: CoverAreas,
  [t0, t1]: [number, number],
  seams: { reach: number; widest: number }
): boolean {
  const { a, b, len, outward } = edge;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const seam = seamAt(areas, edge.k);
  const nx = (-dy / len) * seam * outward;
  const ny = (dx / len) * seam * outward;
  const p: XY = [a[0] + dx * t0 + nx, a[1] + dy * t0 + ny];
  const q: XY = [a[0] + dx * t1 + nx, a[1] + dy * t1 + ny];
  const ts = crossings(p, q, areas);
  let settled = true;
  for (let i = 0; i + 1 < ts.length; i++) {
    // A stretch of no length, two crossings at one point, holds no water.
    if ((ts[i + 1] as number) <= (ts[i] as number)) {
      continue;
    }
    const m = ((ts[i] as number) + (ts[i + 1] as number)) / 2;
    if (someInside(areas, p[0] + (q[0] - p[0]) * m, p[1] + (q[1] - p[1]) * m)) {
      continue;
    }
    if (seamOpenAt(areas, edge, t0 + (t1 - t0) * m, seams)) {
      return false;
    }
    settled = false;
  }
  if (settled) {
    return true;
  }
  const cuts = [0, 1, ...seamCuts(areas, edge, t0, t1, seams.reach)].sort((x, y) => x - y);
  for (let i = 0; i + 1 < cuts.length; i++) {
    if ((cuts[i + 1] as number) <= (cuts[i] as number)) {
      continue;
    }
    const m = ((cuts[i] as number) + (cuts[i + 1] as number)) / 2;
    if (seamOpenAt(areas, edge, t0 + (t1 - t0) * m, seams)) {
      return false;
    }
  }
  return true;
}

/**
 * Whether the line SEAM_TOLERANCE off edge a→b of area k on its `outward` side lies in the
 * areas wherever the edge is in `r`: along that line the areas only start or stop where it
 * crosses one of their edges, so the midpoint between each pair of crossings decides its
 * stretch. Where an area states a seam (`stated`, the widest), the seams' own reading decides
 * instead (`area-seam.ts` `seamOpenAt`), on the stretches `seamCuts` gives.
 */
function outsideCovered(
  edge: SeamEdge,
  areas: CoverAreas,
  r: Rect,
  seams: { reach: number; widest: number } | undefined
): boolean {
  const { a, b, len, outward } = edge;
  const span = segmentRectSpan(a, b, r);
  if (!span) {
    return true;
  }
  const [t0, t1] = span;
  if (seams) {
    return seamCovered(edge, areas, [t0, t1], seams);
  }
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const nx = (-dy / len) * SEAM_TOLERANCE * outward;
  const ny = (dx / len) * SEAM_TOLERANCE * outward;
  const p: XY = [a[0] + dx * t0 + nx, a[1] + dy * t0 + ny];
  const q: XY = [a[0] + dx * t1 + nx, a[1] + dy * t1 + ny];
  const ts = crossings(p, q, areas);
  for (let i = 0; i + 1 < ts.length; i++) {
    const m = ((ts[i] as number) + (ts[i + 1] as number)) / 2;
    if (!someInside(areas, p[0] + (q[0] - p[0]) * m, p[1] + (q[1] - p[1]) * m)) {
      return false;
    }
  }
  return true;
}

/**
 * `areasCover` across seams: every edge touching `r` that bounds its own
 * area on one side has the areas, within SEAM_TOLERANCE, on the other, so no
 * boundary of the union, seams aside, crosses `r`. Then an edge touching it
 * puts it inside the union; with none, its centre decides.
 */
function coverAcrossSeams(areas: CoverAreas, r: Rect): boolean {
  // Gathered first: `outsideCovered` walks the areas' edges again.
  const bounds: SeamEdge[] = [];
  for (let k = 0; k < areas.count; k++) {
    areas.edgesNear(k, r, TOUCH_MARGIN, (a, b) => {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len === 0 || !segmentIntersectsRect(a, b, r)) {
        return true;
      }
      const sides = interiorSides(a, b, len, areas, k);
      // An edge with area on both sides of its own, or on neither (a spike), bounds nothing.
      if (sides === LEFT || sides === RIGHT) {
        const outward = sides === LEFT ? -1 : 1;
        bounds.push({ a: [a[0], a[1]], b: [b[0], b[1]], len, outward, k });
      }
      return true;
    });
  }
  const widest = widestStated(areas);
  const seams = widest === undefined ? undefined : { reach: widestSeam(areas), widest };
  for (const edge of bounds) {
    if (!outsideCovered(edge, areas, r, seams)) {
      return false;
    }
  }
  return bounds.length > 0 || someInside(areas, (r.minX + r.maxX) / 2, (r.minY + r.maxY) / 2);
}

/**
 * True only when the areas together cover the closed rectangle, gaps no
 * wider than SEAM_TOLERANCE aside. Where two polygons share each edge vertex
 * for vertex, every edge that touches the rectangle has area on both sides;
 * with no boundary of the union crossing the rectangle, its centre decides.
 * Otherwise each such edge is followed across, `SEAM_TOLERANCE` out, so an
 * edge split differently on each side, two areas that overlap, or a seam
 * narrower than that still cover. Callers read false as "not covered".
 */
export function areasCover(areas: CoverAreas, r: Rect): boolean {
  const sides = new Map<string, number>();
  let shared = true;
  for (let k = 0; k < areas.count && shared; k++) {
    shared = collectEdges(areas, k, r, sides);
  }
  if (shared && [...sides.values()].every((s) => s === (LEFT | RIGHT))) {
    return someInside(areas, (r.minX + r.maxX) / 2, (r.minY + r.maxY) / 2);
  }
  // One area alone has no seam: an edge of it touching the rectangle is the union's.
  return areas.count > 1 && coverAcrossSeams(areas, r);
}

/** The polygons as `areasCover` reads them, every edge walked. */
function walkedAreas(polys: readonly PolygonGeom[]): CoverAreas {
  return {
    count: polys.length,
    inside: (k, x, y) => pointInPolygon([x, y], polys[k] as PolygonGeom),
    edgesNear: (k, _r, _margin, each) => {
      const poly = polys[k] as PolygonGeom;
      for (const ring of [poly.outer, ...poly.holes]) {
        const n = ring.length;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          if (!each(ring[j] as XY, ring[i] as XY)) {
            return;
          }
        }
      }
    }
  };
}

/** `areasCover` over the polygons of `geoms`. */
export function areasCoverRect(geoms: readonly Geom[], r: Rect): boolean {
  const polys = geoms.flatMap((g) => (g.type === "polygon" ? g.polygons : []));
  return areasCover(walkedAreas(polys), r);
}
