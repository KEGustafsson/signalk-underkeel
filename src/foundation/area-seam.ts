import type { CoverAreas } from "./area-cover";
import type { Rect, XY } from "./geo";

/**
 * Seams between areas (`CoverAreas`): a gap between two areas is no gap when it is no wider than
 * the seam of one of the two, the one its cell states (`CoverAreas.seamOf`, an Open Data Charts
 * cell's: its tiles are simplified apart) or SEAM_TOLERANCE.
 */

/**
 * Gaps between areas no wider than this, in Mercator metres (at most as
 * many metres on the ground), count as covered by `areasCoverRect`. Two
 * cells, or two quality zones, that meet along one line are often drawn
 * with their vertices split differently along it, or a few centimetres
 * apart: Rijkswaterstaat's Inland ENC cells 1R7WAD07 and 1R7WAD10 meet so,
 * and their CATZOC A1 and B zones leave a sliver under 10 cm. Read exactly,
 * every tile on such a seam had no coverage or no assessed survey.
 */
export const SEAM_TOLERANCE = 0.5;

/** How far beside an edge, Mercator metres, the water just past it is looked at. */
const BESIDE = 1e-5;

/** Where segment a→b crosses segment c→d, as a fraction along a→b; undefined when it does not. */
export function crossingAt(a: XY, b: XY, c: XY, d: XY): number | undefined {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const den = rx * sy - ry * sx;
  if (den === 0) {
    return undefined;
  }
  const qx = c[0] - a[0];
  const qy = c[1] - a[1];
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : undefined;
}

const boxOf = (p: XY, q: XY): Rect => ({
  minX: Math.min(p[0], q[0]),
  minY: Math.min(p[1], q[1]),
  maxX: Math.max(p[0], q[0]),
  maxY: Math.max(p[1], q[1])
});

/** Every fraction along p→q where it crosses an edge of the areas, with the edge's area. */
function edgeCrossings(p: XY, q: XY, areas: CoverAreas): { t: number; k: number }[] {
  const box = boxOf(p, q);
  const out: { t: number; k: number }[] = [];
  for (let k = 0; k < areas.count; k++) {
    areas.edgesNear(k, box, 0, (c, d) => {
      if (
        Math.max(c[0], d[0]) >= box.minX &&
        Math.min(c[0], d[0]) <= box.maxX &&
        Math.max(c[1], d[1]) >= box.minY &&
        Math.min(c[1], d[1]) <= box.maxY
      ) {
        const t = crossingAt(p, q, c, d);
        if (t !== undefined) {
          out.push({ t, k });
        }
      }
      return true;
    });
  }
  return out;
}

/** 0, 1 and every fraction along p→q where it crosses an edge of the areas, in order. */
export function crossings(p: XY, q: XY, areas: CoverAreas): number[] {
  return [0, 1, ...edgeCrossings(p, q, areas).map((c) => c.t)].sort((x, y) => x - y);
}

/**
 * Where p→q first crosses an edge of the areas: the fraction along it and the edge's area.
 * From a point in no area, that is where an area starts.
 */
function firstCrossing(p: XY, q: XY, areas: CoverAreas): { t: number; k: number } | undefined {
  let first: { t: number; k: number } | undefined;
  for (const c of edgeCrossings(p, q, areas)) {
    if (first === undefined || c.t < first.t) {
      first = c;
    }
  }
  return first;
}

export function someInside(areas: CoverAreas, x: number, y: number): boolean {
  for (let k = 0; k < areas.count; k++) {
    if (areas.inside(k, x, y)) {
      return true;
    }
  }
  return false;
}

/** The widest gap beside area k read as a seam: its cell's own, else SEAM_TOLERANCE. */
export const seamAt = (areas: CoverAreas, k: number): number => areas.seamOf?.(k) ?? SEAM_TOLERANCE;

/** Every seam the areas state, each once. */
function statedSeams(areas: CoverAreas): number[] {
  const out = new Set<number>();
  for (let k = 0; areas.seamOf && k < areas.count; k++) {
    const s = areas.seamOf(k);
    if (s !== undefined) {
      out.add(s);
    }
  }
  return [...out];
}

/** The widest seam any of the areas states, or undefined when none states one. */
export function widestStated(areas: CoverAreas): number | undefined {
  const seams = statedSeams(areas);
  return seams.length > 0 ? Math.max(...seams) : undefined;
}

/** The widest gap beside any of the areas read as a seam (`seamAt`). */
export const widestSeam = (areas: CoverAreas): number =>
  Math.max(SEAM_TOLERANCE, widestStated(areas) ?? SEAM_TOLERANCE);

/** The point of segment a–b nearest p. */
function nearestOn(p: XY, a: XY, b: XY): XY {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return [a[0] + dx * t, a[1] + dy * t];
}

