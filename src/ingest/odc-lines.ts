import { fairwayGaps } from "./fairway-gaps";
import type { GeoJsonFeature } from "./s57-geojson";
import type { WfsFeature } from "./wfs-fetch";
import { CELL_LEVEL, referenceOfInform } from "./odc-gaps";

/**
 * A fairway authority's navigation lines on Open Data Charts (plan §4.2, decision 2026-12-03).
 * Where the charts carry them, as Finland's do from the FTIA's register (`ingest/ftia-contract.ts`,
 * the same objects a Traficom WFS cell holds), they are what a planner follows, with the draft
 * each is laid out for and the depth it is swept to: no centre line is derived for a swept area
 * one of them runs through, and the gaps in a fairway's swept areas under a bridge are bridged
 * along the line, held to the depth it states, as the WFS cell's are.
 */

type Position = number[];

/** A track the charts say is laid out for a draft or a fairway class: a fairway's navigation line. */
export function isFairwayLine(f: GeoJsonFeature): boolean {
  const p = f.properties ?? {};
  return p.DRAUGHT !== undefined || p.FAIRWAY_CLASS !== undefined;
}

/** The line a piece is of: its LNAM, less the chart square Open Data Charts names it by. */
export const lineKey = (lnam: unknown): string | undefined =>
  typeof lnam === "string" && lnam !== "" ? lnam.replace(/-e-?\d+n-?\d+$/, "") : undefined;

const partsOf = (f: GeoJsonFeature): Position[][] =>
  f.geometry?.type === "LineString"
    ? [f.geometry.coordinates as Position[]]
    : f.geometry?.type === "MultiLineString"
      ? (f.geometry.coordinates as Position[][])
      : [];

/**
 * The pieces of one line are joined where their ends lie this close, metres. Each tile's piece
 * runs SEAM_OVERLAP past its tile (`odc.ts`), but tippecanoe simplifies each tile's lines on its
 * own grid and leaves out a piece crossing a tile's corner too short to draw: in the Pargas
 * charts the ends of one line's pieces lie up to 8 m apart. No two ends of one line lie that
 * close but where it was cut.
 */
const JOIN_M = 20;

const metres = (a: Position, b: Position): number =>
  Math.hypot(
    ((a[0] as number) - (b[0] as number)) *
      111_320 *
      Math.cos((((a[1] as number) + (b[1] as number)) / 2) * (Math.PI / 180)),
    ((a[1] as number) - (b[1] as number)) * 111_320
  );

const reversed = (p: readonly Position[]): Position[] => [...p].reverse();

/** Pieces i and j joined tail to head, each turned round as `flip` says. */
function joined(a: Position[], b: Position[], flip: readonly [boolean, boolean]): Position[] {
  const head = flip[0] ? reversed(a) : a;
  const tail = flip[1] ? reversed(b) : b;
  return [...head, ...tail];
}

/**
 * Pieces joined nearest ends first, while two ends of different pieces lie within JOIN_M: the
 * tail of one to the head of the other, either turned round as their ends lie.
 */
function chains(pieces: readonly Position[][]): Position[][] {
  const open = pieces.filter((p) => p.length >= 2).map((p) => [...p]);
  for (;;) {
    let best: { d: number; i: number; j: number; flip: [boolean, boolean] } | undefined;
    for (let i = 0; i < open.length; i++) {
      for (let j = i + 1; j < open.length; j++) {
        const a = open[i] as Position[];
        const b = open[j] as Position[];
        const options: [Position, Position, [boolean, boolean]][] = [
          [a[a.length - 1] as Position, b[0] as Position, [false, false]],
          [a[a.length - 1] as Position, b[b.length - 1] as Position, [false, true]],
          [a[0] as Position, b[0] as Position, [true, false]],
          [a[0] as Position, b[b.length - 1] as Position, [true, true]]
        ];
        for (const [x, y, flip] of options) {
          const d = metres(x, y);
          if (d <= JOIN_M && (best === undefined || d < best.d)) {
            best = { d, i, j, flip };
          }
        }
      }
    }
    if (best === undefined) {
      return open;
    }
    const merged = joined(open[best.i] as Position[], open[best.j] as Position[], best.flip);
    open.splice(best.j, 1);
    open.splice(best.i, 1, merged);
  }
}

/**
 * The navigation lines whole again: the charts cut each into its chart squares and their tiles
 * into the tile's pieces, a gap under a bridge then fell between two lines. The pieces of one
 * line (its LNAM, less the square) are joined end to end, one feature per stretch, its LNAM the
 * line's own.
 */
export function stitchLines(pieces: readonly GeoJsonFeature[]): GeoJsonFeature[] {
  const byLine = new Map<string, GeoJsonFeature[]>();
  const unnamed: GeoJsonFeature[] = [];
  for (const f of pieces) {
    const key = lineKey(f.properties?.LNAM);
    if (key === undefined) {
      unnamed.push(f);
    } else {
      byLine.set(key, [...(byLine.get(key) ?? []), f]);
    }
  }
  const out: GeoJsonFeature[] = [...unnamed];
  for (const [key, list] of byLine) {
    const properties = { ...(list[0]?.properties ?? {}), LNAM: key };
    for (const coordinates of chains(list.flatMap(partsOf))) {
      out.push({ type: "Feature", geometry: { type: "LineString", coordinates }, properties });
    }
  }
  return out;
}

