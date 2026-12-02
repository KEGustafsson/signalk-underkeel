import { FAIRWAY_LINES, fairwayCentreLines, fairwayLineLayer } from "./fairway-centre";
import { fairwayGaps, GAP_MAX } from "./fairway-gaps";
import { FAIRWAY_GAP } from "./rule-features";
import type { GeoJsonFeature, GeoJsonFeatureCollection } from "./s57-geojson";
import type { Bbox, WfsFeature } from "./wfs-fetch";

/**
 * Gaps in a swept fairway on Open Data Charts (plan §4.2, decisions 2026-12-01 and 2026-12-02). A
 * fairway's swept areas may stop under a bridge (in Finland the FTIA's do: `fairway-gaps.ts`, at
 * Lillholmen, Pargas, boat route 3530 leaves about 70 m), and the Traficom WFS cell bridges the
 * gap along the FTIA's navigation line, whose own safe clearance depth answers for it. The charts
 * carry the swept areas but no navigation lines, in any waters, so the centre lines derived from
 * the areas (`fairway-centre.ts`) end on both sides. The areas read as dredged (`readAsDredged`
 * in `odc.ts`: every one with a stated depth, unless the user reads none so) are bridged: where
 * two dead ends lie at most GAP_MAX apart, each in an area of the same named fairway (`fairwayOf`) on the same reference
 * level, with no swept area between them, a line is drawn across: the last BRIDGE_RUN metres of
 * one, the first of the other. It carries the shallower of the two areas' swept depths as the
 * depth it is kept to, and `fairwayGaps` makes the strip along it as for the WFS cell: as wide
 * each side as the narrower area where the line leaves and enters them, at most HALF_MAX, at most
 * the swept depth of either side. Unlike the WFS cell's, the gap's depth is inferred from the
 * same fairway's sweeps on both sides, not stated by a line.
 */

type Position = number[];

/** How much of each line the line across a gap takes, metres, so the strip reaches into both areas. */
const BRIDGE_RUN = 60;
/** How far from an end an area of the fairway is looked for, metres. */
const AREA_REACH = 20;

/** What a line across a gap is drawn from: an end, and the fairway area it lies in. */
interface End {
  line: number;
  first: boolean;
  p: Position;
  fairway: string;
  reference: string;
  depth: number;
  /** The fairway area it lies in, or within AREA_REACH of. */
  area: GeoJsonFeature;
}

/**
 * The level an area's swept depth is below: the one its INFORM states (`… below MW2020`, as the
 * FTIA's say), else CELL_LEVEL, the cell's own, the same for every area that states none.
 */
export function referenceOfInform(inform: unknown): string {
  const m = typeof inform === "string" ? /below\s+(\S+?)\.?$/i.exec(inform.trim()) : null;
  return m?.[1]?.toUpperCase() ?? CELL_LEVEL;
}

/** The reference level of an area that states none: the cell's own, unknown datum. */
export const CELL_LEVEL = "CELL";

/**
 * Which fairway an area is part of: the name the charts give it (OBJNAM). An area they do not
 * name is no fairway's that can be told: two sweeps to one depth side by side may be two
 * fairways, so a gap between unnamed areas is never bridged.
 */
const fairwayOf = (f: GeoJsonFeature): string | undefined => {
  const name = f.properties?.OBJNAM;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : undefined;
};

const metres = (a: Position, b: Position): number => {
  const k = Math.cos((((a[1] as number) + (b[1] as number)) / 2) * (Math.PI / 180));
  return Math.hypot(
    ((a[0] as number) - (b[0] as number)) * k * 111_320,
    ((a[1] as number) - (b[1] as number)) * 111_320
  );
};

/** Even-odd: whether `p` lies in the polygon's outer ring and none of its holes. */
function inPolygon(p: Position, rings: Position[][]): boolean {
  const inRing = (ring: Position[]): boolean => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i] as [number, number];
      const [xj, yj] = ring[j] as [number, number];
      if (yi > (p[1] as number) !== yj > (p[1] as number)) {
        const x = ((xj - xi) * ((p[1] as number) - yi)) / (yj - yi) + xi;
        inside = (p[0] as number) < x ? !inside : inside;
      }
    }
    return inside;
  };
  return inRing(rings[0] ?? []) && !rings.slice(1).some(inRing);
}

