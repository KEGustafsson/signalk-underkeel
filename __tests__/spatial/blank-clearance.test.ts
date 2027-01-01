import type { RouteCheckInput } from "../../src/engine/route-check";
import { checkRoute } from "../../src/engine/route-check";
import type { LonLat, XY } from "../../src/foundation/geo";
import { toMercator } from "../../src/foundation/geo";
import type { Geom } from "../../src/foundation/geometry";
import * as geometry from "../../src/foundation/geometry";
import type { ReadCell } from "../../src/ingest/cell-reader";
import type { CellInfo } from "../../src/ingest/cells";
import { ODC_SOURCE } from "../../src/ingest/odc";
import type { RuleClass, RuleFeature } from "../../src/ingest/rule-features";
import { DEFAULT_DYNAMICS } from "../../src/model/vessel";
import { chartObjects } from "../../src/planning-objects";
import { blanksGivenWay } from "../../src/spatial/blank-clearance";
import { buildChartIndex } from "../../src/spatial/chart-index";
import { buildPyramid } from "../../src/spatial/pyramid-build";
import { readRules, serializeRules } from "../../src/spatial/rules";
import { CHART_DATUM } from "../helpers/engine";
import { basin, land } from "../helpers/synthetic";

/**
 * A bridge or cable two charts draw, its clearance stated only on the more detailed one (plan
 * §4.11, decision 2027-01-01, #141): the Gordie Howe bridge over the Detroit River, 49.9 m in
 * NOAA's 1:12 000 cells and blank in the 1:90 000 ones. A river 22.04–22.05° E between two banks.
 */

const NOW = Date.parse("2027-01-01T12:00:00Z");
const RIVER: [number, number, number, number] = [22.03, 60.0, 22.06, 60.04];
const WATER = [
  ...basin(RIVER, 8),
  land([22.03, 60.0, 22.04, 60.04]),
  land([22.05, 60.0, 22.06, 60.04])
];
const STORE = buildPyramid(WATER, { minZoom: 12, leafZoom: 20 });
const M_PER_DEG_LAT = 111320;
const merc = (p: LonLat): XY => toMercator(p[0], p[1]);
/** A bridge from bank to bank, `north` metres off 60.02° N, from `from` to `to`. */
const across = (north = 0, from = 22.039, to = 22.051): Geom => {
  const lat = 60.02 + north / M_PER_DEG_LAT;
  return { type: "line", coords: [merc([from, lat]), merc([to, lat])] };
};

const SMALL = 0;
const HARBOUR = 1;
const info = (name: string, band: number, scale: number, source?: string): CellInfo => ({
  name,
  edition: 1,
  update: 0,
  band,
  verticalDatum: 3,
  soundingDatum: 3,
  compilationScale: scale,
  ...(source && { source })
});
const CELLS = [info("US4RIVER", 4, 90_000), info("US5RIVER", 5, 12_000)];

const bridge = (
  cellRef: number,
  clearance?: number,
  geom = across(),
  objectClass: RuleClass = "BRIDGE"
): RuleFeature => ({
  objectClass,
  geom,
  cellRef,
  ...(clearance !== undefined && { clearance })
});

/** Whether the first of `rules` gives way. */
const gaveWay = (rules: RuleFeature[], cells = CELLS): boolean =>
  blanksGivenWay(rules, cells)[0]?.gaveWay === true;