function inRing(p: Position, ring: readonly Position[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i] as [number, number];
    const [xj, yj] = ring[j] as [number, number];
    if (yi > (p[1] as number) !== yj > (p[1] as number)) {
      const x = ((xj - xi) * ((p[1] as number) - yi)) / (yj - yi) + xi;
      if ((p[0] as number) < x) {
        inside = !inside;
      }
    }
  }
  return inside;
}

type Box = [number, number, number, number];

function boxOf(points: readonly Position[]): Box {
  let [w, s, e, n] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const p of points) {
    w = Math.min(w, p[0] as number);
    e = Math.max(e, p[0] as number);
    s = Math.min(s, p[1] as number);
    n = Math.max(n, p[1] as number);
  }
  return [w, s, e, n];
}

const boxesMeet = (a: Box, b: Box): boolean =>
  a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

const side = (a: Position, b: Position, p: Position): number =>
  Math.sign(
    ((b[0] as number) - (a[0] as number)) * ((p[1] as number) - (a[1] as number)) -
      ((b[1] as number) - (a[1] as number)) * ((p[0] as number) - (a[0] as number))
  );

/** Whether segments a–b and c–d cross or touch. */
function segmentsMeet(a: Position, b: Position, c: Position, d: Position): boolean {
  const [s1, s2, s3, s4] = [side(a, b, c), side(a, b, d), side(c, d, a), side(c, d, b)];
  if (s1 !== s2 && s3 !== s4) {
    return true;
  }
  const within = (p: Position, q: Position, r: Position): boolean =>
    Math.min(p[0] as number, q[0] as number) <= (r[0] as number) &&
    (r[0] as number) <= Math.max(p[0] as number, q[0] as number) &&
    Math.min(p[1] as number, q[1] as number) <= (r[1] as number) &&
    (r[1] as number) <= Math.max(p[1] as number, q[1] as number);
  return (
    (s1 === 0 && within(a, b, c)) ||
    (s2 === 0 && within(a, b, d)) ||
    (s3 === 0 && within(c, d, a)) ||
    (s4 === 0 && within(c, d, b))
  );
}

/**
 * Whether the polygon `rings` holds part of the line `line`: a vertex of it inside the area (in
 * the outer ring, outside every hole), or a segment of it crossing an edge of the outer ring or a
 * hole, which puts the part beside that edge inside the area. A line wholly inside a hole holds
 * none of it.
 */
function holdsPart(rings: readonly Position[][], line: readonly Position[]): boolean {
  const outer = rings[0] ?? [];
  const holes = rings.slice(1);
  if (line.some((p) => inRing(p, outer) && !holes.some((hole) => inRing(p, hole)))) {
    return true;
  }
  return rings.some((ring) =>
    ring.some((c, k) => {
      const d = ring[(k + 1) % ring.length] as Position;
      return line.some((a, i) => i > 0 && segmentsMeet(line[i - 1] as Position, a, c, d));
    })
  );
}

/**
 * The polygons of the dredged and swept areas no navigation line runs through: only those want a
 * derived centre line (`fairway-centre.ts`). A line runs through an area that holds a part of it
 * (`holdsPart`): a line that crosses a narrow area between its vertices counts too.
 */
export function uncoveredAreas(
  polygons: readonly Position[][][],
  lines: readonly GeoJsonFeature[]
): Position[][][] {
  const parts = lines.flatMap(partsOf).filter((l) => l.length >= 2);
  if (parts.length === 0) {
    return [...polygons];
  }
  const partBoxes = parts.map(boxOf);
  return polygons.filter((rings) => {
    const box = boxOf(rings[0] ?? []);
    return !parts.some((l, i) => boxesMeet(box, partBoxes[i] as Box) && holdsPart(rings, l));
  });
}

/** The level a line or area states its depth below (`… below MW2005`), undefined when none. */
function statedLevel(inform: unknown): string | undefined {
  const level = referenceOfInform(inform);
  return level === CELL_LEVEL ? undefined : level;
}

/**
 * The strips along the navigation lines `lines` through the gaps of the dredged areas `dredged`
 * (`FAIRWAYGAP`, `fairway-gaps.ts`): each held to the depth its line is swept to, below the level
 * the line and the areas both state. A line stating no level bridges none.
 */
export function chartedGaps(
  lines: readonly GeoJsonFeature[],
  dredged: readonly GeoJsonFeature[]
): WfsFeature[] {
  const asLines = lines.flatMap((f): WfsFeature[] => {
    const level = statedLevel(f.properties?.INFORM);
    return level === undefined
      ? []
      : [
          {
            type: "Feature",
            geometry: f.geometry,
            properties: {
              haraussyvyys: f.properties?.DRVAL1,
              mitoitussyvays: f.properties?.DRAUGHT,
              vertaustaso: level
            }
          } as WfsFeature
        ];
  });
  if (asLines.length === 0) {
    return [];
  }
  const swept = dredged.map(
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
  return fairwayGaps(asLines, swept);
}
