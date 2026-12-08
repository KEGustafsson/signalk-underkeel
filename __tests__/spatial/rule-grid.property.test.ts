import fc from "fast-check";
import type { Rect } from "../../src/foundation/geo";
import type { RuleFeature } from "../../src/ingest/rule-features";
import { RuleIndex, WIDE_CELLS } from "../../src/spatial/rules";

/**
 * The rule grid (`spatial/rules.ts`) answers `near` with every feature whose bounds meet the box
 * asked, once each and in index order, whether a feature is filed in the grid's cells or, wider
 * than 64 of them, tested by its bounds on every lookup.
 */

const box = (minX: number, minY: number, maxX: number, maxY: number): RuleFeature =>
  ({
    objectClass: "RESARE",
    cellRef: 0,
    restrictions: [14],
    geom: {
      type: "polygon",
      polygons: [
        {
          outer: [
            [minX, minY],
            [maxX, minY],
            [maxX, maxY],
            [minX, maxY]
          ],
          holes: []
        }
      ]
    }
  }) as RuleFeature;

// Up to 400 km a side around one place: features from one grid cell to 40 000 of them.
const rectArb = fc
  .record({
    x: fc.double({ min: 2.4e6, max: 2.6e6, noNaN: true }),
    y: fc.double({ min: 8.4e6, max: 8.6e6, noNaN: true }),
    w: fc.oneof(
      fc.double({ min: 0, max: 4000, noNaN: true }),
      fc.double({ min: 0, max: 4e5, noNaN: true })
    ),
    h: fc.oneof(
      fc.double({ min: 0, max: 4000, noNaN: true }),
      fc.double({ min: 0, max: 4e5, noNaN: true })
    )
  })
  .map(({ x, y, w, h }): Rect => ({ minX: x, minY: y, maxX: x + w, maxY: y + h }));

const meets = (b: Rect, r: Rect): boolean =>
  b.maxX >= r.minX && b.minX <= r.maxX && b.maxY >= r.minY && b.minY <= r.maxY;

test("near returns every feature whose bounds meet the box, once, in index order", () => {
  fc.assert(
    fc.property(
      fc.array(rectArb, { maxLength: 40 }),
      fc.array(rectArb, { maxLength: 20 }),
      (fs, qs) => {
        const features = fs.map((b) => box(b.minX, b.minY, b.maxX, b.maxY));
        const index = new RuleIndex(features);
        const wrong = qs.filter((q) => {
          const want = features.filter((_, i) => meets(fs[i] as Rect, q));
          const got = index.near(q);
          return got.length !== want.length || got.some((f, k) => f !== want[k]);
        });
        expect(wrong).toEqual([]);
        expect(index.filed).toBeLessThanOrEqual(WIDE_CELLS * features.length);
      }
    ),
    { numRuns: 200 }
  );
});

test("a 600 km area is indexed without a grid cell for each 2 km of it", () => {
  const wide = box(1.6e6, 7.5e6, 2.2e6, 8.1e6);
  const index = new RuleIndex([wide]);
  // Filed in every cell it took 349 160 cells, 37 MB and 614 ms on a Jetson Orin.
  expect(index.filed).toBe(0);
  expect(index.near({ minX: 1.9e6, minY: 7.8e6, maxX: 1.9e6 + 10, maxY: 7.8e6 + 10 })).toEqual([
    wide
  ]);
  expect(index.near({ minX: 2.3e6, minY: 7.8e6, maxX: 2.4e6, maxY: 7.9e6 })).toEqual([]);
});

test("a feature meeting WIDE_CELLS grid cells is filed under each, one meeting more under none", () => {
  // 2 km cells: a 14 km square from a cell's corner meets 8 x 8 of them, 16 km 9 x 9.
  expect(new RuleIndex([box(2e6, 8e6, 2e6 + 14_000, 8e6 + 14_000)]).filed).toBe(WIDE_CELLS);
  expect(new RuleIndex([box(2e6, 8e6, 2e6 + 16_000, 8e6 + 16_000)]).filed).toBe(0);
});
