import fc from "fast-check";
import type { Rect, XY } from "../../src/foundation/geo";
import type { PolygonGeom } from "../../src/foundation/geometry";
import { geomBounds, pointInPolygon, pointSegmentDistance } from "../../src/foundation/geometry";
import type { Strip, StripSpan } from "../../src/engine/gap-strips";
import { spansIn } from "../../src/engine/gap-strips";
import { fraction, uniform } from "../helpers/arbitraries";

/**
 * The stretches of a leg inside a fairway gap strip (`gap-strips.ts`). A sample well inside or
 * well outside the strip settles the samples next to it, which are then not measured. The
 * stretches must be the ones found by measuring every sample: a stretch held to the strip's
 * depth that the samples do not all clear would pass water no one checked (invariant 2).
 */

/** Distance from `p` to the edge of `poly`, when `p` is inside it; else -1. */
function clearance(p: XY, poly: PolygonGeom): number {
  if (!pointInPolygon(p, poly)) {
    return -1;
  }
  let d = Infinity;
  for (const ring of [poly.outer, ...poly.holes]) {
    for (let i = 0; i < ring.length; i++) {
      d = Math.min(d, pointSegmentDistance(p, ring[i] as XY, ring[(i + 1) % ring.length] as XY));
    }
  }
  return d;
}

/** The fractions of segment a→b inside `r`, or undefined when it misses `r` (Liang–Barsky). */
function fractionsIn(a: XY, b: XY, r: Rect): [number, number] | undefined {
  let t0 = 0;
  let t1 = 1;
  const checks: [number, number][] = [
    [a[0] - b[0], a[0] - r.minX],
    [b[0] - a[0], r.maxX - a[0]],
    [a[1] - b[1], a[1] - r.minY],
    [b[1] - a[1], r.maxY - a[1]]
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) {
        return undefined;
      }
      continue;
    }
    const t = q / p;
    if (p < 0) {
      t0 = Math.max(t0, t);
    } else {
      t1 = Math.min(t1, t);
    }
  }
  return t0 <= t1 ? [t0, t1] : undefined;
}

/** The stretches with every sample measured, as they were found before any was left out. */
function everySample(a: XY, b: XY, strip: Strip, reach: number, step: number): StripSpan[] {
  const range = fractionsIn(a, b, strip.bounds);
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (range === undefined || length === 0) {
    return [];
  }
  const n = Math.max(1, Math.ceil(((range[1] - range[0]) * length) / step));
  const spacing = ((range[1] - range[0]) * length) / n;
  const out: StripSpan[] = [];
  let open: number | undefined;
  let last = range[0];
  for (let k = 0; k <= n; k++) {
    const t = range[0] + ((range[1] - range[0]) * k) / n;
    const p: XY = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    if (strip.polygons.some((poly) => clearance(p, poly) >= reach + spacing / 2)) {
      open ??= t;
      last = t;
      continue;
    }
    if (open !== undefined && last > open) {
      out.push({ from: open, to: last, depth: strip.depth, cellRef: strip.cellRef });
    }
    open = undefined;
  }
  if (open !== undefined && last > open) {
    out.push({ from: open, to: last, depth: strip.depth, cellRef: strip.cellRef });
  }
  return out;
}

/** Mercator metres at 60° N, where the strips of the charts in use lie. */
const CENTRE: XY = [2449300, 8400550];

const offset = fc.tuple(uniform(-150, 150), uniform(-150, 150));

/** A strip-like polygon: a ring about a point, convex or jagged, with or without a hole. */
const polygonArb = fc
  .record({
    at: offset,
    radii: fc.array(uniform(30, 150), { minLength: 3, maxLength: 14 }),
    phase: fraction,
    jagged: fc.boolean(),
    hole: fc.option(uniform(0.1, 0.6), { nil: undefined })
  })
  .map(({ at, radii, phase, jagged, hole }): PolygonGeom => {
    const ring = (scale: number): XY[] =>
      radii.map((r, i): XY => {
        const angle = 2 * Math.PI * (phase + i / radii.length);
        const rad = (jagged ? r : (radii[0] as number)) * scale;
        return [
          CENTRE[0] + at[0] + rad * Math.cos(angle),
          CENTRE[1] + at[1] + rad * Math.sin(angle)
        ];
      });
    return { outer: ring(1), holes: hole === undefined ? [] : [ring(hole)] };
  });

const stripArb = fc.array(polygonArb, { minLength: 1, maxLength: 3 }).map((polygons): Strip => ({
  depth: 4.2,
  cellRef: 7,
  polygons,
  bounds: geomBounds({ type: "polygon", polygons })
}));

const pointArb = offset.map(([x, y]): XY => [CENTRE[0] + 1.5 * x, CENTRE[1] + 1.5 * y]);

describe("the stretches of a leg inside a fairway gap strip", () => {
  test("property: are those found by measuring every sample", () => {
    let held = 0;
    fc.assert(
      fc.property(
        stripArb,
        pointArb,
        pointArb,
        uniform(0, 15),
        uniform(0.3, 6),
        (strip, a, b, reach, step) => {
          const got = spansIn(a, b, strip, reach, step);
          held += got.length;
          return JSON.stringify(got) === JSON.stringify(everySample(a, b, strip, reach, step));
        }
      ),
      { numRuns: 2000 }
    );
    // The property is about legs that are held: a good share of the runs must find a stretch.
    expect(held).toBeGreaterThan(400);
  });

  test("a leg along a strip's middle is held between the samples that clear its ends", () => {
    const strip: Strip = {
      depth: 4.2,
      cellRef: 7,
      polygons: [
        {
          outer: [
            [CENTRE[0], CENTRE[1] - 20],
            [CENTRE[0] + 400, CENTRE[1] - 20],
            [CENTRE[0] + 400, CENTRE[1] + 20],
            [CENTRE[0], CENTRE[1] + 20]
          ],
          holes: []
        }
      ],
      bounds: {
        minX: CENTRE[0],
        minY: CENTRE[1] - 20,
        maxX: CENTRE[0] + 400,
        maxY: CENTRE[1] + 20
      }
    };
    const a: XY = [CENTRE[0] - 100, CENTRE[1]];
    const b: XY = [CENTRE[0] + 500, CENTRE[1]];
    const spans = spansIn(a, b, strip, 10, 0.5);
    expect(spans).toEqual(everySample(a, b, strip, 10, 0.5));
    expect(spans).toHaveLength(1);
    // 10 m of reach and a quarter of a metre for the spacing, from each end of the strip.
    const metres = (t: number): number => t * 600 - 100;
    expect(metres((spans[0] as StripSpan).from)).toBeCloseTo(10.25, 0);
    expect(metres((spans[0] as StripSpan).to)).toBeCloseTo(389.75, 0);
    // Too wide a corridor for the strip is held nowhere.
    expect(spansIn(a, b, strip, 20, 0.5)).toEqual([]);
  });
});
