import { minOf } from "../foundation/arrays";
import type { FtiaFeature, FtiaGeometry, FtiaObject, Position } from "./ftia-common";
import {
  compare,
  firstPoint,
  flatGeometry,
  halfUp,
  idOf,
  isArea,
  isLine,
  PRECISION,
  positive,
  propsOf,
  text,
  tidy
} from "./ftia-common";

/**
 * The FTIA contract's bridges (`ingest/ftia-contract.ts`): the clearances the bridge register and
 * the waterway signs state, each bridge drawn across the navigation line under it.
 */

const METRES_PER_DEGREE = 111_320;
/** A waterway sign of this kind states the vertical clearance under a bridge, metres. */
const CLEARANCE_SIGN = 15;
/** Clearances this close are one bridge, held to the lowest of them, metres. */
const SAME_BRIDGE_M = 150;
/** A bridge is drawn across the navigation line it stands on when one passes this close, metres. */
export const REACH_M = 200;
const HALF_SPAN_M = 50;
/** Without a line, a disk this wide round the bridge, metres. */
const OFF_LINE_M = 50;
const DISK_SIDES = 16;
const OPENING = 2;

/** Metres east and north of a point. */
class Frame {
  private readonly kx: number;

  constructor(
    private readonly lon: number,
    private readonly lat: number
  ) {
    this.kx = METRES_PER_DEGREE * Math.cos((lat * Math.PI) / 180);
  }

  to(lon: number, lat: number): [number, number] {
    return [(lon - this.lon) * this.kx, (lat - this.lat) * METRES_PER_DEGREE];
  }

  back(x: number, y: number): [number, number] {
    return [
      halfUp(this.lon + x / this.kx, PRECISION),
      halfUp(this.lat + y / METRES_PER_DEGREE, PRECISION)
    ];
  }
}

const distance = (a: readonly number[], b: readonly number[], frame: Frame): number => {
  const [ax, ay] = frame.to(a[0] as number, a[1] as number);
  const [bx, by] = frame.to(b[0] as number, b[1] as number);
  return Math.hypot(bx - ax, by - ay);
};

const lineParts = (g: FtiaGeometry): Position[][] =>
  g.type === "LineString" ? [g.coordinates as Position[]] : (g.coordinates as Position[][]);

/**
 * The nearest point of any line to `point`, in the point's frame: lines in their id order,
 * segments in theirs, the first of equally near ones winning, as Open Data Charts takes it.
 */
function nearestOnLines(
  point: [number, number],
  lines: readonly [string, FtiaGeometry][]
): { best?: { d: number; foot: [number, number]; dir: [number, number] }; frame: Frame } {
  const frame = new Frame(point[0], point[1]);
  let best: { d: number; foot: [number, number]; dir: [number, number] } | undefined;
  for (const [, g] of lines) {
    for (const part of lineParts(g)) {
      for (let i = 1; i < part.length; i++) {
        const a = part[i - 1] as Position;
        const b = part[i] as Position;
        const [ax, ay] = frame.to(a[0] as number, a[1] as number);
        const [bx, by] = frame.to(b[0] as number, b[1] as number);
        const dx = bx - ax;
        const dy = by - ay;
        const length2 = dx * dx + dy * dy;
        if (length2 === 0) {
          continue;
        }
        const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2));
        const fx = ax + t * dx;
        const fy = ay + t * dy;
        const d = Math.hypot(fx, fy);
        if (best === undefined || d < best.d) {
          const length = Math.sqrt(length2);
          best = { d, foot: [fx, fy], dir: [dx / length, dy / length] };
        }
      }
    }
  }
  return { ...(best && { best }), frame };
}

