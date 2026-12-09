import fc from "fast-check";
import { parseQueryRequest } from "../../src/api/query-request";
import type { LonLat } from "../../src/foundation/geo";
import { ringSelfIntersects } from "../../src/foundation/geometry";
import { footprintGeom, minDepthOver } from "../../src/spatial/pyramid";
import { buildPyramid } from "../../src/spatial/pyramid-build";
import { fraction, uniform } from "../helpers/arbitraries";
import type { Box } from "../helpers/synthetic";
import { area, basin, boxRing } from "../helpers/synthetic";

/**
 * Safety invariant 1 for a footprint ring that overlaps itself (review 2026-12-07, uk-spatial 1):
 * the part wound twice is inside by the non-zero winding rule, so a ring wound twice is never
 * deeper or less risky than the same ring wound once. `POST /query` refuses such a ring.
 */

const W = 22.0;
const S = 60.0;
const DOMAIN: Box = [W, S, W + 0.02, S + 0.01];

const boxArb = fc.tuple(fraction, fraction, fraction, fraction).map(([a, b, c, d]): Box => {
  const lon0 = W + Math.min(a, b) * 0.02;
  const lat0 = S + Math.min(c, d) * 0.01;
  return [lon0, lat0, W + Math.max(a, b) * 0.02 + 2e-4, S + Math.max(c, d) * 0.01 + 1e-4];
});

const scenario = fc.record({
  shoals: fc.array(fc.tuple(boxArb, uniform(-2, 25)), { minLength: 1, maxLength: 4 }),
  query: boxArb,
  buffer: fc.oneof(fc.constant(0), uniform(0, 60)),
  chartPosition: fc.boolean()
});

describe("a footprint ring wound more than once", () => {
  test("a ring wound twice is never deeper or less risky than once", () => {
    let bad: unknown;
    fc.assert(
      fc.property(scenario, ({ shoals, query, buffer, chartPosition }) => {
        const features = [...basin(DOMAIN, 30), ...shoals.map(([b, d]) => area(b, d))];
        const store = buildPyramid(features, { minZoom: 13, leafZoom: 17 });
        const opts = {
          bufferMetres: buffer,
          chartPosition,
          risk: { threshold: 3, sigmaExtra: 0.2 }
        };
        const ring = boxRing(query);
        const once = minDepthOver(store, footprintGeom(ring), opts);
        const twice = minDepthOver(store, footprintGeom([...ring, ...ring]), opts);
        if ((twice.dMin > once.dMin || twice.maxRisk < once.maxRisk) && bad === undefined) {
          bad = {
            query,
            buffer,
            once: [once.dMin, once.maxRisk],
            twice: [twice.dMin, twice.maxRisk]
          };
        }
      }),
      { numRuns: 150 }
    );
    expect(bad).toBeUndefined();
  });

  test("a lasso's inner loop reads the shoal inside it", () => {
    // Leaf tiles of about 40 m, so no tile of the shoal touches a boundary of the ring.
    const shoal = area([22.0095, 60.0045, 22.0105, 60.0055], 1);
    const store = buildPyramid([...basin(DOMAIN, 30), shoal], { minZoom: 13, leafZoom: 19 });
    const outer: LonLat[] = [
      [22.002, 60.001],
      [22.018, 60.001],
      [22.018, 60.009],
      [22.002, 60.009]
    ];
    // Round the outer box, then once more round a box inside it the same way.
    const lasso: LonLat[] = [
      ...outer,
      [22.002, 60.001],
      [22.005, 60.002],
      [22.015, 60.002],
      [22.015, 60.008],
      [22.005, 60.008],
      [22.005, 60.002]
    ];
    const r = minDepthOver(store, footprintGeom(lasso), {
      bufferMetres: 0,
      risk: { threshold: 3, sigmaExtra: 0.2 }
    });
    expect(r.dMin).toBe(1);
    expect(r.maxRisk).toBeGreaterThan(0.99);
  });

  test("POST /query refuses a ring that crosses or runs back along itself", () => {
    const ring = boxRing([22.002, 60.001, 22.018, 60.009]);
    const closed = (r: LonLat[]): LonLat[] => [...r, r[0] as LonLat];
    const ask = (r: LonLat[]) =>
      parseQueryRequest({ geometry: { type: "Polygon", coordinates: [closed(r)] } }).ok;
    const bowtie: LonLat[] = [ring[0], ring[2], ring[1], ring[3]] as LonLat[];
    expect([ask(ring), ask([...ring, ...ring]), ask(bowtie)]).toEqual([true, false, false]);
    // Out to a point and back, with the closing position repeated: two vertices, no water.
    const outAndBack: LonLat[] = [
      [10, 55],
      [10.1, 55],
      [10, 55]
    ];
    const onePoint: LonLat[] = [
      [10, 55],
      [10, 55],
      [10, 55]
    ];
    expect([ask(outAndBack), ask(onePoint)]).toEqual([false, false]);
    expect(
      ringSelfIntersects([
        [0, 0],
        [2, 0],
        [1, 0],
        [1, 1]
      ])
    ).toBe(true);
  });
});