/**
 * Whether (x, y), in none of the areas, lies in a hairline: a gap across it no wider than a
 * seam one of the two areas bounding it states (`CoverAreas.seamOf`). Where three areas meet
 * with a hairline between each two, the line followed across one seam crosses the next, and
 * its point there lies in a hairline, not open water. The gap is measured from the nearest edge
 * (within half the widest seam stated) straight away from it to the next edge, from every edge
 * at that distance, each with its own area's seam. Areas that state no seam read every gap
 * exactly.
 */
export function inHairline(areas: CoverAreas, x: number, y: number): boolean {
  const stated = widestStated(areas);
  if (stated === undefined) {
    return false;
  }
  const half = stated / 2;
  const p: XY = [x, y];
  const box: Rect = { minX: x - half, minY: y - half, maxX: x + half, maxY: y + half };
  let nearest: { d: number; c: XY; k: number }[] = [];
  for (let k = 0; k < areas.count; k++) {
    areas.edgesNear(k, box, 0, (a, b) => {
      const c = nearestOn(p, a, b);
      const d = Math.hypot(x - c[0], y - c[1]);
      const best = nearest[0]?.d ?? half;
      if (d < best) {
        nearest = [{ d, c, k }];
      } else if (d === best) {
        nearest.push({ d, c, k });
      }
      return true;
    });
  }
  return nearest.some((near) => {
    if (near.d === 0) {
      return true;
    }
    const own = areas.seamOf?.(near.k) ?? 0;
    const u: XY = [(x - near.c[0]) / near.d, (y - near.c[1]) / near.d];
    const far = stated - near.d;
    const hit = firstCrossing(p, [x + u[0] * far, y + u[1] * far], areas);
    return hit !== undefined && near.d + hit.t * far <= Math.max(own, areas.seamOf?.(hit.k) ?? 0);
  });
}

/** An edge of area k that bounds it on one side: the other side, `outward`, +1 left, −1 right. */
export interface SeamEdge {
  a: XY;
  b: XY;
  len: number;
  outward: number;
  k: number;
}

/** The unit normal of `e` on its outward side, and the point a fraction `t` along it. */
function frame(e: SeamEdge, t: number): { n: XY; f: XY } {
  const dx = e.b[0] - e.a[0];
  const dy = e.b[1] - e.a[1];
  return {
    n: [(-dy / e.len) * e.outward, (dx / e.len) * e.outward],
    f: [e.a[0] + dx * t, e.a[1] + dy * t]
  };
}

/**
 * Whether the water beside edge `e` of area k, at the fraction `t` along it, is open: no area
 * starts across the gap from it within a seam (`seamAt`) of the edge's area or of the area
 * entered, measured from the edge itself along its outward normal out to `reach`, the widest
 * seam of any area; and it is no hairline (`inHairline`) the line a seam out crosses between
 * two edges no farther apart than the widest seam stated (`widest`). A thin area within the seam
 * closes the gap however thin; a gap past the seam is open however near another area lies
 * beside it; a hairline is a cross-section, never a stretch of open water along the edge.
 */
export function seamOpenAt(
  areas: CoverAreas,
  e: SeamEdge,
  t: number,
  c: { reach: number; widest: number }
): boolean {
  const { n, f } = frame(e, t);
  const seam = seamAt(areas, e.k);
  const s: XY = [f[0] + n[0] * BESIDE, f[1] + n[1] * BESIDE];
  if (someInside(areas, s[0], s[1])) {
    return false;
  }
  const far = c.reach - BESIDE;
  const hit = firstCrossing(s, [s[0] + n[0] * far, s[1] + n[1] * far], areas);
  if (hit && BESIDE + hit.t * far <= Math.max(seam, seamAt(areas, hit.k))) {
    return false;
  }
  // The stretch of the line a seam out that holds t, between two of its crossings: a
  // cross-section no longer than the widest seam, so both lie within that of t.
  const w = c.widest / e.len;
  const lo = Math.max(0, t - w);
  const hi = Math.min(1, t + w);
  const p: XY = [
    e.a[0] + (e.b[0] - e.a[0]) * lo + n[0] * seam,
    e.a[1] + (e.b[1] - e.a[1]) * lo + n[1] * seam
  ];
  const q: XY = [
    e.a[0] + (e.b[0] - e.a[0]) * hi + n[0] * seam,
    e.a[1] + (e.b[1] - e.a[1]) * hi + n[1] * seam
  ];
  const ts = edgeCrossings(p, q, areas).map((x) => lo + (hi - lo) * x.t);
  const before = Math.max(...ts.filter((x) => x <= t));
  const after = Math.min(...ts.filter((x) => x >= t));
  const across =
    Number.isFinite(before) && Number.isFinite(after) && (after - before) * e.len <= c.widest;
  return !(across && inHairline(areas, f[0] + n[0] * seam, f[1] + n[1] * seam));
}