describe("a blank clearance on a small-scale chart", () => {
  test("gives way where the harbour chart draws the same bridge", () => {
    expect(gaveWay([bridge(SMALL), bridge(HARBOUR, 49.9)])).toBe(true);
    // Blank there too, it is the harbour chart's blank that a leg is held to.
    expect(gaveWay([bridge(SMALL), bridge(HARBOUR)])).toBe(true);
  });

  test("gives way within 1 mm of its own drawing, and no further", () => {
    const near = (m: number) => [bridge(SMALL), bridge(HARBOUR, 49.9, across(m))];
    expect(gaveWay(near(60))).toBe(true);
    expect(gaveWay(near(110))).toBe(false);
    // A 1:20 000 chart is drawn to 20 m.
    const finer = [info("US4RIVER", 4, 20_000), CELLS[1] as CellInfo];
    expect(gaveWay(near(12), finer)).toBe(true);
    expect(gaveWay(near(30), finer)).toBe(false);
    // However small the scale, another bridge 200 m off is not the same one.
    expect(gaveWay(near(200), [info("US2RIVER", 2, 1_000_000), CELLS[1] as CellInfo])).toBe(false);
  });

  test("stays where the harbour chart draws only part of the way across", () => {
    expect(gaveWay([bridge(SMALL), bridge(HARBOUR, 49.9, across(0, 22.039, 22.045))])).toBe(false);
    // Two harbour cells each with their half draw all of it.
    const halves = [across(0, 22.039, 22.045), across(0, 22.045, 22.051)];
    expect(gaveWay([bridge(SMALL), ...halves.map((g) => bridge(HARBOUR, 49.9, g))])).toBe(true);
  });

  test("stays where the harbour chart leaves the middle of a wide one open", () => {
    const lat = (m: number) => 60.02 + m / M_PER_DEG_LAT;
    const corners: LonLat[] = [
      [22.039, lat(-150)],
      [22.051, lat(-150)],
      [22.051, lat(150)],
      [22.039, lat(150)]
    ];
    const wide: Geom = { type: "polygon", polygons: [{ outer: corners.map(merc), holes: [] }] };
    // A line along each side and one down each end: all of its outline, none of its inside.
    const end = (lon: number): Geom => ({
      type: "line",
      coords: [merc([lon, lat(-150)]), merc([lon, lat(150)])]
    });
    const outline = [across(-150), across(150), end(22.039), end(22.051)];
    const edges = outline.map((g) => bridge(HARBOUR, 49.9, g));
    expect(gaveWay([bridge(SMALL, undefined, wide), ...edges])).toBe(false);
    expect(gaveWay([bridge(SMALL, undefined, wide), bridge(HARBOUR, 49.9, wide)])).toBe(true);
  });

  test("stays where the harbour chart's bridge leaves its line, however short the way", () => {
    const cells = [info("US4RIVER", 4, 5000), CELLS[1] as CellInfo];
    const [a, b] = [22.039, 22.051].map((lon) => merc([lon, 60.02])) as [XY, XY];
    const mid = (a[0] + b[0]) / 2;
    // The same line but for a detour of `m` metres, off it and back within 18 m; 2 Mercator m each.
    const detour = (m: number): Geom => ({
      type: "line",
      coords: [a, [mid - 18, a[1]], [mid, a[1] + 2 * m], [mid + 18, a[1]], b]
    });
    const beside = (m: number) => [bridge(SMALL), bridge(HARBOUR, 49.9, detour(m))];
    expect(gaveWay(beside(3), cells)).toBe(true);
    expect(gaveWay(beside(40), cells)).toBe(false);
  });

  test("a bridge along a parallel takes no more comparing than one just off it", () => {
    const asked = jest.spyOn(geometry, "geomRectDistance");
    const line = (north: number, tilt: number): Geom => ({
      type: "line",
      coords: [merc([22.039, 60.02 + north]), merc([22.051, 60.02 + north + tilt])]
    });
    const compared = (tilt: number): number => {
      asked.mockClear();
      const beside = bridge(HARBOUR, 49.9, line(5 / M_PER_DEG_LAT, tilt));
      expect(gaveWay([bridge(SMALL, undefined, line(0, tilt)), beside])).toBe(true);
      return asked.mock.calls.length;
    };
    // Its box has no height: each half was asked twice, and each of theirs twice again.
    expect(compared(0)).toBeLessThanOrEqual(compared(1e-6));
    asked.mockRestore();
  });

  test("stays beside another kind of object, and beside one no more detailed chart draws", () => {
    expect(gaveWay([bridge(SMALL), bridge(HARBOUR, 49.9, across(), "CBLOHD")])).toBe(false);
    expect(gaveWay([bridge(SMALL), bridge(SMALL, 49.9)])).toBe(false);
    expect(gaveWay([bridge(HARBOUR), bridge(SMALL, 49.9)])).toBe(false);
    expect(gaveWay([bridge(SMALL)])).toBe(false);
  });

  test("on an official chart stays beside a source not for navigation, which gives way to it", () => {
    const cells = [CELLS[0] as CellInfo, info("OD1ODC01", 5, 12_000, ODC_SOURCE)];
    expect(gaveWay([bridge(0), bridge(1, 49.9)], cells)).toBe(false);
    expect(gaveWay([bridge(1), bridge(0, 49.9)], cells)).toBe(true);
  });

  test("a stated clearance never gives way, whatever the more detailed chart says", () => {
    expect(gaveWay([bridge(SMALL, 12), bridge(HARBOUR, 49.9)])).toBe(false);
  });

  test("a mark saved with the index goes when the chart it gave way to does", () => {
    const [marked] = blanksGivenWay([bridge(SMALL), bridge(HARBOUR, 49.9)], CELLS);
    expect(marked?.gaveWay).toBe(true);
    expect(gaveWay([marked as RuleFeature])).toBe(false);
  });
});