const polygonsOf = (f: GeoJsonFeature): Position[][][] =>
  f.geometry?.type === "MultiPolygon"
    ? (f.geometry.coordinates as Position[][][])
    : f.geometry?.type === "Polygon"
      ? [f.geometry.coordinates as Position[][]]
      : [];

/** The fairway area `p` lies in, or one within AREA_REACH of it along the four axes. */
function areaAt(areas: readonly GeoJsonFeature[], p: Position): GeoJsonFeature | undefined {
  const d = AREA_REACH / 111_320;
  const k = Math.cos(((p[1] as number) * Math.PI) / 180);
  const probes = [
    p,
    ...[
      [d / k, 0],
      [-d / k, 0],
      [0, d],
      [0, -d]
    ].map(([dx, dy]) => [(p[0] as number) + (dx as number), (p[1] as number) + (dy as number)])
  ];
  for (const q of probes) {
    const hit = areas.find((f) => polygonsOf(f).some((rings) => inPolygon(q, rings)));
    if (hit) {
      return hit;
    }
  }
  return undefined;
}

/** The dead ends of `lines`, each with the fairway area it lies in, when it lies in one. */
function deadEnds(lines: readonly Position[][], areas: readonly GeoJsonFeature[]): End[] {
  const key = (p: Position): string => `${p[0]},${p[1]}`;
  const count = new Map<string, number>();
  for (const l of lines) {
    for (const p of [l[0], l[l.length - 1]] as Position[]) {
      count.set(key(p), (count.get(key(p)) ?? 0) + 1);
    }
  }
  const out: End[] = [];
  lines.forEach((l, line) => {
    for (const first of [true, false]) {
      const p = (first ? l[0] : l[l.length - 1]) as Position;
      const area = count.get(key(p)) === 1 ? areaAt(areas, p) : undefined;
      const fairway = area && fairwayOf(area);
      const reference = referenceOfInform(area?.properties?.INFORM);
      const depth = area?.properties?.DRVAL1;
      if (area && fairway !== undefined && typeof depth === "number" && depth > 0) {
        out.push({ line, first, p, fairway, reference, depth, area });
      }
    }
  });
  return out;
}

/** The last BRIDGE_RUN metres of line `l` up to its end `first` or last, ending at that end. */
function runTo(l: Position[], first: boolean): Position[] {
  const pts = first ? [...l].reverse() : l;
  const out: Position[] = [pts[pts.length - 1] as Position];
  let along = 0;
  for (let i = pts.length - 2; i >= 0 && along < BRIDGE_RUN; i--) {
    along += metres(pts[i] as Position, pts[i + 1] as Position);
    out.unshift(pts[i] as Position);
  }
  return out;
}

/** Where segment a–b crosses segment c–d, as a fraction along a–b; undefined when it does not. */
function crossingAt(a: Position, b: Position, c: Position, d: Position): number | undefined {
  const [ax, ay, bx, by] = [a[0], a[1], b[0], b[1]] as number[] as [number, number, number, number];
  const [cx, cy, dx, dy] = [c[0], c[1], d[0], d[1]] as number[] as [number, number, number, number];
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den === 0) {
    return undefined;
  }
  const t = ((cx - ax) * sy - (cy - ay) * sx) / den;
  const u = ((cx - ax) * ry - (cy - ay) * rx) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1 ? t : undefined;
}

const inFeature = (f: GeoJsonFeature, p: Position): boolean =>
  polygonsOf(f).some((rings) => inPolygon(p, rings));

/**
 * Whether the straight way a–b crosses a fairway area outside the areas its ends lie in
 * (`own`): then the gap is no gap, or more than one. The way is cut where it crosses an area's
 * edge, and a stretch is swept when its middle lies in an area but in neither end's own: water
 * of an end's own area, and of any area laid over it, is where the way starts or ends, not
 * across the gap.
 */