/** An area's edge near a seam edge's band, with its area's seam (`seamAt`). */
interface BandEdge {
  c: XY;
  d: XY;
  seam: number;
}

/** Stretch t0–t1 of edge `e` as a band out to `reach`: places in it, and its areas' edges. */
function bandOf(
  areas: CoverAreas,
  e: SeamEdge,
  [t0, t1]: [number, number],
  reach: number
): {
  at: (t: number, v: number) => XY;
  along: (x: number, y: number) => number;
  out: (x: number, y: number) => number;
  edges: BandEdge[];
} {
  const { n } = frame(e, 0);
  const dx = e.b[0] - e.a[0];
  const dy = e.b[1] - e.a[1];
  const at = (t: number, v: number): XY => [e.a[0] + dx * t + n[0] * v, e.a[1] + dy * t + n[1] * v];
  const along = (x: number, y: number): number =>
    (((x - e.a[0]) * dx + (y - e.a[1]) * dy) / (e.len * e.len) - t0) / (t1 - t0);
  const out = (x: number, y: number): number => (x - e.a[0]) * n[0] + (y - e.a[1]) * n[1];
  const corners = [at(t0, 0), at(t1, 0), at(t0, reach), at(t1, reach)];
  const box: Rect = {
    minX: Math.min(...corners.map((p) => p[0])),
    minY: Math.min(...corners.map((p) => p[1])),
    maxX: Math.max(...corners.map((p) => p[0])),
    maxY: Math.max(...corners.map((p) => p[1]))
  };
  // Only an edge reaching into the band: not wholly behind the edge, past `reach`, or beside
  // the stretch.
  const inBand = (c: XY, d: XY): boolean => {
    const [oc, od] = [out(c[0], c[1]), out(d[0], d[1])];
    const [mc, md] = [along(c[0], c[1]), along(d[0], d[1])];
    return !(
      (oc < 0 && od < 0) ||
      (oc > reach && od > reach) ||
      (mc < 0 && md < 0) ||
      (mc > 1 && md > 1)
    );
  };
  const edges: BandEdge[] = [];
  for (let k = 0; k < areas.count; k++) {
    const seam = seamAt(areas, k);
    areas.edgesNear(k, box, 0, (c, d) => {
      if (inBand(c, d)) {
        edges.push({ c: [c[0], c[1]], d: [d[0], d[1]], seam });
      }
      return true;
    });
  }
  return { at, along, out, edges };
}

/**
 * Where two band edges of areas with different seams cross: there the area entered first
 * changes, and with it the seam the gap is read by. Between areas of one seam, as every area of
 * one cell, it changes nothing.
 */
function seamCrossings(edges: readonly BandEdge[]): XY[] {
  const points: XY[] = [];
  if (new Set(edges.map((x) => x.seam)).size < 2) {
    return points;
  }
  edges.forEach(({ c, d, seam }, i) => {
    for (let o = i + 1; o < edges.length; o++) {
      const other = edges[o] as BandEdge;
      const t = other.seam === seam ? undefined : crossingAt(c, d, other.c, other.d);
      if (t !== undefined) {
        points.push([c[0] + (d[0] - c[0]) * t, c[1] + (d[1] - c[1]) * t]);
      }
    }
  });
  return points;
}

/**
 * The fractions along the stretch t0–t1 of edge `e` (0 to 1 of the stretch) between which
 * `seamOpenAt` holds alike: where the lines just beside the edge, at each seam's distance out
 * and at `reach` cross an area's edge (an area starting there, a gap passing a seam's width, a
 * hairline's bounds); where an area's vertex lies in the band out to `reach`; and where two
 * areas' edges cross in it (the area the normal enters first changes). Between two of them the
 * normal meets the same edge first, nearer or farther than each seam alike.
 */
export function seamCuts(
  areas: CoverAreas,
  e: SeamEdge,
  t0: number,
  t1: number,
  reach: number
): number[] {
  const { at, along, out, edges } = bandOf(areas, e, [t0, t1], reach);
  // Where the lines beside the edge, at each seam's distance out and at `reach`, cross them.
  const offsets = [...new Set([BESIDE, SEAM_TOLERANCE, ...statedSeams(areas), reach])].filter(
    (v) => v <= reach
  );
  const cuts: number[] = [];
  for (const v of offsets) {
    const p = at(t0, v);
    const q = at(t1, v);
    for (const { c, d } of edges) {
      const t = crossingAt(p, q, c, d);
      if (t !== undefined) {
        cuts.push(t);
      }
    }
  }
  // The band's vertices, and where its edges of different seams cross.
  for (const [x, y] of [...edges.flatMap(({ c, d }) => [c, d]), ...seamCrossings(edges)]) {
    const o = out(x, y);
    if (o >= 0 && o <= reach) {
      cuts.push(along(x, y));
    }
  }
  return cuts.filter((m) => m > 0 && m < 1);
}
