import { FAIRWAY_LINES, fairwayCentreLines, fairwayLineLayer } from "./fairway-centre";
import { fairwayGaps, GAP_MAX } from "./fairway-gaps";
import { FAIRWAY_GAP } from "./rule-features";
import type { GeoJsonFeature, GeoJsonFeatureCollection } from "./s57-geojson";
import type { Bbox, WfsFeature } from "./wfs-fetch";

/**
 * Gaps in an authority's swept fairway on Open Data Charts (plan §4.2, decision 2026-12-01). The
 * FTIA publishes no swept area under a bridge (`fairway-gaps.ts`: at Lillholmen, Pargas, boat
 * route 3530 leaves about 70 m), and the Traficom WFS cell bridges the gap along the FTIA's
 * navigation line, whose own safe clearance depth answers for it. The charts carry the swept
 * areas but no navigation lines, here or in any other waters, so the centre lines derived from
 * the areas (`fairway-centre.ts`) end on both sides. The areas read as dredged (`readAsDredged`
 * in `odc.ts`: an authority's, or every one the user trusts) are bridged: where two dead ends lie
 * at most GAP_MAX apart, each in an area of the same fairway (`fairwayOf`) on the same reference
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
}

/**
 * The level an area's swept depth is below: the one its INFORM states (the FTIA's `… below
 * MW2020`), else CELL_LEVEL, the cell's own, the same for every area that states none.
 */
export function referenceOfInform(inform: unknown): string {
  const m = typeof inform === "string" ? /below\s+(\S+?)\.?$/i.exec(inform.trim()) : null;
  return m?.[1]?.toUpperCase() ?? CELL_LEVEL;
}

/** The reference level of an area that states none: the cell's own, unknown datum. */
export const CELL_LEVEL = "CELL";

/**
 * Which fairway an area is part of: its OBJNAM where the charts name it, else its swept depth,
 * so two parts of one unnamed sweep join and a sweep to another depth does not.
 */
const fairwayOf = (f: GeoJsonFeature): string | undefined => {
  const name = f.properties?.OBJNAM;
  const depth = f.properties?.DRVAL1;
  if (typeof name === "string" && name.trim() !== "") {
    return `name:${name.trim()}`;
  }
  return typeof depth === "number" ? `depth:${depth}` : undefined;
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
      if (fairway !== undefined && typeof depth === "number" && depth > 0) {
        out.push({ line, first, p, fairway, reference, depth });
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

/** Whether the straight way a–b crosses a fairway area halfway: then the gap is no gap. */
const sweptBetween = (areas: readonly GeoJsonFeature[], a: Position, b: Position): boolean => {
  const mid = [
    ((a[0] as number) + (b[0] as number)) / 2,
    ((a[1] as number) + (b[1] as number)) / 2
  ];
  return areas.some((f) => polygonsOf(f).some((rings) => inPolygon(mid, rings)));
};

/**
 * The lines across the gaps of the authority fairway areas `areas` between the derived centre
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
      if (!same || metres(a.p, b.p) > GAP_MAX || sweptBetween(areas, a.p, b.p)) {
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
 * (`fairway-centre.ts`) with the lines across the authority fairway areas' gaps (`dredged`, the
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