/** The bridge as a line across the nearest line within REACH_M, else a disk round `point`. */
function across(point: [number, number], lines: readonly [string, FtiaGeometry][]): FtiaGeometry {
  const { best, frame } = nearestOnLines(point, lines);
  if (best !== undefined && best.d <= REACH_M) {
    const [fx, fy] = best.foot;
    const [tx, ty] = best.dir;
    const [nx, ny] = [-ty, tx];
    return {
      type: "LineString",
      coordinates: [
        frame.back(fx - HALF_SPAN_M * nx, fy - HALF_SPAN_M * ny),
        frame.back(fx + HALF_SPAN_M * nx, fy + HALF_SPAN_M * ny)
      ]
    };
  }
  const ring = Array.from({ length: DISK_SIDES }, (_, k) =>
    frame.back(
      OFF_LINE_M * Math.cos((2 * Math.PI * k) / DISK_SIDES),
      OFF_LINE_M * Math.sin((2 * Math.PI * k) / DISK_SIDES)
    )
  );
  return { type: "Polygon", coordinates: [[...ring, ring[0] as [number, number]]] };
}

interface Clearance {
  rank: number;
  source: "register" | "sign";
  id: string;
  point: [number, number];
  clearance: number;
  name?: string;
}

/** Every clearance stated: register bridges first, so a bridge keeps the register's name. */
function clearancePoints(
  signs: readonly FtiaFeature[],
  bridges: readonly FtiaFeature[]
): Clearance[] {
  const found: Clearance[] = [];
  for (const f of bridges) {
    const p = propsOf(f);
    const clearance = positive(p.alittav_vayla_korkraj_vesiv);
    const point = firstPoint(f.geometry);
    if (clearance === undefined || point === undefined) {
      continue;
    }
    const name = text(p.nimi);
    found.push({
      rank: 0,
      source: "register",
      id: idOf(p.id),
      point,
      clearance,
      ...(name !== "" && { name })
    });
  }
  for (const f of signs) {
    const p = propsOf(f);
    const clearance = positive(p.rajoitusarvo);
    const point = firstPoint(f.geometry);
    if (p.vlmlajityyppi !== CLEARANCE_SIGN || clearance === undefined || point === undefined) {
      continue;
    }
    const name = text(p.nimifi).replace(/\?+$/, "").trim();
    found.push({
      rank: 1,
      source: "sign",
      id: idOf(p.id),
      point,
      clearance,
      ...(name !== "" && { name })
    });
  }
  return found.sort(
    (a, b) => a.rank - b.rank || compare(a.source, b.source) || compare(a.id, b.id)
  );
}

/** Each clearance joins the first bridge whose first clearance lies within SAME_BRIDGE_M. */
function bridgesOf(points: readonly Clearance[]): Clearance[][] {
  const groups: Clearance[][] = [];
  for (const c of points) {
    const group = groups.find((g) => {
      const anchor = (g[0] as Clearance).point;
      return distance(anchor, c.point, new Frame(anchor[0], anchor[1])) <= SAME_BRIDGE_M;
    });
    if (group) {
      group.push(c);
    } else {
      groups.push([c]);
    }
  }
  return groups;
}

/** Metres from `point` to a polygon's outline, 0 inside it. */
function polygonDistance(point: [number, number], g: FtiaGeometry): number {
  const frame = new Frame(point[0], point[1]);
  const polygons =
    g.type === "Polygon" ? [g.coordinates as Position[][]] : (g.coordinates as Position[][][]);
  let best = Infinity;
  for (const rings of polygons) {
    const inside: boolean[] = [];
    for (const ring of rings) {
      let crossings = 0;
      for (let i = 1; i < ring.length; i++) {
        const [ax, ay] = frame.to(
          (ring[i - 1] as Position)[0] as number,
          (ring[i - 1] as Position)[1] as number
        );
        const [bx, by] = frame.to(
          (ring[i] as Position)[0] as number,
          (ring[i] as Position)[1] as number
        );
        if (ay > 0 !== by > 0 && ax - (ay * (bx - ax)) / (by - ay) > 0) {
          crossings++;
        }
        const dx = bx - ax;
        const dy = by - ay;
        const length2 = dx * dx + dy * dy;
        const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length2));
        best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
      }
      inside.push(crossings % 2 === 1);
    }
    if (inside[0] === true && !inside.slice(1).some((x) => x)) {
      return 0;
    }
  }
  return best;
}

