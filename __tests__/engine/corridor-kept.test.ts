import fc from "fast-check";
import type { LonLat } from "../../src/foundation/geo";
import { greatCircleOffset, legCorridors } from "../../src/engine/corridor";

/**
 * A leg's corridor rings and its great-circle gap are kept for the leg measured last
 * (`corridor.ts`): a check reads them several times over. What is kept must be what the leg
 * gives measured afresh, whichever leg was measured before it.
 */

/** Legs of a few kilometres at most, some across the antimeridian: a few rings each. */
const near = fc.constantFrom<LonLat>([22.3, 60.3], [22.31, 60.3], [22.3, 60.31], [22.35, 60.34]);
const across = fc.constantFrom<LonLat>([179.99, 60], [-179.99, 60], [179.995, 60.01]);
const leg = fc
  .tuple(fc.oneof(fc.tuple(near, near), fc.tuple(across, across)), fc.constantFrom(12, 40, 2010))
  .map(([[a, b], r]) => ({ a, b, r }));

/** A leg no property run measures: measuring it leaves nothing kept of another. */
const OTHER: [LonLat, LonLat] = [
  [10, 10],
  [10.5, 10.5]
];

describe("the corridor kept for the leg measured last", () => {
  test("property: is the corridor measured afresh, whatever was measured before", () => {
    fc.assert(
      fc.property(fc.array(leg, { minLength: 1, maxLength: 16 }), (legs) => {
        const got = legs.map((l) =>
          JSON.stringify([greatCircleOffset(l.a, l.b), legCorridors(l.a, l.b, l.r)])
        );
        const afresh = legs.map((l) => {
          greatCircleOffset(...OTHER);
          legCorridors(...OTHER, 1);
          const rings = legCorridors(l.a, l.b, l.r);
          greatCircleOffset(...OTHER);
          return JSON.stringify([greatCircleOffset(l.a, l.b), rings]);
        });
        return got.every((g, i) => g === afresh[i]);
      }),
      { numRuns: 300 }
    );
  });
});
