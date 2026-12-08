import fc from "fast-check";
import type { RouteCheckInput } from "../../src/engine/route-check";
import { checkRoute } from "../../src/engine/route-check";
import type { LonLat, XY } from "../../src/foundation/geo";
import { fromMercator, haversine, toMercator } from "../../src/foundation/geo";
import type { Geom } from "../../src/foundation/geometry";
import { pointInPolygon } from "../../src/foundation/geometry";
import type { ReadCell } from "../../src/ingest/cell-reader";
import type { ChartFeature } from "../../src/ingest/features";
import type { RuleFeature } from "../../src/ingest/rule-features";
import { DEFAULT_DYNAMICS } from "../../src/model/vessel";
import type { ChartIndex } from "../../src/spatial/chart-index";
import { buildChartIndex } from "../../src/spatial/chart-index";
import { SPAN_LIMIT_M, spanned, spanOverhead } from "../../src/spatial/overhead-span";
import { CHART_DATUM } from "../helpers/engine";
import { basin, land } from "../helpers/synthetic";

/**
 * An overhead object is held across the water it spans (plan §4.11, decision 2026-12-07). The
 * water: a channel 22.040–22.050° E between two land masses, a second channel 22.055–22.060° E
 * east of the eastern one, charted 60.015–60.035° N. A bridge stub 55 m long stands in the
 * middle of the first channel at 60.025° N, as the FTIA contract draws one.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const LAT = 60.025;
const merc = (p: LonLat): XY => toMercator(p[0], p[1]);
const CHANNEL = { west: 22.04, east: 22.05 };

function cell(rules: RuleFeature[], features: ChartFeature[], name = "XX5SPAN"): ReadCell {
  return {
    info: { name, edition: 1, update: 0, band: 5, verticalDatum: 3, soundingDatum: 3 },
    features,
    rules
  };
}

const CHANNELS: ChartFeature[] = [
  ...basin([22.03, 60.015, 22.065, 60.035], 8),
  land([22.03, 60.015, CHANNEL.west, 60.035]),
  land([CHANNEL.east, 60.015, 22.055, 60.035]),
  land([22.06, 60.015, 22.065, 60.035])
];

function index(geom: Geom, features = CHANNELS): ChartIndex {
  const bridge: RuleFeature = { objectClass: "BRIDGE", geom, cellRef: 0, clearance: 10 };
  return buildChartIndex([cell([bridge], features)], { minZoom: 12, leafZoom: 20 });
}

const STUB: Geom = { type: "line", coords: [merc([22.0445, LAT]), merc([22.0455, LAT])] };

/** A 50 m disk of 16 sides round `c`, as the FTIA contract draws a bridge off any line. */
function disk(c: LonLat): Geom {
  const [x, y] = merc(c);
  const r = 50 / Math.cos((c[1] * Math.PI) / 180);
  const outer = Array.from({ length: 16 }, (_, k): XY => {
    const a = (2 * Math.PI * k) / 16;
    return [x + r * Math.cos(a), y + r * Math.sin(a)];
  });
  return { type: "polygon", polygons: [{ outer, holes: [] }] };
}

/** A 16 m mast on a leg north across 60.025° N at longitude `lon`. */
function under(
  i: ChartIndex,
  lon: number
): ReturnType<typeof checkRoute>["legs"][number] | undefined {
  const input: RouteCheckInput = {
    coordinates: [
      [lon, 60.02],
      [lon, 60.03]
    ],
    departure: NOW,
    speeds: [2.5],
    xteLimit: 0,
    hullBuffer: 2,
    vessel: { draft: 1.5, length: 12, beam: 4, airHeight: 16 },
    dynamics: DEFAULT_DYNAMICS,
    waterLevel: () => CHART_DATUM,
    highWater: () => CHART_DATUM,
    probability: 0.01
  };
  return checkRoute(i, input, NOW).legs[0];
}

/** Ground metres a line geometry runs. */
function length(g: Geom): number {
  if (g.type !== "line") {
    return NaN;
  }
  let m = 0;
  for (let k = 1; k < g.coords.length; k++) {
    const a = g.coords[k - 1] as XY;
    const b = g.coords[k] as XY;
    m += haversine(fromMercator(a[0], a[1]), fromMercator(b[0], b[1]));
  }
  return m;
}