const sweptBetween = (
  areas: readonly GeoJsonFeature[],
  a: Position,
  b: Position,
  own: readonly GeoJsonFeature[]
): boolean => {
  const ts = [0, 1];
  for (const f of areas) {
    for (const ring of polygonsOf(f).flat()) {
      for (let i = 1; i < ring.length; i++) {
        const t = crossingAt(a, b, ring[i - 1] as Position, ring[i] as Position);
        if (t !== undefined) {
          ts.push(t);
        }
      }
    }
  }
  ts.sort((x, y) => x - y);
  for (let i = 0; i + 1 < ts.length; i++) {
    const t0 = ts[i] as number;
    const t1 = ts[i + 1] as number;
    const t = (t0 + t1) / 2;
    const m: Position = [
      (a[0] as number) + ((b[0] as number) - (a[0] as number)) * t,
      (a[1] as number) + ((b[1] as number) - (a[1] as number)) * t
    ];
    if (t1 > t0 && !own.some((f) => inFeature(f, m)) && areas.some((f) => inFeature(f, m))) {
      return true;
    }
  }
  return false;
};

/**
 * The lines across the gaps of the dredged fairway areas `areas` between the derived centre
 * lines' dead ends, and the strips along them (`FAIRWAYGAP`, `fairway-gaps.ts`).
 */
export function odcFairwayGaps(
  lines: readonly Position[][],
  areas: readonly GeoJsonFeature[]
): { bridges: Position[][]; strips: WfsFeature[] } {
  const ends = deadEnds(lines, areas);
  const across: WfsFeature[] = [];
  const bridges: Position[][] = [];
  ends.forEach((a, i) => {
    for (const b of ends.slice(i + 1)) {
      const same = a.fairway === b.fairway && a.reference === b.reference && a.line !== b.line;
      if (!same || metres(a.p, b.p) > GAP_MAX || sweptBetween(areas, a.p, b.p, [a.area, b.area])) {
        continue;
      }
      const tail = runTo(lines[a.line] as Position[], a.first);
      const head = runTo(lines[b.line] as Position[], b.first).reverse();
      bridges.push([a.p, b.p]);
      across.push({
        type: "Feature",
        geometry: { type: "LineString", coordinates: [...tail, ...head] },
        properties: { haraussyvyys: Math.min(a.depth, b.depth), vertaustaso: a.reference }
      } as WfsFeature);
    }
  });
  if (across.length === 0) {
    return { bridges: [], strips: [] };
  }
  const swept = areas.map(
    (f) =>
      ({
        type: "Feature",
        geometry: f.geometry,
        properties: {
          DRVAL1: f.properties?.DRVAL1,
          IDENTIFIER: f.properties?.LNAM,
          vertaustaso: referenceOfInform(f.properties?.INFORM)
        }
      }) as WfsFeature
  );
  return { bridges, strips: fairwayGaps(across, swept) };
}

/**
 * The cell's line layers: the centre lines of the dredged and swept areas `fairways`
 * (`fairway-centre.ts`) with the lines across the dredged fairway areas' gaps (`dredged`, the
 * cell's DRGARE), and the strips along those (`FAIRWAYGAP`). None for no lines.
 */
export function odcLineLayers(
  fairways: readonly Position[][][],
  dredged: readonly GeoJsonFeature[],
  bbox: Bbox
): Record<string, GeoJsonFeatureCollection> {
  const lines = fairwayCentreLines(fairways, bbox);
  if (lines.length === 0) {
    return {};
  }
  const { bridges, strips } = odcFairwayGaps(lines, dredged);
  return {
    [FAIRWAY_LINES]: fairwayLineLayer([...lines, ...bridges]),
    ...(strips.length > 0 && {
      [FAIRWAY_GAP]: { type: "FeatureCollection", features: strips } as GeoJsonFeatureCollection
    })
  };
}
