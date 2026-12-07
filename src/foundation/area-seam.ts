import { maxOf, minOf } from "./arrays";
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

/** The widest seam (`seamAt`) of the areas holding (x, y); undefined where none holds it. */
function seamHolding(areas: CoverAreas, x: number, y: number): number | undefined {
  let seam: number | undefined;
  for (let k = 0; k < areas.count; k++) {
    if (areas.inside(k, x, y)) {
      seam = Math.max(seam ?? 0, seamAt(areas, k));
    }
  }
  return seam;
}

/**
 * Where p→q, from a point in no area, first enters one: the fraction along it, and the widest
 * seam of the areas it enters. A crossing past which the line is in no area, as where it only
 * touches a vertex, enters none.
 */
function firstEntry(p: XY, q: XY, areas: CoverAreas): { t: number; seam: number } | undefined {
  const step = BESIDE / Math.hypot(q[0] - p[0], q[1] - p[1]);
  const ts = [...new Set(edgeCrossings(p, q, areas).map((c) => c.t))].sort((x, y) => x - y);
  for (const t of ts) {
    const u = Math.min(1, t + step);
    const seam = seamHolding(areas, p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u);
    if (seam !== undefined) {
      return { t, seam };
    }
  }
  return undefined;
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
  return seams.length > 0 ? maxOf(seams) : undefined;
}

/** The widest gap beside any of the areas read as a seam (`seamAt`). */
export const widestSeam = (areas: CoverAreas): number =>
  Math.max(SEAM_TOLERANCE, widestStated(areas) ?? SEAM_TOLERANCE);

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
 * The seam an edge's gap is read by on its own side, at `f`: the widest of the areas just inside
 * it there. A coincident copy of a boundary, stating no seam or another, then reads it alike
 * whichever comes first.
 */
function ownSeam(areas: CoverAreas, e: SeamEdge, f: XY, n: XY): number {
  return seamHolding(areas, f[0] - n[0] * BESIDE, f[1] - n[1] * BESIDE) ?? seamAt(areas, e.k);
}

/**
 * The stretch of the line `seam` out from edge `e` that holds the fraction `t` (in no area),
 * between where it leaves an area before t and enters one after it, each with the widest seam
 * of the areas there; undefined when it does not within `widest` of t on both sides. The line runs
 * past the edge's ends: a vertex on a straight boundary, which leaves the area the same, must not
 * leave the reading other, and a stretch reaching that far is too long to close anyway.
 */
function crossSection(
  areas: CoverAreas,
  e: SeamEdge,
  [t, seam]: [number, number],
  widest: number
): { length: number; seam: number } | undefined {
  const { n } = frame(e, t);
  const lo = t - widest / e.len;
  const hi = t + widest / e.len;
  const point = (u: number): XY => {
    const { f } = frame(e, u);
    return [f[0] + n[0] * seam, f[1] + n[1] * seam];
  };
  const ts = edgeCrossings(point(lo), point(hi), areas).map((x) => lo + (hi - lo) * x.t);
  const step = BESIDE / e.len;
  const side = (u: number): number | undefined => {
    const [x, y] = point(u);
    return seamHolding(areas, x, y);
  };
  let before: { u: number; seam: number } | undefined;
  for (const u of ts.filter((x) => x <= t).sort((x, y) => y - x)) {
    const held = side(u - step);
    if (held !== undefined) {
      before = { u, seam: held };
      break;
    }
  }
  let after: { u: number; seam: number } | undefined;
  for (const u of ts.filter((x) => x >= t).sort((x, y) => x - y)) {
    const held = side(u + step);
    if (held !== undefined) {
      after = { u, seam: held };
      break;
    }
  }
  return before && after
    ? { length: (after.u - before.u) * e.len, seam: Math.max(before.seam, after.seam) }
    : undefined;
}

/**
 * Whether the water beside edge `e`, at the fraction `t` along it, is open: no area starts
 * across the gap from it, measured from the edge itself along its outward normal out to
 * `reach` (the widest seam of any area), within the seam of the edge's side (`ownSeam`) or of
 * the area entered; and the line that seam out does not cross a hairline there, a stretch in
 * no area between two areas no longer than the seam of either (`crossSection`). The hairline's
 * stretch is never shorter than its width, so one no wider than a seam closes only where it is
 * crossed within one; it is the same all along an interval of `seamCuts`. A thin area within
 * the seam closes the gap however thin; a gap past the seam is open however near another area
 * lies beside it.
 */
export function seamOpenAt(
  areas: CoverAreas,
  e: SeamEdge,
  t: number,
  c: { reach: number; widest: number }
): boolean {
  const { n, f } = frame(e, t);
  const own = ownSeam(areas, e, f, n);
  const s: XY = [f[0] + n[0] * BESIDE, f[1] + n[1] * BESIDE];
  if (someInside(areas, s[0], s[1])) {
    return false;
  }
  const far = c.reach - BESIDE;
  const hit = firstEntry(s, [s[0] + n[0] * far, s[1] + n[1] * far], areas);
  if (hit && BESIDE + hit.t * far <= Math.max(own, hit.seam)) {
    return false;
  }
  const across = crossSection(areas, e, [t, own], c.widest);
  return !(across && across.length <= across.seam);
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
  const corners = [at(t0, -BESIDE), at(t1, -BESIDE), at(t0, reach), at(t1, reach)];
  const box: Rect = {
    minX: minOf(corners.map((p) => p[0])),
    minY: minOf(corners.map((p) => p[1])),
    maxX: maxOf(corners.map((p) => p[0])),
    maxY: maxOf(corners.map((p) => p[1]))
  };
  // Only an edge reaching into the band: not wholly behind the edge, past `reach`, or beside
  // the stretch.
  const inBand = (c: XY, d: XY): boolean => {
    const [oc, od] = [out(c[0], c[1]), out(d[0], d[1])];
    const [mc, md] = [along(c[0], c[1]), along(d[0], d[1])];
    return !(
      (oc < -BESIDE && od < -BESIDE) ||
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
 * `seamOpenAt` holds alike: where the lines just inside and just beside the edge, at each
 * seam's distance out and at `reach` cross an area's edge (the areas on the edge's side, an
 * area starting there, a gap passing a seam's width, a hairline's stretch ending); where an
 * area's vertex lies in the band out to `reach`; and where two areas' edges of different seams
 * cross in it (the area the normal enters first changes). Between two of them the normal meets
 * the same edge first, nearer or farther than each seam alike, and the line a seam out lies
 * in the same stretch.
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
  const offsets = [
    ...new Set([-BESIDE, BESIDE, SEAM_TOLERANCE, ...statedSeams(areas), reach])
  ].filter((v) => v <= reach);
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
    if (o >= -BESIDE && o <= reach) {
      cuts.push(along(x, y));
    }
  }
  return cuts.filter((m) => m > 0 && m < 1);
}
