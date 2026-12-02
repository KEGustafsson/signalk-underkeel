import type { Rect, XY } from "../../src/foundation/geo";
import type { CoverAreas } from "../../src/foundation/area-cover";
import { areasCover } from "../../src/foundation/area-cover";
import { seamOpenAt } from "../../src/foundation/area-seam";
import type { PolygonGeom } from "../../src/foundation/geometry";
import { pointInPolygon } from "../../src/foundation/geometry";

/**
 * Hairlines between an Open Data Charts cell's areas (`FeatureBase.seam`): three areas that
 * meet, simplified apart, leave a gap a few centimetres wide between each two. Mercator metres.
 */

/** The polygons as `areasCover` reads them; `seam` the seam each states, one for all or each its own. */
function areas(polys: PolygonGeom[], seam?: number | (number | undefined)[]): CoverAreas {
  const seams = Array.isArray(seam) ? seam : polys.map(() => seam);
  return {
    count: polys.length,
    ...(seams.some((x) => x !== undefined) && { seamOf: (k: number) => seams[k] }),
    inside: (k, x, y) => pointInPolygon([x, y], polys[k] as PolygonGeom),
    edgesNear: (k, _r, _m, each) => {
      const p = polys[k] as PolygonGeom;
      for (const ring of [p.outer, ...p.holes]) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          if (!each(ring[j] as XY, ring[i] as XY)) {
            return;
          }
        }
      }
    }
  };
}

const poly = (pts: XY[]): PolygonGeom => ({ outer: pts, holes: [] });
/** West of x = 0, east of x = 0.1 below y = 0, and above y = 0.1: a T of hairlines 0.1 m wide. */
const WEST = poly([
  [-20, -20],
  [0, -20],
  [0, 0],
  [-20, 0]
]);
const EAST = poly([
  [0.1, -20],
  [20, -20],
  [20, 0],
  [0.1, 0]
]);
const NORTH = poly([
  [-20, 0.1],
  [20, 0.1],
  [20, 20],
  [-20, 20]
]);
const TILE: Rect = { minX: -5, minY: -5, maxX: 5, maxY: 5 };

