import type { GeoJsonFeature, GeoJsonGeometry } from "./s57-geojson";
import { clipRing } from "./wfs";
import type { Bbox } from "./wfs-fetch";

/** Open Data Charts features cut to their tile (`ingest/odc.ts`). */

type Position = number[];

/** Liang–Barsky: the part of segment a→b inside `box`, or undefined. */
function clipSegment(
  a: Position,
  b: Position,
  [w, s, e, n]: Bbox
): [Position, Position] | undefined {
  const [ax, ay] = a as [number, number];
  const dx = (b[0] as number) - ax;
  const dy = (b[1] as number) - ay;
  let t0 = 0;
  let t1 = 1;
  const edges: [number, number][] = [
    [-dx, ax - w],
    [dx, e - ax],
    [-dy, ay - s],
    [dy, n - ay]
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) {
        return undefined;
      }
    } else {
      const t = q / p;
      if (p < 0) {
        t0 = Math.max(t0, t);
      } else {
        t1 = Math.min(t1, t);
      }
    }
  }
  if (t0 > t1) {
    return undefined;
  }
  return [
    [ax + t0 * dx, ay + t0 * dy],
    [ax + t1 * dx, ay + t1 * dy]
  ];
}

/** The parts of a line inside `box`, each a line of two or more positions. */
function clipLine(line: Position[], box: Bbox): Position[][] {
  const out: Position[][] = [];
  let current: Position[] | undefined;
  for (let i = 0; i + 1 < line.length; i++) {
    const seg = clipSegment(line[i] as Position, line[i + 1] as Position, box);
    if (!seg) {
      current = undefined;
      continue;
    }
    const [p, q] = seg;
    const last = current?.[current.length - 1];
    if (current && last && last[0] === p[0] && last[1] === p[1]) {
      current.push(q);
    } else {
      current = [p, q];
      out.push(current);
    }
    // A segment cut short at its end leaves the box: the next part starts a new line.
    if (q[0] !== (line[i + 1] as Position)[0] || q[1] !== (line[i + 1] as Position)[1]) {
      current = undefined;
    }
  }
  return out;
}

/**
 * Closed: a point on the edge two tiles share is kept by both, and the cell keeps one
 * (`repeats.ts`). Half open, it was kept by one tile alone and lost when that tile was not read.
 */
const pointIn = (p: Position, [w, s, e, n]: Bbox): boolean =>
  (p[0] as number) >= w && (p[0] as number) <= e && (p[1] as number) >= s && (p[1] as number) <= n;

/**
 * `g` cut to `box`, its lines and areas to `reach` (`box` and some past it); null when nothing
 * of it is inside. Points stay in `box` alone, edges included.
 */
function clipGeometry(g: GeoJsonGeometry, box: Bbox, reach: Bbox): GeoJsonGeometry | null {
  const c = g.coordinates;
  switch (g.type) {
    case "Point":
      return pointIn(c as Position, box) ? g : null;
    case "MultiPoint": {
      const kept = (c as Position[]).filter((p) => pointIn(p, box));
      return kept.length > 0 ? { type: "MultiPoint", coordinates: kept } : null;
    }
    case "LineString":
    case "MultiLineString": {
      const lines = (g.type === "LineString" ? [c] : c) as Position[][];
      const parts = lines.flatMap((l) => clipLine(l, reach));
      return parts.length > 0 ? { type: "MultiLineString", coordinates: parts } : null;
    }
    case "Polygon":
    case "MultiPolygon": {
      const polys = (g.type === "Polygon" ? [c] : c) as Position[][][];
      const parts = polys
        .map((rings) => rings.map((r) => clipRing(r, reach)))
        .filter((rings) => (rings[0]?.length ?? 0) > 0)
        .map((rings) => rings.filter((r) => r.length > 0));
      return parts.length > 0 ? { type: "MultiPolygon", coordinates: parts } : null;
    }
    default:
      return null;
  }
}

/** `f`'s geometry cut as `clipGeometry` cuts it; null when nothing of it is inside. */
export function clipFeature(f: GeoJsonFeature, box: Bbox, reach: Bbox): GeoJsonFeature | null {
  const geometry = f.geometry ? clipGeometry(f.geometry, box, reach) : null;
  return geometry ? { type: "Feature", geometry, properties: f.properties } : null;
}
