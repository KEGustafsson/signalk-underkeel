import fs from "fs";
import os from "os";
import path from "path";
import { readCellDirectory } from "../../src/ingest/cell-reader";
import type { StagedTile } from "../../src/ingest/odc";
import {
  ODC_CELL_NAME,
  odcCellLayers,
  tileBbox,
  writeOdcCell,
  writeStagedTile
} from "../../src/ingest/odc";
import { stitchLines, uncoveredAreas } from "../../src/ingest/odc-lines";
import { parseRuleLayer } from "../../src/ingest/rule-features";
import type { GeoJsonFeature } from "../../src/ingest/s57-geojson";
import type { Bbox } from "../../src/ingest/wfs";
import type { LonLatPoint, TestFeature } from "../helpers/mvt-encode";
import { encodeTile } from "../helpers/mvt-encode";

/**
 * A fairway authority's navigation lines, bridges and restricted areas on Open Data Charts
 * (`ingest/odc-lines.ts`): the FTIA's, as the charts carry them in Finland.
 */

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-odc-lines-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** Two z15 tiles side by side in the Turku archipelago. */
const A = { z: 15, x: 18418, y: 9479 };
const B = { z: 15, x: 18419, y: 9479 };
const [aw, as, , an] = tileBbox(A);
const [, , be] = tileBbox(B);
const BOX: Bbox = [aw, as, be, an];
const lonAt = (f: number): number => aw + (be - aw) * f;
const latAt = (f: number): number => as + (an - as) * f;
const p = (fx: number, fy: number): LonLatPoint => [lonAt(fx), latAt(fy)];

const rect = (x0: number, y0: number, x1: number, y1: number): LonLatPoint[][] => [
  [p(x0, y0), p(x1, y0), p(x1, y1), p(x0, y1), p(x0, y0)]
];

/** A boat route's line along the middle, cut into its two tiles as the charts cut it. */
const LINE = {
  LNAM: "ftia-line.302700-e22n60",
  CATTRK: 2,
  TRAFIC: 4,
  DRVAL1: 2.7,
  DRAUGHT: 2.4,
  FAIRWAY_CLASS: "2,6",
  OBJNAM: "Lillmälö-Askgrund väylä",
  INFORM:
    "Fairway navigation line of a commercial fairway (VL2) and boat route (VL6), laid out for 2.4 m draught, swept to 2.7 m below MW2005"
};
const SWEPT = (lnam: string): Record<string, unknown> => ({
  LNAM: lnam,
  DRVAL1: 2.7,
  OBJNAM: "Lillmälö-Askgrund väylä",
  INFORM: "Fairway area swept to 2.7 m below MW2005"
});

/** What each tile holds: tippecanoe cuts a line at its tile, with a little buffer past it. */
function tiles(extra: Record<string, TestFeature[]> = {}): StagedTile[] {
  const layers = (west: number, east: number): Record<string, TestFeature[]> => ({
    DEPARE: [{ polygon: [rect(west, 0, east, 1)], properties: { DRVAL1: 0, DRVAL2: 3 } }],
    // The line's swept areas, with a gap under a bridge between 0.45 and 0.55.
    DRGARE: [
      ...(west < 0.45
        ? [{ polygon: [rect(0.05, 0.4, 0.45, 0.6)], properties: SWEPT("ftia-fairway.1-e22n60") }]
        : []),
      ...(east > 0.55
        ? [{ polygon: [rect(0.55, 0.4, 0.95, 0.6)], properties: SWEPT("ftia-fairway.2-e22n60") }]
        : []),
      // An area no line runs through, which wants a derived centre line.
      ...(west < 0.3
        ? [{ polygon: [rect(0.1, 0.8, 0.3, 0.86)], properties: SWEPT("ftia-fairway.3-e22n60") }]
        : [])
    ],
    RECTRC: [
      { line: [[p(Math.max(west, 0.02), 0.5), p(Math.min(east, 0.98), 0.5)]], properties: LINE },
      // A track the charts lay out for nothing: an ordinary recommended track.
      {
        line: [[p(Math.max(west, 0.1), 0.2), p(Math.min(east, 0.9), 0.2)]],
        properties: { TRAFIC: 1 }
      }
    ]
  });
  return [
    { ...A, data: encodeTile(A, { ...layers(-0.01, 0.51), ...extra }) },
    { ...B, data: encodeTile(B, layers(0.49, 1.01)) }
  ];
}