describe("a leg under a bridge two charts draw", () => {
  const cell = (ref: number, rules: RuleFeature[]): ReadCell => ({
    info: CELLS[ref] as CellInfo,
    features: WATER.map((f) => ({ ...f, cellRef: ref, band: (CELLS[ref] as CellInfo).band })),
    rules
  });
  const input: RouteCheckInput = {
    coordinates: [
      [22.045, 60.015],
      [22.045, 60.025]
    ],
    departure: NOW,
    speeds: [3],
    xteLimit: 10,
    hullBuffer: 2,
    vessel: { draft: 2, length: 12, beam: 4, airHeight: 16.8 },
    dynamics: DEFAULT_DYNAMICS,
    waterLevel: () => CHART_DATUM,
    highWater: () => CHART_DATUM,
    probability: 0.01
  };
  const check = (...cells: ReadCell[]) => {
    const index = buildChartIndex(cells, { minZoom: 12, leafZoom: 20 });
    return { index, leg: checkRoute(index, input, NOW).legs[0] };
  };

  test("is held to the clearance the detailed chart states, and the planner sees one bridge", () => {
    const { index, leg } = check(
      cell(SMALL, [bridge(SMALL)]),
      cell(HARBOUR, [bridge(HARBOUR, 49.9)])
    );
    expect(leg).toMatchObject({ status: "ok", flags: [] });
    expect(chartObjects(index, [22.03, 60.0], [22.06, 60.04])).toMatchObject([
      { class: "BRIDGE", clearance: 49.9, cell: "US5RIVER" }
    ]);
    // Saved and read back, the index says the same.
    const again = { ...index, rules: readRules(serializeRules(index.rules)) };
    expect(checkRoute(again, input, NOW).legs[0]).toMatchObject({ status: "ok", flags: [] });
  });

  test("stays unverified where no chart states one, and fails one too low on either chart", () => {
    const blank = check(cell(SMALL, [bridge(SMALL)]), cell(HARBOUR, []));
    expect(blank.leg).toMatchObject({ status: "unverified", flags: ["CLEARANCE_UNKNOWN"] });
    const low = check(cell(SMALL, [bridge(SMALL, 12)]), cell(HARBOUR, [bridge(HARBOUR, 49.9)]));
    expect(low.leg).toMatchObject({ status: "fail", flags: ["AIR_DRAFT"] });
  });
});
