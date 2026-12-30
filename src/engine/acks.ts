import { append, minOf } from "../foundation/arrays";
import type { LonLat } from "../foundation/geo";
import { reaches } from "../foundation/stats";
import type { WaterLevel } from "../model/uncertainty";
import type { LookaheadResult, Thresholds } from "./lookahead";

/**
 * Acknowledged passages and mooring zones (plan §4.8, §4.12). Inside one,
 * warn and alarm are published as `alert` with the reason; they are never
 * `normal`. A negative mean UKC within `certainWithin` is suppressed only for
 * a boat moored in its zone, as at a berth the chart draws as land: an
 * acknowledgement covers an uncertain chart, not a charted depth
 * shallower than the keel. Nor does it cover an untrusted position: while the
 * position buffer is capped no warn or alarm is suppressed (plan §4.8).
 */

export interface Ack {
  id: string;
  /** ISO time it was made. */
  created: string;
  /** ISO time it lapses; none when permanent. */
  expires?: string;
  /** Polygon ring in WGS84 without the repeated first point. */
  polygon: LonLat[];
  /** True heading when acknowledged, radians, and the half-width of the sector. */
  heading: number;
  sector: number;
  /** The notification acknowledged, when the client named it. */
  notificationId?: string;
  /** Water level above chart datum and draft when acknowledged, metres. */
  waterLevel: number;
  draft: number;
  /**
   * What was acknowledged: the depth the mean UKC was zero at (`LookaheadResult.threshold`:
   * draft, wave allowance and margin less the level), and the shallowest finite charted depth the
   * look-ahead read, null when it read none. The acknowledgement covers only while neither is
   * worse (`ACK_DEPTH_TOLERANCE`).
   */
  threshold: number;
  charted: number | null;
}

export interface Zone {
  name: string;
  polygon: LonLat[];
  /** Rings cut out of the zone, such as water around a rock; they are not part of it. */
  holes: LonLat[][];
}

export interface SuppressionContext {
  acks: readonly Ack[];
  zones: readonly Zone[];
  /** Current true heading, radians. */
  heading: number;
  /** A degraded (fallback) level covers no acknowledgement: it is not a measured level. */
  waterLevel: WaterLevel;
  draft: number;
  now: number;
  thresholds: Thresholds;
  certainWithin: number;
  /**
   * `navigation.state` is `moored`, as signalk-autostate or the skipper sets it; undefined where
   * nothing says a state. A zone does not count for a boat said to be anything else.
   */
  moored: boolean | undefined;
  /** Depth by the echo sounder now, metres; undefined without one. */
  depth: number | undefined;
}

/** The water level may fall this far below the acknowledged one (plan §4.12). */
export const ACK_LEVEL_TOLERANCE = 0.05;
/**
 * The threshold depth may rise, and the shallowest charted depth in the risky footprints fall,
 * this far past the acknowledged ones, metres.
 */
export const ACK_DEPTH_TOLERANCE = 0.05;

/** The shallowest finite charted depth of `footprints`, or null when none has one. */
export function acknowledgedDepth(footprints: LookaheadResult["footprints"]): number | null {
  let out: number | null = null;
  for (const f of footprints) {
    if (f.charted !== null && Number.isFinite(f.charted) && (out === null || f.charted < out)) {
      out = f.charted;
    }
  }
  return out;
}

/**
 * The risky footprints are no worse than what `ack` acknowledged: the threshold depth has not
 * risen, and no charted depth in them (land included) lies below the acknowledged one. With
 * nothing charted acknowledged, any charted depth is worse.
 */