describe("overhead objects held across the water they span", () => {
  const stub = index(STUB);
  const round = index(disk([22.045, LAT]));

  test("a leg anywhere across the channel under a bridge stub or disk is held to its clearance", () => {
    let bad: unknown;
    fc.assert(
      fc.property(
        fc.double({ min: CHANNEL.west + 0.0002, max: CHANNEL.east - 0.0002, noNaN: true }),
        (lon) => {
          const legs = [under(stub, lon), under(round, lon)];
          const held = legs.every((l) => l?.status === "fail" && l.flags.includes("AIR_DRAFT"));
          bad ??= held ? undefined : { lon, legs };
          return held;
        }
      ),
      { numRuns: 100 }
    );
    expect(bad).toBeUndefined();
  });

  test("the span ends at land: a leg in the next channel is not held to it", () => {
    for (const i of [stub, round]) {
      const next = under(i, 22.0575);
      expect(next?.status).toBe("ok");
      expect(next?.flags).not.toContain("AIR_DRAFT");
    }
  });

  test("in open water a line end is extended SPAN_LIMIT_M, and a line ending on land is not", () => {
    const open = index(STUB, [...basin([22.0, 60.0, 22.1, 60.05], 8)]);
    const [bridge] = open.rules.features();
    expect(length(bridge?.geom as Geom)).toBeCloseTo(length(STUB) + 2 * SPAN_LIMIT_M, -1);
    const shore: Geom = { type: "line", coords: [merc([22.039, LAT]), merc([22.051, LAT])] };
    expect(spanned(index(shore).pyramid, shore)).toBe(shore);
    // A line out of the chart is not drawn on.
    const out: Geom = { type: "line", coords: [merc([21.5, LAT]), merc([21.6, LAT])] };
    expect(spanned(stub.pyramid, out)).toBe(out);
  });

  test("rules spanned again, as a build reusing a saved index spans them, are not extended twice", () => {
    const open = index(STUB, [...basin([22.0, 60.0, 22.1, 60.05], 8)]);
    const once = open.rules.features();
    expect(length(once[0]?.geom as Geom)).toBeCloseTo(length(STUB) + 2 * SPAN_LIMIT_M, -1);
    expect(spanOverhead(once, open.pyramid)).toEqual(once);
    // Saved and read back as JSON, too.
    const saved = JSON.parse(JSON.stringify(once)) as RuleFeature[];
    expect(spanOverhead(saved, open.pyramid)).toEqual(once);
  });

  test("a long polygon in open water lies wholly inside the water it is grown to", () => {
    // 6000 m by 20 m, its long side half-way between two rays: its far corners lie past the
    // chord between the rays' ends when those are only as long as the polygon's own extent.
    const c = merc([22.05, LAT]);
    const k = 1 / Math.cos((LAT * Math.PI) / 180);
    const a = Math.PI / 32;
    const corner = (u: number, v: number): XY => [
      c[0] + k * (u * Math.cos(a) - v * Math.sin(a)),
      c[1] + k * (u * Math.sin(a) + v * Math.cos(a))
    ];
    const outer = [corner(-3000, -10), corner(3000, -10), corner(3000, 10), corner(-3000, 10)];
    const long: Geom = { type: "polygon", polygons: [{ outer, holes: [] }] };
    const sea = index(long, [...basin([21.9, 59.95, 22.2, 60.1], 8)]);
    const [grown] = sea.rules.features();
    expect(grown?.geom).not.toEqual(long);
    const poly = grown?.geom.type === "polygon" ? grown.geom.polygons[0] : undefined;
    // Each corner, and points along the far ends, 1 m inside the rectangle.
    const inside = [-9, 0, 9].flatMap((v) => [corner(-2999, v), corner(2999, v)]);
    expect(inside.filter((p) => !(poly && pointInPolygon(p, poly)))).toEqual([]);
  });

  test("a stub just west of 180° is held across the water east of it, cut at the meridian", () => {
    // Water from 179.97° E across 180° to -179.99°, land east of that.
    const west = [...basin([179.97, 60.015, 180, 60.035], 8)];
    const east = [
      ...basin([-180, 60.015, -179.97, 60.035], 8, { cellRef: 1 }),
      land([-179.99, 60.015, -179.97, 60.035], { cellRef: 1 })
    ];
    const stub: Geom = { type: "line", coords: [merc([179.994, LAT]), merc([179.995, LAT])] };
    const bridge: RuleFeature = { objectClass: "BRIDGE", geom: stub, cellRef: 0, clearance: 10 };
    const i = buildChartIndex([cell([bridge], west, "XX5WEST"), cell([], east, "XX5EAST")], {
      minZoom: 12,
      leafZoom: 18
    });
    const parts = i.rules.features();
    const lons = parts.flatMap((f) =>
      f.geom.type === "line" ? f.geom.coords.map((p) => fromMercator(p[0], p[1])[0]) : [NaN]
    );
    expect(parts).toHaveLength(2);
    // Within ±180°, to the rounding of the cut.
    expect(lons.every((lon) => Math.abs(lon) <= 180 + 1e-9)).toBe(true);
    // East of the meridian the span ends at the land at -179.99°, not 2 km out.
    expect(Math.max(...lons.filter((lon) => lon < 0))).toBeCloseTo(-179.99, 3);
    expect(under(i, -179.995)).toMatchObject({
      status: "fail",
      flags: expect.arrayContaining(["AIR_DRAFT"])
    });
    // Spanned again it gives the same parts.
    expect(spanOverhead(parts, i.pyramid)).toEqual(parts);
  });
});