const features = (layers: Record<string, { features: GeoJsonFeature[] }>, name: string) =>
  layers[name]?.features ?? [];

describe("a fairway authority's navigation lines on Open Data Charts", () => {
  const { layers } = odcCellLayers(tiles(), BOX, new Date(0), 3);

  test("a line cut into tiles is one navigation line again, under its own name", () => {
    const [line, ...more] = features(layers, "NAVLINE");
    expect(more).toEqual([]);
    expect(line?.properties?.LNAM).toBe("ftia-line.302700");
    const coords = line?.geometry?.coordinates as LonLatPoint[];
    expect(coords[0]?.[0]).toBeCloseTo(lonAt(0.02), 6);
    expect(coords[coords.length - 1]?.[0]).toBeCloseTo(lonAt(0.98), 6);
  });

  test("it is read with the draft and depth it is laid out for, two-way, a boating route", () => {
    const [rule] = parseRuleLayer(
      "NAVLINE",
      { type: "FeatureCollection", features: features(layers, "NAVLINE") },
      0
    );
    expect(rule).toMatchObject({
      objectClass: "NAVLINE",
      twoWay: true,
      designDraft: 2.4,
      depth: 2.7,
      name: "Lillmälö-Askgrund väylä",
      boatRoute: true
    });
  });

  test("a track laid out for nothing stays a track", () => {
    const tracks = features(layers, "RECTRC").filter((f) => f.properties?.TRAFIC === 1);
    expect(tracks.length).toBeGreaterThan(0);
  });

  test("centre lines are derived only for the swept area no navigation line runs through", () => {
    const derived = features(layers, "RECTRC").filter((f) => f.properties?.TRAFIC === undefined);
    expect(derived.length).toBeGreaterThan(0);
    const lats = derived.flatMap((f) =>
      (f.geometry?.coordinates as LonLatPoint[]).map((c) => c[1])
    );
    // Every derived point lies in the third area, none along the navigation line's.
    expect(Math.min(...lats)).toBeGreaterThan(latAt(0.75));
  });

  test("the gap under the bridge is bridged along the line, held to the depth it is swept to", () => {
    const strips = features(layers, "FAIRWAYGAP");
    expect(strips).toHaveLength(1);
    expect(strips[0]?.properties?.DRVAL1).toBe(2.7);
    const lons = (strips[0]?.geometry?.coordinates as LonLatPoint[][]).flat().map((c) => c[0]);
    expect(Math.min(...lons)).toBeLessThan(lonAt(0.46));
    expect(Math.max(...lons)).toBeGreaterThan(lonAt(0.54));
  });
});

