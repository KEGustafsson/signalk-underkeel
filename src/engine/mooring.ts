import { append } from "../foundation/arrays";
import type { LonLat } from "../foundation/geo";
import { reaches } from "../foundation/stats";
import type { FootprintResult, LookaheadResult, Thresholds } from "./lookahead";

/**
 * Mooring zones (plan §4.8, §4.12): the areas the skipper chose. Inside one, warn and alarm are
 * published as `alert` with the reason; they are never `normal`. A negative mean UKC within
 * `certainWithin` is suppressed only for a boat moored in its zone, as at a berth the chart draws
 * as land. While the position buffer is capped the boat may be outside the zone, so no warn or
 * alarm is suppressed (plan §4.8).
 */

export interface Zone {
  name: string;
  polygon: LonLat[];
  /** Rings cut out of the zone, such as water around a rock; they are not part of it. */
  holes: LonLat[][];
  /** The region's id, when the berth button made it. */
  berth?: string;
}

export interface SuppressionContext {
  zones: readonly Zone[];
  thresholds: Thresholds;
  certainWithin: number;
  /**
   * `navigation.state` is `moored`, as signalk-autostate or the skipper sets it; undefined where
   * nothing says a state. A zone does not count for a boat said to be anything else.
   */
  moored: boolean | undefined;
  /** Depth by the echo sounder now, metres; Infinity without one. */
  depth: number;
}

/** Even-odd test in the lon/lat plane, which is enough at passage scale. */
export function inside(p: LonLat, ring: readonly LonLat[]): boolean {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i] as LonLat;
    const b = ring[j] as LonLat;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]
    ) {
      c = !c;
    }
  }
  return c;
}

/** Whether the mean UKC there is negative within `certainWithin`, which alarms whatever P is. */
const certain = (f: FootprintResult, { certainWithin }: SuppressionContext): boolean =>
  f.t <= certainWithin && f.mean !== null && f.mean < 0;

/** Whether the footprint can set the state: at the alert level or above, uncovered or certain. */
const risky = (f: FootprintResult, ctx: SuppressionContext): boolean =>
  reaches(f.risk, ctx.thresholds.alert) || f.uncovered || certain(f, ctx);

function orient(p: LonLat, q: LonLat, r: LonLat): number {
  return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
}

/** Below this, in degrees, a point is on a line: about 0.01 mm. */
const ON_LINE = 1e-10;

/** Distance from p to the line through c and d, in degrees. */
function lineDistance(p: LonLat, c: LonLat, d: LonLat): number {
  return Math.abs(orient(c, d, p)) / (Math.hypot(d[0] - c[0], d[1] - c[1]) || 1);
}

/**
 * Where along ab, as fractions 0..1, it meets segment cd: the crossing or
 * touching point, or both ends of a collinear overlap.
 */
function contacts(a: LonLat, b: LonLat, c: LonLat, d: LonLat): number[] {
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  const sx = d[0] - c[0];
  const sy = d[1] - c[1];
  const len2 = rx * rx + ry * ry;
  const den = rx * sy - ry * sx;
  const along = (p: LonLat): number => ((p[0] - a[0]) * rx + (p[1] - a[1]) * ry) / len2;
  const inRange = (t: number): boolean => t >= 0 && t <= 1;
  if (Math.abs(den) <= 1e-12 * Math.sqrt(len2) * Math.hypot(sx, sy)) {
    // Parallel: only a collinear overlap meets ab.
    return lineDistance(c, a, b) <= ON_LINE ? [along(c), along(d)].filter(inRange) : [];
  }
  const qx = c[0] - a[0];
  const qy = c[1] - a[1];
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  const slack = 1e-9;
  return t >= -slack && t <= 1 + slack && u >= -slack && u <= 1 + slack
    ? [Math.min(1, Math.max(0, t))]
    : [];
}

function onBoundary(p: LonLat, polygon: readonly LonLat[]): boolean {
  for (let j = 0, l = polygon.length - 1; j < polygon.length; l = j++) {
    const c = polygon[l] as LonLat;
    const d = polygon[j] as LonLat;
    const inBox =
      p[0] >= Math.min(c[0], d[0]) - ON_LINE &&
      p[0] <= Math.max(c[0], d[0]) + ON_LINE &&
      p[1] >= Math.min(c[1], d[1]) - ON_LINE &&
      p[1] <= Math.max(c[1], d[1]) + ON_LINE;
    if (inBox && lineDistance(p, c, d) <= ON_LINE) {
      return true;
    }
  }
  return false;
}

