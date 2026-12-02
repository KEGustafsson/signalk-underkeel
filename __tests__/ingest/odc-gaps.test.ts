import type { GeoJsonFeature } from "../../src/ingest/s57-geojson";
import {
  CELL_LEVEL,
  odcFairwayGaps,
  odcLineLayers,
  referenceOfInform
} from "../../src/ingest/odc-gaps";
import { DEFAULT_DREDGED, readAsDredged } from "../../src/ingest/odc";

/**
 * Gaps in a fairway the charts sweep (plan §4.2, decision 2026-12-01): two areas of one fairway
 * with 70 m between them, as under the bridge at Lillholmen, Pargas. Metres east and north of
 * LON0, LAT0.
 */

const LON0 = 22.28;
const LAT0 = 60.27;
const KX = 111_320 * Math.cos((LAT0 * Math.PI) / 180);
const ll = (x: number, y: number): number[] => [LON0 + x / KX, LAT0 + y / 111_320];
const rect = (x0: number, y0: number, x1: number, y1: number): number[][][] => [
  [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)]
];

function area(rings: number[][][], props: Record<string, unknown>): GeoJsonFeature {
  return {
    type: "Feature",
    geometry: { type: "MultiPolygon", coordinates: [rings] },
    properties: { DRVAL1: 2.7, ...props }
  } as GeoJsonFeature;
}

const named = (name: string, inform?: string) => ({
  OBJNAM: name,
  ...(inform && { INFORM: inform })
});

/** West area x −400…0, east area x 70…470, 36 m wide on y = 0. */
const WEST = rect(-400, -18, 0, 18);
const EAST = rect(70, -18, 470, 18);
const BOX = [LON0 - 0.02, LAT0 - 0.01, LON0 + 0.02, LAT0 + 0.01] as [
  number,
  number,
  number,
  number
];

describe("an Open Data Charts fairway's gaps", () => {
  test("two areas of one fairway are bridged along their centre line, with a strip at their depth", () => {
    const props = named("Haverö-Högen veneväylä", "Fairway area swept to 2.7 m below MW2020");
    const layers = odcLineLayers([WEST, EAST], [area(WEST, props), area(EAST, props)], BOX);
    const strips = layers.FAIRWAYGAP?.features ?? [];
    expect(strips).toHaveLength(1);
    expect(strips[0]?.properties?.DRVAL1).toBe(2.7);
    // The bridge is a line of its own, from one area's centre line to the other's.
    const lines = layers.RECTRC?.features ?? [];
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });

  test("areas of different fairways, or on different reference levels, are not bridged", () => {
    const a = area(WEST, named("A"));
    const b = area(EAST, named("B"));
    expect(odcLineLayers([WEST, EAST], [a, b], BOX).FAIRWAYGAP).toBeUndefined();
    const levels = [
      area(WEST, named("A", "swept to 2.7 m below MW2020")),
      area(EAST, named("A", "swept to 2.7 m below N2000"))
    ];
    expect(odcLineLayers([WEST, EAST], levels, BOX).FAIRWAYGAP).toBeUndefined();
  });

  test("areas the charts do not name are never bridged, whatever their depth", () => {
    const unnamed = odcLineLayers([WEST, EAST], [area(WEST, {}), area(EAST, {})], BOX);
    expect(unnamed.FAIRWAYGAP).toBeUndefined();
  });

  test("a named fairway is bridged outside Finland too, on the cell's own level", () => {
    const props = named("Kanal A");
    const layers = odcLineLayers([WEST, EAST], [area(WEST, props), area(EAST, props)], BOX);
    expect(layers.FAIRWAYGAP?.features).toHaveLength(1);
  });

  test("a gap wider than 150 m is not bridged", () => {
    const far = rect(220, -18, 620, 18);
    const props = named("Kanal A");
    const layers = odcLineLayers([WEST, far], [area(WEST, props), area(far, props)], BOX);
    expect(layers.FAIRWAYGAP).toBeUndefined();
  });

  test("a gap with another swept area across it, off its middle, is not bridged", () => {
    // The ends 100 m apart, another fairway's area 20–30 m from the west end: the gap's middle
    // is clear of it, but the way across is not one gap.
    const east = rect(100, -18, 500, 18);
    const across = rect(20, -40, 30, 40);
    const props = named("Kanal A");
    const clear = odcLineLayers([WEST, east], [area(WEST, props), area(east, props)], BOX);
    expect(clear.FAIRWAYGAP?.features).toHaveLength(1);
    const swept = odcLineLayers(
      [WEST, east],
      [area(WEST, props), area(east, props), area(across, named("Kanal B"))],
      BOX
    );
    expect(swept.FAIRWAYGAP).toBeUndefined();
  });

  test("an area laid over an end's own area does not keep the gap from being bridged", () => {
    // Another fairway's area inside the west area, by the west line's end: its water is the
    // west area's, not across the gap.
    const inside = rect(-10, -10, -2, 10);
    const props = named("Kanal A");
    const layers = odcLineLayers(
      [WEST, EAST],
      [area(WEST, props), area(inside, named("Kanal B")), area(EAST, props)],
      BOX
    );
    expect(layers.FAIRWAYGAP?.features).toHaveLength(1);
  });

  test("with no lines to bridge, nothing is drawn", () => {
    expect(odcFairwayGaps([], [area(WEST, {})])).toEqual({ bridges: [], strips: [] });
  });

  test("an area's reference level is the one its INFORM states, else the cell's own", () => {
    expect(referenceOfInform("Fairway area swept to 3.2 m below MW2008")).toBe("MW2008");
    expect(referenceOfInform(undefined)).toBe(CELL_LEVEL);
  });
});

describe("which dredged and swept areas are read as dredged", () => {
  // Areas of several producers, as Open Data Charts name them in their LNAM.
  const sources = [
    "ftia-fairway.1-e22n60",
    "DE00001",
    "SE00001",
    "SHOM00001",
    "OSM00001",
    undefined
  ];
  const of = (lnam: string | undefined, depth: number | undefined) =>
    area(WEST, { ...(lnam !== undefined && { LNAM: lnam }), DRVAL1: depth });

  test("by default every one with a stated depth, whoever published it", () => {
    expect(DEFAULT_DREDGED).toBe("all");
    expect(sources.every((s) => readAsDredged(of(s, 3.2), DEFAULT_DREDGED))).toBe(true);
  });

  test("one with no depth, or none above 0 m, states no guarantee and is a depth area", () => {
    expect(sources.some((s) => readAsDredged(of(s, undefined), "all"))).toBe(false);
    expect(sources.some((s) => readAsDredged(of(s, 0), "all"))).toBe(false);
  });

  test("with none, not one", () => {
    expect(sources.some((s) => readAsDredged(of(s, 3.2), "none"))).toBe(false);
  });
});