describe("the charts' own rule objects", () => {
  test("bridges, restricted areas and leading lines reach the cell's rules", () => {
    const tiles_ = tiles({
      BRIDGE: [
        {
          line: [[p(0.5, 0.35), p(0.5, 0.65)]],
          properties: { VERCLR: 6, OBJNAM: "Lillholmenin silta" }
        }
      ],
      RESARE: [
        {
          polygon: [rect(0.1, 0.3, 0.4, 0.7)],
          properties: { RESTRN: "13,27", INFORM: "Speed limit 10 km/h" }
        }
      ],
      NAVLNE: [{ line: [[p(0.1, 0.1), p(0.4, 0.1)]], properties: { ORIENT: 92.4, CATNAV: 3 } }]
    });
    const staging = path.join(TMP, "rules.bin");
    const fd = fs.openSync(staging, "w");
    tiles_.forEach((t) => writeStagedTile(fd, t));
    fs.closeSync(fd);
    const dir = path.join(TMP, ODC_CELL_NAME);
    writeOdcCell({ tiles: staging, dir, bbox: BOX, now: new Date(0).toISOString() });
    const { rules } = readCellDirectory(dir, 0);
    const byClass = (cls: string) => rules.filter((r) => r.objectClass === cls);
    expect(byClass("BRIDGE")[0]).toMatchObject({ clearance: 6, name: "Lillholmenin silta" });
    expect(byClass("RESARE")[0]?.restrictions).toEqual([13, 27]);
    expect(byClass("NAVLNE")[0]?.orient).toBeCloseTo(92.4, 6);
    expect(byClass("NAVLINE")[0]).toMatchObject({ designDraft: 2.4, depth: 2.7 });
    expect(byClass("FAIRWAYGAP")[0]?.depth).toBe(2.7);
  });
});

describe("stitching and covering", () => {
  const piece = (lnam: string | undefined, coords: LonLatPoint[]): GeoJsonFeature => ({
    type: "Feature",
    geometry: { type: "LineString", coordinates: coords },
    properties: lnam === undefined ? {} : { LNAM: lnam }
  });

  test("pieces join end to start, either turned round; other lines and unnamed pieces stay apart", () => {
    const out = stitchLines([
      piece("ftia-line.1-e22n60", [
        [22.5, 60.2],
        [22.6, 60.2]
      ]),
      // Turned round, and across a chart square's edge: another square's name for the line.
      piece("ftia-line.1-e23n60", [
        [22.7, 60.2],
        [22.6000005, 60.2000005]
      ]),
      piece("ftia-line.2-e22n60", [
        [22.6, 60.2],
        [22.6, 60.3]
      ]),
      piece(undefined, [
        [22.1, 60.1],
        [22.2, 60.1]
      ])
    ]);
    const one = out.find((f) => f.properties?.LNAM === "ftia-line.1");
    // Joined at the ends that lay together, the second piece turned round.
    expect(one?.geometry?.coordinates).toEqual([
      [22.5, 60.2],
      [22.6, 60.2],
      [22.6000005, 60.2000005],
      [22.7, 60.2]
    ]);
    expect(out).toHaveLength(3);
  });

  test("an area a line runs through between its vertices is covered", () => {
    const area: LonLatPoint[][] = [
      [
        [22.4, 60.19],
        [22.41, 60.19],
        [22.41, 60.21],
        [22.4, 60.21],
        [22.4, 60.19]
      ]
    ];
    const across = piece("ftia-line.1", [
      [22.3, 60.2],
      [22.5, 60.2]
    ]);
    expect(uncoveredAreas([area], [across])).toEqual([]);
    expect(uncoveredAreas([area], [])).toEqual([area]);
    // An area narrower than the line's segments, crossed between its vertices.
    const sliver: LonLatPoint[][] = [
      [
        [22.00004, 59.9999],
        [22.00012, 59.9999],
        [22.00012, 60.0001],
        [22.00004, 60.0001],
        [22.00004, 59.9999]
      ]
    ];
    const long = piece("ftia-line.2", [
      [22, 60],
      [22.002, 60]
    ]);
    expect(uncoveredAreas([sliver], [long])).toEqual([]);
    // A line wholly inside a hole runs through none of the area.
    const ring: LonLatPoint[][] = [
      [
        [22.3, 60.1],
        [22.5, 60.1],
        [22.5, 60.3],
        [22.3, 60.3],
        [22.3, 60.1]
      ],
      [
        [22.35, 60.15],
        [22.45, 60.15],
        [22.45, 60.25],
        [22.35, 60.25],
        [22.35, 60.15]
      ]
    ];
    const inHole = piece("ftia-line.3", [
      [22.38, 60.2],
      [22.42, 60.2]
    ]);
    expect(uncoveredAreas([ring], [inHole])).toEqual([ring]);
  });
});