/**
 * The middle of each piece of the ring's edges, split wherever an edge meets the polygon's
 * boundary. Between two such points an edge is either all inside the polygon or all outside,
 * so each middle point decides for its piece.
 */
function pieceMiddles(ring: readonly LonLat[], polygon: readonly LonLat[]): LonLat[] {
  const out: LonLat[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i] as LonLat;
    const b = ring[(i + 1) % ring.length] as LonLat;
    const cuts = [0, 1];
    for (let j = 0, l = polygon.length - 1; j < polygon.length; l = j++) {
      append(cuts, contacts(a, b, polygon[l] as LonLat, polygon[j] as LonLat));
    }
    cuts.sort((x, y) => x - y);
    for (let k = 1; k < cuts.length; k++) {
      const t0 = cuts[k - 1] as number;
      const t1 = cuts[k] as number;
      if (t1 - t0 > 1e-12) {
        const t = (t0 + t1) / 2;
        out.push([a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]);
      }
    }
  }
  return out;
}

/**
 * Whether the whole ring, edges included, lies in the polygon. A piece lying on the boundary
 * counts as inside. Vertices alone are not enough: an edge can leave a concave passage
 * between them.
 */
function ringWithin(ring: readonly LonLat[], polygon: readonly LonLat[]): boolean {
  return pieceMiddles(ring, polygon).every((m) => onBoundary(m, polygon) || inside(m, polygon));
}

const strictlyInside = (p: LonLat, polygon: readonly LonLat[]): boolean =>
  !onBoundary(p, polygon) && inside(p, polygon);

/**
 * Whether the interiors of two rings meet: an edge piece of either lies inside the other, or
 * every piece of `a` lies on the boundary of `b`, which for simple rings means they are the
 * same ring. Rings that only share boundary do not meet.
 */
function interiorsMeet(a: readonly LonLat[], b: readonly LonLat[]): boolean {
  const ofA = pieceMiddles(a, b);
  return (
    ofA.some((m) => strictlyInside(m, b)) ||
    pieceMiddles(b, a).some((m) => strictlyInside(m, a)) ||
    ofA.every((m) => onBoundary(m, b))
  );
}

/** In the zone's outer ring and touching none of its holes' interiors. */
function inZone(rings: LonLat[][], zone: Zone): boolean {
  return (
    within(rings, zone.polygon) &&
    !rings.some((ring) => zone.holes.some((hole) => interiorsMeet(ring, hole)))
  );
}

function within(rings: LonLat[][], polygon: readonly LonLat[]): boolean {
  return rings.length > 0 && rings.every((ring) => ringWithin(ring, polygon));
}

/**
 * A tick whose position buffer is capped: its footprints understate where the vessel can be, so
 * the rings a zone is tested on do too, and plan §4.8 keeps such a tick at warn or above. The flag
 * is the tick's own, so a state hysteresis holds with an earlier reason is read by the current
 * position, whatever that reason says.
 */
function positionCapped(result: LookaheadResult): boolean {
  return result.capped === true;
}

/**
 * Whether the echo sounder shows less water than the draft, the waves and the margin take: the
 * threshold is that need less the level the same tick was scored at.
 */
const tooShallow = ({ threshold, waterLevel }: LookaheadResult, depth: number): boolean =>
  depth < (threshold ?? Infinity) + (waterLevel?.h ?? Infinity);

const lowered = (r: LookaheadResult, why: string): LookaheadResult => ({
  ...r,
  state: "alert",
  reason: `${why}: ${r.reason}`
});

/** The result to publish once the mooring zones are applied. */
export function suppress(result: LookaheadResult, ctx: SuppressionContext): LookaheadResult {
  if ((result.state !== "warn" && result.state !== "alarm") || positionCapped(result)) {
    return result;
  }
  if (ctx.moored === false || tooShallow(result, ctx.depth)) {
    return result;
  }
  const rings = result.footprints.filter((f) => risky(f, ctx)).map((f) => f.ring);
  const zone = ctx.zones.find((z) => inZone(rings, z));
  if (!zone) {
    return result;
  }
  const within = `in silent area ${zone.name}`;
  if (!result.footprints.some((f) => certain(f, ctx))) {
    return lowered(result, within);
  }
  // The skipper marked the place and `navigation.state` says the boat is moored there: neither
  // is enough alone.
  const sounder = ctx.depth === Infinity ? "depth not measured" : "afloat by the sounder";
  return ctx.moored ? lowered(result, `${within}, ${sounder}`) : result;
}
