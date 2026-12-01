import type { Rect, XY } from "../../src/foundation/geo";
import type { CoverAreas } from "../../src/foundation/area-cover";
import { areasCover, inHairline } from "../../src/foundation/area-cover";
import type { PolygonGeom } from "../../src/foundation/geometry";
import { pointInPolygon } from "../../src/foundation/geometry";

/**
 * Hairlines between an Open Data Charts cell's areas (`FeatureBase.seam`): three areas that
 * meet, simplified apart, leave a gap a few centimetres wide between each two. Mercator metres.
 */

function areas(polys: PolygonGeom[], seam?: number): CoverAreas {
  return {
    count: polys.length,
    ...(seam !== undefined && { seam }),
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

  test("a point is in a hairline only within half the seam of an edge", () => {
    const a = areas([WEST, EAST], 1.5);
    expect(inHairline(a, 0.05, -3)).toBe(true);
    expect(inHairline(a, 0.05, 3)).toBe(false);
    expect(inHairline(areas([WEST, EAST]), 0.05, -3)).toBe(false);
  });
});