describe("hairlines between areas", () => {
  test("three areas meeting with a hairline between each two cover a tile with the charts' seam", () => {
    expect(areasCover(areas([WEST, EAST, NORTH], 1.5), TILE)).toBe(true);
  });

  test("without a seam of their own, as an ENC or the Traficom WFS, the tile is not covered", () => {
    expect(areasCover(areas([WEST, EAST, NORTH]), TILE)).toBe(false);
  });

  test("a gap wider than the seam is open water, with the seam too", () => {
    const far = poly([
      [3, -20],
      [20, -20],
      [20, 0],
      [3, 0]
    ]);
    expect(areasCover(areas([WEST, far, NORTH], 1.5), TILE)).toBe(false);
  });

  test("a gap wider than the seam but within half again of it is open water", () => {
    // West of x = 0 and east of x = 2, both past the tile north and south: a gap of 2 m. The
    // line 1.5 m out from either lies 0.5 m from the other, but the gap is wider than 1.5 m.
    const east2 = poly([
      [2, -20],
      [20, -20],
      [20, 20],
      [2, 20]
    ]);
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    expect(areasCover(areas([west, east2], 1.5), TILE)).toBe(false);
    // 1.4 m: a seam.
    const east14 = poly([
      [1.4, -20],
      [20, -20],
      [20, 20],
      [1.4, 20]
    ]);
    expect(areasCover(areas([west, east14], 1.5), TILE)).toBe(true);
  });

  test("a gap takes a seam only from an area that bounds it, never another cell's", () => {
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    const east = poly([
      [1, -20],
      [20, -20],
      [20, 20],
      [1, 20]
    ]);
    // An Open Data Charts area away off the tile, its cell's seam 1.5 m.
    const away = poly([
      [100, 100],
      [120, 100],
      [120, 120],
      [100, 120]
    ]);
    // Two ENC areas 1 m apart: open water, whatever another cell states.
    expect(areasCover(areas([west, east, away], [undefined, undefined, 1.5]), TILE)).toBe(false);
    // An ENC area 1 m from an Open Data Charts area: the gap is that cell's seam to tell.
    expect(areasCover(areas([west, east], [undefined, 1.5]), TILE)).toBe(true);
    expect(areasCover(areas([west, east], [1.5, undefined]), TILE)).toBe(true);
  });

  test("a seam closes a gap only as far along it as the area stating it bounds it", () => {
    // West of x = 0, no seam; east of x = 1 only up to y = 1, its seam 1.5 m. Above y = 1 the
    // water east of the west area is open, though the probe at y = 0 meets the east area.
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    const low = poly([
      [1, -20],
      [20, -20],
      [20, 1],
      [1, 1]
    ]);
    const tile: Rect = { minX: -4.75, minY: -2.5, maxX: 0.25, maxY: 2.5 };
    expect(areasCover(areas([west, low], [undefined, 1.5]), tile)).toBe(false);
    // The east area the tile's full height: the gap is its seam all along.
    const tall = poly([
      [1, -20],
      [20, -20],
      [20, 20],
      [1, 20]
    ]);
    expect(areasCover(areas([west, tall], [undefined, 1.5]), tile)).toBe(true);
  });

  test("a hairline is a cross-section: open water along the edge past a sliver's end is open", () => {
    // West (1.5 m seam) to a sliver x 0.9–1.4 up to y = 1 (no seam): within the seam. Above it the
    // gap to the east area (x 1.8, 1.5 m seam) is 1.8 m, though the line 1.5 m out lies 0.3 m
    // from the east area all along.
    const rect = (x0: number, x1: number, y1: number): PolygonGeom =>
      poly([
        [x0, -20],
        [x1, -20],
        [x1, y1],
        [x0, y1]
      ]);
    const tile: Rect = { minX: -4.75, minY: -2.5, maxX: 0.25, maxY: 2.5 };
    const three = [rect(-20, 0, 20), rect(0.9, 1.4, 1), rect(1.8, 20, 20)];
    expect(areasCover(areas(three, [1.5, undefined, 1.5]), tile)).toBe(false);
    // The sliver the tile's full height: within the west area's seam all along.
    const tall = [rect(-20, 0, 20), rect(0.9, 1.4, 20), rect(1.8, 20, 20)];
    expect(areasCover(areas(tall, [1.5, undefined, 1.5]), tile)).toBe(true);
  });

  test("an area thinner than the seam within it closes the gap, measured from the edge", () => {
    // West ends at x = 0 (1.5 m seam); east is x 1–1.125 alone (no seam): a 1 m gap.
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    const thin = poly([
      [1, -20],
      [1.125, -20],
      [1.125, 20],
      [1, 20]
    ]);
    const tile: Rect = { minX: -4.75, minY: -2.5, maxX: 0.25, maxY: 2.5 };
    expect(areasCover(areas([west, thin], [1.5, undefined]), tile)).toBe(true);
    // Without the west area's seam, 1 m is open water.
    expect(areasCover(areas([west, thin]), tile)).toBe(false);
  });

  test("a coincident copy of a boundary does not change the reading, whichever comes first", () => {
    // Two copies of the area west of x = 0, one stating a 1.5 m seam, one none; east of x = 1.
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    const east = poly([
      [1, -20],
      [20, -20],
      [20, 20],
      [1, 20]
    ]);
    const tile: Rect = { minX: -4.75, minY: -2.5, maxX: 0.25, maxY: 2.5 };
    expect(areasCover(areas([west, east], [1.5, undefined]), tile)).toBe(true);
    expect(areasCover(areas([west, west, east], [1.5, undefined, undefined]), tile)).toBe(true);
    expect(areasCover(areas([west, west, east], [undefined, 1.5, undefined]), tile)).toBe(true);
    // Neither stating one: 1 m is open water.
    expect(areasCover(areas([west, west, east], [undefined, undefined, 0.5]), tile)).toBe(false);
  });

  test("a gap is closed only by an area the normal enters, not one it touches at a vertex", () => {
    const west = poly([
      [-20, -20],
      [0, -20],
      [0, 20],
      [-20, 20]
    ]);
    // A triangle whose tip at (1, 0) the normal from (0, 0) touches, all else above y = 0.
    const touched = poly([
      [1, 0],
      [3, 5],
      [0.5, 5]
    ]);
    const edge = { a: [0, -20] as XY, b: [0, 20] as XY, len: 40, outward: -1, k: 0 };
    const read = { reach: 1.5, widest: 1.5 };
    expect(seamOpenAt(areas([west, touched], [1.5, undefined]), edge, 0.5, read)).toBe(true);
    // The tip below y = 0 as well: the normal enters it at 1 m, within the seam.
    const entered = poly([
      [1, -1],
      [3, 5],
      [0.5, 5]
    ]);
    expect(seamOpenAt(areas([west, entered], [1.5, undefined]), edge, 0.5, read)).toBe(false);
  });

  test("a vertex on a straight edge does not change the reading of a hairline it ends over", () => {
    // North's edge split at x = 0.05, over the hairline between west and east: the line 1.5 m out
    // from the piece ending there crosses the hairline past the piece's end.
    const split = poly([
      [-20, 0.1],
      [0.05, 0.1],
      [20, 0.1],
      [20, 20],
      [-20, 20]
    ]);
    expect(areasCover(areas([WEST, EAST, split], 1.5), TILE)).toBe(true);
    const edge = { a: [-20, 0.1] as XY, b: [0.05, 0.1] as XY, len: 20.05, outward: -1, k: 2 };
    const read = { reach: 1.5, widest: 1.5 };
    // Over the hairline, at x = 0.025, as on the unsplit edge.
    expect(seamOpenAt(areas([WEST, EAST, split], 1.5), edge, 20.025 / 20.05, read)).toBe(false);
  });

  test("a hairline is crossed within the seam or not at all", () => {
    // West and east (1.5 m seams) 1.6 m apart below y = 0, north above y = 0.1: the line 1.5 m
    // out from north's edge crosses a gap 1.6 m wide, no hairline.
    const wide = [
      WEST,
      poly([
        [1.6, -20],
        [20, -20],
        [20, 0],
        [1.6, 0]
      ]),
      NORTH
    ];
    expect(areasCover(areas(wide, 1.5), TILE)).toBe(false);
  });
});