function noWorse(ack: Ack, result: LookaheadResult, ctx: SuppressionContext): boolean {
  if (
    result.threshold === undefined ||
    !(result.threshold <= ack.threshold + ACK_DEPTH_TOLERANCE)
  ) {
    return false;
  }
  const charted = result.footprints
    .filter((f) => risky(f, ctx.thresholds) && f.charted !== null)
    .map((f) => f.charted as number);
  if (charted.length === 0) {
    return true;
  }
  return ack.charted !== null && minOf(charted) >= ack.charted - ACK_DEPTH_TOLERANCE;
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

/** The rings of every footprint at or above the alert level, the ones that set the state. */
function riskyRings(result: LookaheadResult, th: Thresholds): LonLat[][] {
  return result.footprints.filter((f) => risky(f, th)).map((f) => f.ring);
}

function risky(f: LookaheadResult["footprints"][number], th: Thresholds): boolean {
  return reaches(f.risk, th.alert) || f.uncovered;
}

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

function angleBetween(a: number, b: number): number {
  const d = Math.abs(a - b) % (2 * Math.PI);
  return d > Math.PI ? 2 * Math.PI - d : d;
}

/**
 * Whether `ack` covers `result`, whose risky footprints' rings are `rings`, under the current
 * heading, level and draft, while the water is no worse than acknowledged.
 */
export function ackCovers(
  ack: Ack,
  result: LookaheadResult,
  rings: LonLat[][],
  ctx: SuppressionContext
): boolean {
  return (
    (ack.expires === undefined || Date.parse(ack.expires) > ctx.now) &&
    angleBetween(ctx.heading, ack.heading) <= ack.sector &&
    ctx.waterLevel.degraded === undefined &&
    ctx.waterLevel.h >= ack.waterLevel - ACK_LEVEL_TOLERANCE &&
    ctx.draft <= ack.draft &&
    noWorse(ack, result, ctx) &&
    within(rings, ack.polygon)
  );
}

function certain(result: LookaheadResult, certainWithin: number): boolean {
  return result.footprints.some((f) => f.t <= certainWithin && f.mean !== null && f.mean < 0);
}

/**
 * A tick whose position buffer is capped: its footprints understate where
 * the vessel can be, so the rings an acknowledgement or zone is tested on do
 * too, and plan §4.8 keeps such a tick at warn or above. The flag is the
 * tick's own, so a state hysteresis holds with an earlier reason is read by
 * the current position, whatever that reason says.
 */
function positionCapped(result: LookaheadResult): boolean {
  return result.capped === true;
}

/**
 * Whether a boat in a zone floats where the chart says it cannot. The skipper marked the place and
 * `navigation.state` says the boat is moored there: neither is enough alone. The echo sounder,
 * where there is one, must agree.
 */
function afloat(result: LookaheadResult, { moored, depth, waterLevel }: SuppressionContext) {
  // Below the surface the boat needs its draft, the waves and the margin.
  const needs = (result.threshold ?? Infinity) + waterLevel.h;
  return moored === true && (depth === undefined || depth >= needs);
}

const lowered = (r: LookaheadResult, why: string): LookaheadResult => ({
  ...r,
  state: "alert",
  reason: `${why}: ${r.reason}`
});

/** The result to publish once acknowledgements and mooring zones are applied. */
export function suppress(result: LookaheadResult, ctx: SuppressionContext): LookaheadResult {
  if ((result.state !== "warn" && result.state !== "alarm") || positionCapped(result)) {
    return result;
  }
  const rings = riskyRings(result, ctx.thresholds);
  const zone = ctx.moored === false ? undefined : ctx.zones.find((z) => inZone(rings, z));
  const within = `in mooring zone ${zone?.name}`;
  if (certain(result, ctx.certainWithin)) {
    const sounder = ctx.depth === undefined ? "depth not measured" : "afloat by the sounder";
    return zone && afloat(result, ctx) ? lowered(result, `${within}, ${sounder}`) : result;
  }
  if (zone) {
    return lowered(result, within);
  }
  const ack = ctx.acks.find((a) => ackCovers(a, result, rings, ctx));
  return ack ? lowered(result, "acknowledged passage") : result;
}