const lowest = (group: readonly Clearance[]): number => minOf(group.map((c) => c.clearance));

function vesselLimits(p: Record<string, unknown>): string | undefined {
  const length = positive(p.aluspituus);
  const beam = positive(p.alusleveys);
  const draught = positive(p.alussyvyys);
  const height = positive(p.aluskorkeus);
  const words: string[] = [];
  if (length !== undefined && beam !== undefined) {
    words.push(`${tidy(length)} × ${tidy(beam)} m`);
  }
  if (draught !== undefined) {
    words.push(`draught ${tidy(draught)} m`);
  }
  if (height !== undefined) {
    words.push(`air height ${tidy(height)} m`);
  }
  return words.length > 0 ? `largest vessel ${words.join(", ")}` : undefined;
}

/**
 * BRIDGE per bridge with a stated clearance, and per opening bridge. Clearances within
 * SAME_BRIDGE_M are one bridge at the lowest of them (VERCLR), drawn across the navigation line
 * it stands on; an opening bridge keeps its outline, the lowest clearance stated within
 * SAME_BRIDGE_M of it its clearance closed (VERCCL), the largest vessel's air height open
 * (VERCOP). No vertical datum is stated: the FTIA gives the sea's from mean water and the lakes'
 * from high water, and says which nowhere a reader could take it from.
 */
export function clearanceObjects(
  signs: readonly FtiaFeature[],
  bridges: readonly FtiaFeature[],
  opening: readonly FtiaFeature[],
  lines: readonly FtiaFeature[]
): FtiaObject[] {
  const ordered = lines
    .flatMap((f): [string, FtiaGeometry][] =>
      isLine(f.geometry) ? [[idOf(propsOf(f).navigointilinjaid), f.geometry]] : []
    )
    .sort((a, b) => compare(a[0], b[0]));
  const groups = bridgesOf(clearancePoints(signs, bridges));
  const used = new Set<number>();
  const out: FtiaObject[] = [];
  const byId = [...opening].sort((a, b) => compare(idOf(propsOf(a).id), idOf(propsOf(b).id)));
  for (const f of byId) {
    const p = propsOf(f);
    if (!isArea(f.geometry)) {
      continue;
    }
    const g = f.geometry;
    const attrs: Record<string, unknown> = { CATBRG: OPENING };
    const name = text(p.nimi);
    if (name) {
      attrs.OBJNAM = name;
    }
    // Any clearance of a bridge near the opening makes it the opening's: its first may lie farther.
    const near = groups.flatMap((group, k) =>
      group.some((c) => polygonDistance(c.point, g) <= SAME_BRIDGE_M) ? [k] : []
    );
    if (near.length > 0) {
      attrs.VERCCL = tidy(minOf(near.map((k) => lowest(groups[k] as Clearance[]))));
      near.forEach((k) => used.add(k));
    }
    const height = positive(p.aluskorkeus);
    if (height !== undefined) {
      attrs.VERCOP = tidy(height);
    }
    const limits = vesselLimits(p);
    attrs.INFORM = limits ? `Opening bridge; ${limits}` : "Opening bridge";
    out.push({
      class: "BRIDGE",
      id: `ftia-opening-bridge.${idOf(p.id)}`,
      geometry: flatGeometry(g),
      properties: attrs
    });
  }
  groups.forEach((group, k) => {
    if (used.has(k)) {
      return;
    }
    const first = group[0] as Clearance;
    const attrs: Record<string, unknown> = { VERCLR: tidy(lowest(group)) };
    const name = group.find((c) => c.name)?.name;
    if (name) {
      attrs.OBJNAM = name;
    }
    const stated = [
      ...new Set(group.map((c) => (c.source === "register" ? "bridge register" : "waterway sign")))
    ]
      .sort(compare)
      .join(" and ");
    attrs.INFORM = `Vertical clearance ${tidy(lowest(group))} m (${stated})`;
    out.push({
      class: "BRIDGE",
      id: `ftia-bridge.${first.source}-${first.id}`,
      geometry: across(first.point, ordered),
      properties: attrs
    });
  });
  return out;
}
