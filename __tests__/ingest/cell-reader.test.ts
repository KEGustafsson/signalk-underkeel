import fs from "fs";
import os from "os";
import path from "path";
import type { CellLayers } from "../../src/ingest/cell-reader";
import {
  cellInfoFromDsid,
  cellLayers,
  directoryLayers,
  readCellDirectory,
  readCellLayers
} from "../../src/ingest/cell-reader";
import type { GeoJsonFeatureCollection } from "../../src/ingest/s57-geojson";
import {
  parseCatalogue,
  usageBandFromName,
  usageBandFromScale,
  usageBandOf
} from "../../src/ingest/cells";
import type { ChartFeature } from "../../src/ingest/features";
import { hazardDepth, parseLayer, toParts } from "../../src/ingest/s57-geojson";

const FIXTURES = path.resolve(__dirname, "..", "..", "fixtures", "enc");

function byClass(features: ChartFeature[], objectClass: string) {
  return features.filter((f) => f.objectClass === objectClass);
}

describe("S-57 GeoJSON ingest", () => {
  const cell = readCellDirectory(path.join(FIXTURES, "FI5SYNTH"), 0);

  test("reads provenance from DSID", () => {
    expect(cell.info).toEqual({
      name: "FI5SYNTH",
      edition: 3,
      update: 1,
      issueDate: "20260101",
      band: 5,
      verticalDatum: 13,
      soundingDatum: 13
    });
  });

  describe("without coverage", () => {
    const layer = (geometry: object | null, properties: object) =>
      ({
        type: "FeatureCollection",
        features: [{ type: "Feature", geometry, properties }]
      }) as GeoJsonFeatureCollection;
    const point = { type: "Point", coordinates: [22.01, 60.005] };
    /** A cell whose header states `meta` meta objects, with one feature in each of `layers`. */
    const cellOf = (meta: number | undefined, layers: Record<string, object>) => {
      const all: Record<string, GeoJsonFeatureCollection> = {
        DSID: layer(null, { DSID_DSNM: "US5TEST1.000", DSSI_NOMR: meta }),
        ...Object.fromEntries(Object.entries(layers).map(([l, p]) => [l, layer(point, p)]))
      };
      const read = cellLayers(
        (name) => all[name],
        (name) => name in all
      );
      return readCellLayers(read, "US5TEST1", 0);
    };

    test("an overlay whose header states no meta objects is read as one, and holds nothing", () => {
      const overlay = { info: { overlay: true }, features: [], rules: [] };
      expect(cellOf(0, {})).toMatchObject(overlay);
      // A buoy's node of low accuracy charts nothing either.
      expect(cellOf(0, { QUAPOS: { QUAPOS: 4 } })).toMatchObject(overlay);
      expect(cell.info.overlay).toBeUndefined();
    });

    test.each<[string, number | undefined, Record<string, object>]>([
      ["whose header states meta objects, as one cut short does", 7, {}],
      ["whose header does not say", undefined, {}],
      ["with a rock", 0, { UWTROC: { WATLEV: 3 } }],
      ["with a bridge", 0, { BRIDGE: { VERCLR: 12 } }]
    ])("a cell %s is refused", (_, meta, layers) => {
      expect(() => cellOf(meta, layers)).toThrow(/no M_COVR coverage/);
    });
  });

  test("maps object classes to roles", () => {
    const f = cell.features;
    expect(byClass(f, "M_COVR")[0]?.role).toBe("coverage");
    expect(byClass(f, "M_QUAL").map((q) => (q.role === "quality" ? q.catzoc : 0))).toEqual([
      2, 3, 4
    ]);
    expect(byClass(f, "SWPARE")[0]).toMatchObject({ role: "swept", depth: 8 });
    expect(byClass(f, "DEPARE").map((d) => (d.role === "depth" ? d.depth : NaN))).toEqual([10, 2]);
    expect(byClass(f, "LNDARE")[0]).toMatchObject({ role: "depth", depth: -Infinity });
    expect(byClass(f, "UWTROC")[0]).toMatchObject({
      role: "depth",
      depth: 3.5,
      hazard: true,
      lnam: "FI5-ROCK"
    });
  });

  test("splits 3-D sounding multipoints into point depths", () => {
    const soundings = byClass(cell.features, "SOUNDG");
    expect(soundings.map((s) => (s.role === "depth" ? s.depth : NaN))).toEqual([12.3, 1.8]);
    expect(soundings.every((s) => s.geom.type === "point")).toBe(true);
  });

  test("every feature carries its cell reference and band", () => {
    expect(cell.features.every((f) => f.cellRef === 0 && f.band === 5)).toBe(true);
  });

  test("band falls back to an override when the name has none", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "synthetic-cell-"));
    try {
      fs.copyFileSync(
        path.join(FIXTURES, "FI5SYNTH", "M_COVR.geojson"),
        path.join(dir, "M_COVR.geojson")
      );
      expect(() => readCellDirectory(dir, 0)).toThrow(/usage band/);
      expect(readCellDirectory(dir, 0, 3).info.band).toBe(3);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing directory or a cell without coverage is refused", () => {
    expect(() => readCellDirectory(path.join(FIXTURES, "missing-cell"), 0)).toThrow(
      /does not exist/
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "FI5EMPTY-"));
    try {
      expect(() => readCellDirectory(dir, 0, 5)).toThrow(/no M_COVR coverage/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("depth and height units", () => {
  const span = {
    type: "LineString",
    coordinates: [
      [22.0, 60.0],
      [22.01, 60.0]
    ]
  };
  const overhead = (props: Record<string, unknown>): GeoJsonFeatureCollection => ({
    type: "FeatureCollection",
    features: [{ type: "Feature", geometry: span as never, properties: props }]
  });
  /**
   * FI5SYNTH with DSID units `units` and a bridge and a cableway 33 height units clear, and
   * `extra` layers.
   */
  function synth(
    units: Record<string, unknown>,
    extra: Record<string, GeoJsonFeatureCollection> = {}
  ): CellLayers {
    const own = directoryLayers(path.join(FIXTURES, "FI5SYNTH"));
    return cellLayers(
      (layer) => {
        if (extra[layer]) {
          return extra[layer];
        }
        if (layer === "DSID") {
          const dsid = own("DSID") as GeoJsonFeatureCollection;
          const f = dsid.features[0];
          return {
            ...dsid,
            features: [{ ...f, properties: { ...f?.properties, ...units } }]
          } as never;
        }
        if (layer === "BRIDGE" || layer === "CONVYR") {
          return overhead({ VERCLR: 33 });
        }
        return own(layer);
      },
      (layer) => extra[layer] !== undefined || own.has(layer)
    );
  }
  const depths = (layers: CellLayers, cls: string) =>
    byClass(readCellLayers(layers, "FI5SYNTH", 0).features, cls).map((f) =>
      f.role === "depth" || f.role === "swept" ? f.depth : NaN
    );

  test("depths in feet or fathoms and heights in feet are read in metres", () => {
    const feet = synth({ DSPM_DUNI: 3, DSPM_HUNI: 2 });
    expect(depths(feet, "DEPARE").map((d) => +d.toFixed(4))).toEqual([3.048, 0.6096]);
    expect(depths(feet, "SOUNDG").map((d) => +d.toFixed(4))).toEqual([3.749, 0.5486]);
    expect(depths(feet, "UWTROC").map((d) => +d.toFixed(4))).toEqual([1.0668]);
    expect(depths(synth({ DSPM_DUNI: 4 }), "SWPARE").map((d) => +d.toFixed(4))).toEqual([14.6304]);
    const rules = readCellLayers(feet, "FI5SYNTH", 0).rules;
    expect(rules.map((r) => [r.objectClass, +(r.clearance ?? NaN).toFixed(4)])).toEqual([
      ["BRIDGE", 10.0584],
      ["CONVYR", 10.0584]
    ]);
    // Metres, stated or not, are read as they are.
    expect(depths(synth({ DSPM_DUNI: 1, DSPM_HUNI: 1 }), "DEPARE")).toEqual([10, 2]);
  });

  test("a sounding accuracy in fathoms is read in metres, and one in feet is not narrowed", () => {
    const quality = (u: Record<string, unknown>) => {
      const m = overhead({ CATZOC: 1, SOUACC: 2 });
      const area = {
        ...m,
        features: m.features.map((f) => ({
          ...f,
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [22.0, 60.0],
                [22.01, 60.0],
                [22.01, 60.01],
                [22.0, 60.0]
              ]
            ]
          } as never
        }))
      };
      const read = readCellLayers(synth(u, { M_QUAL: area }), "FI5SYNTH", 0).features;
      return byClass(read, "M_QUAL").map((f) => (f.role === "quality" ? f.souacc : NaN));
    };
    expect(quality({ DSPM_DUNI: 4 }).map((v) => +(v ?? NaN).toFixed(4))).toEqual([3.6576]);
    expect(quality({ DSPM_DUNI: 3 })).toEqual([2]);
    expect(quality({ DSPM_DUNI: 1 })).toEqual([2]);
  });

  test("an M_UNIT area in other units than the DSID's refuses the cell", () => {
    const area = (props: Record<string, unknown>) => ({ M_UNIT: overhead(props) });
    expect(() =>
      readCellLayers(synth({ DSPM_DUNI: 4 }, area({ DUNITS: 1 })), "FI5SYNTH", 0)
    ).toThrow(/M_UNIT area states depth units DUNITS 1/);
    expect(() => readCellLayers(synth({}, area({ HUNITS: 2 })), "FI5SYNTH", 0)).toThrow(/HUNITS 2/);
    // The DSID's own units stated again, or other units of position only, are read.
    expect(depths(synth({ DSPM_DUNI: 3 }, area({ DUNITS: 3, PUNITS: 2 })), "DEPARE")).toHaveLength(
      2
    );
  });

  test("a cell in fathoms and feet, or in units S-57 does not list, is refused", () => {
    expect(() => readCellLayers(synth({ DSPM_DUNI: 2 }), "FI5SYNTH", 0)).toThrow(/DSPM_DUNI 2/);
    expect(() => readCellLayers(synth({ DSPM_HUNI: 3 }), "FI5SYNTH", 0)).toThrow(/DSPM_HUNI 3/);
  });
});

describe("datum areas", () => {
  const area = (verdat: unknown) => ({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [22, 60],
              [22.01, 60],
              [22.01, 60.01],
              [22, 60]
            ]
          ]
        },
        properties: { VERDAT: verdat }
      }
    ]
  });

  function withAreas(sdat: unknown, vdat: unknown) {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "datum-areas-")), "FI5SYNTH");
    fs.cpSync(path.join(FIXTURES, "FI5SYNTH"), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "M_SDAT.geojson"), JSON.stringify(area(sdat)));
    fs.writeFileSync(path.join(dir, "M_VDAT.geojson"), JSON.stringify(area(vdat)));
    try {
      return readCellDirectory(dir, 0).info;
    } finally {
      fs.rmSync(path.dirname(dir), { recursive: true, force: true });
    }
  }

  test("M_SDAT or M_VDAT areas on another VERDAT than the DSID are recorded", () => {
    expect(withAreas(24, 13).datumAreas).toEqual([24]);
    expect(withAreas("13", "3").datumAreas).toEqual([3]);
  });

  test("areas on the DSID datum leave the cell on that datum", () => {
    expect(withAreas(13, 13).datumAreas).toBeUndefined();
    expect(readCellDirectory(path.join(FIXTURES, "FI5SYNTH"), 0).info.datumAreas).toBeUndefined();
  });

  test("datum areas survive cells.json", () => {
    const info = withAreas(24, 13);
    const json = JSON.parse(JSON.stringify({ version: 1, cells: [info] })) as unknown;
    expect(parseCatalogue(json).cells[0]?.datumAreas).toEqual([24]);
  });
});

describe("hazard depth rules", () => {
  test("VALSOU wins, dry hazards are land, unknown depths are datum level", () => {
    expect(hazardDepth({ VALSOU: 2.1, WATLEV: 1 })).toBe(2.1);
    expect(hazardDepth({ VALSOU: "1.5" })).toBe(1.5);
    expect(hazardDepth({ WATLEV: 1 })).toBe(-Infinity);
    expect(hazardDepth({ WATLEV: 2 })).toBe(-Infinity);
    expect(hazardDepth({ WATLEV: 3 })).toBe(0);
    expect(hazardDepth({})).toBe(0);
  });

  test("hazards that dry at low water without VALSOU are land, not datum level", () => {
    expect(hazardDepth({ WATLEV: 4 })).toBe(-Infinity);
    expect(hazardDepth({ WATLEV: "4" })).toBe(-Infinity);
    expect(hazardDepth({ WATLEV: 6 })).toBe(-Infinity);
    expect(hazardDepth({ WATLEV: 4, VALSOU: -0.4 })).toBe(-0.4);
    expect(hazardDepth({ WATLEV: 5 })).toBe(0);
  });
});

describe("layer parsing edge cases", () => {
  const ctx = { cellRef: 2, band: 4 };
  const fc = (geometry: unknown, properties: Record<string, unknown> = {}) => ({
    type: "FeatureCollection" as const,
    features: [{ type: "Feature" as const, geometry: geometry as never, properties }]
  });

  test("M_COVR with CATCOV 2 is not coverage", () => {
    const poly = {
      type: "Polygon",
      coordinates: [
        [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 0]
        ]
      ]
    };
    expect(parseLayer("M_COVR", fc(poly, { CATCOV: 2 }), ctx)).toEqual([]);
    expect(parseLayer("M_COVR", fc(poly, { CATCOV: 1 }), ctx)).toHaveLength(1);
  });

  test("area classes ignore non-area geometry", () => {
    const line = {
      type: "LineString",
      coordinates: [
        [0, 0],
        [1, 1]
      ]
    };
    expect(parseLayer("DEPARE", fc(line, { DRVAL1: 3 }), ctx)).toEqual([]);
    expect(parseLayer("M_QUAL", fc(line, { CATZOC: 1 }), ctx)).toEqual([]);
    expect(parseLayer("SWPARE", fc(line, { DRVAL1: 3 }), ctx)).toEqual([]);
  });

  test("coastline is a land line; missing CATZOC is unassessed", () => {
    const line = {
      type: "MultiLineString",
      coordinates: [
        [
          [0, 0],
          [1, 1]
        ],
        [
          [2, 2],
          [3, 3]
        ]
      ]
    };
    const coast = parseLayer("COALNE", fc(line), ctx);
    expect(coast).toHaveLength(2);
    expect(coast[0]).toMatchObject({ role: "depth", depth: -Infinity, hazard: true });
    const poly = {
      type: "MultiPolygon",
      coordinates: [
        [
          [
            [0, 0],
            [1, 0],
            [1, 1],
            [0, 0]
          ]
        ]
      ]
    };
    expect(parseLayer("M_QUAL", fc(poly), ctx)[0]).toMatchObject({ catzoc: 6 });
  });

  test("malformed coordinates are refused with the layer named, never turned into NaN", () => {
    const bad = [
      { type: "Point", coordinates: [] },
      { type: "Point", coordinates: ["22", 60] },
      { type: "Point", coordinates: [22, NaN] },
      { type: "MultiPoint", coordinates: "x" },
      {
        type: "LineString",
        coordinates: [
          [22, 60],
          [null, 60]
        ]
      },
      { type: "Polygon", coordinates: [] },
      { type: "Polygon", coordinates: [[]] },
      {
        type: "Polygon",
        coordinates: [
          [
            [22, 60],
            [22.1, 60],
            [22, 60]
          ]
        ]
      },
      {
        type: "Polygon",
        coordinates: [
          [
            [22, 60],
            [22.1, 60],
            [22.1, 60.1],
            [22, 60]
          ],
          [[22.05, 60.05]]
        ]
      },
      { type: "MultiPolygon", coordinates: [] },
      { type: "MultiPoint", coordinates: [] },
      { type: "LineString", coordinates: [[22, 60]] },
      { type: "MultiLineString", coordinates: [] }
    ];
    for (const geometry of bad) {
      expect(() => parseLayer("UWTROC", fc(geometry, { VALSOU: 1 }), ctx)).toThrow(
        /^UWTROC feature 0: /
      );
    }
  });

  test("unsupported geometries and null geometry yield nothing", () => {
    expect(toParts(null)).toEqual([]);
    expect(toParts({ type: "GeometryCollection" })).toEqual([]);
  });
});

describe("cell catalogue", () => {
  test("usage band comes from the third character of the name", () => {
    expect(usageBandFromName("FI5ABCDE")).toBe(5);
    expect(usageBandFromName("FI9ABCDE")).toBeUndefined();
    expect(usageBandFromName("synthetic")).toBeUndefined();
  });

  test("parses and validates cells.json", () => {
    const cat = parseCatalogue({ version: 1, cells: [{ name: "FI4X", edition: 2, update: 0 }] });
    expect(cat.cells[0]).toMatchObject({ name: "FI4X", band: 4, edition: 2 });
    expect(() => parseCatalogue({ version: 2, cells: [] })).toThrow(/version/);
    expect(() => parseCatalogue({ version: 1 })).toThrow(/cells array/);
    expect(() => parseCatalogue(null)).toThrow(/object/);
    expect(() => parseCatalogue({ version: 1, cells: [{ name: "x" }] })).toThrow(/usage band/);
    expect(() => parseCatalogue({ version: 1, cells: [null] })).toThrow(/not an object/);
    expect(() => parseCatalogue({ version: 1, cells: [{}] })).toThrow(/name/);
  });

  test("usage band from a compilation scale follows the IHO S-65 ranges", () => {
    const cases: [number, number][] = [
      [3_500_000, 1],
      [1_500_000, 1],
      [1_499_999, 2],
      [350_000, 2],
      [349_999, 3],
      [90_000, 3],
      [89_999, 4],
      [22_000, 4],
      [21_999, 5],
      [12_000, 5],
      [4_000, 5],
      [3_999, 6],
      [2_000, 6]
    ];
    expect(cases.map(([scale]) => usageBandFromScale(scale))).toEqual(cases.map(([, b]) => b));
    expect(usageBandFromScale(undefined)).toBeUndefined();
    expect(usageBandFromScale(0)).toBeUndefined();
  });

  test("usage band: the name first, then DSID_INTU, then the compilation scale", () => {
    expect(usageBandOf("FI5ABCDE", 3, 90_000)).toBe(5);
    expect(usageBandOf("1R7WAD07", 4, 2_000)).toBe(4);
    expect(usageBandOf("1R7WAD07", 7, 2_000)).toBe(6);
    expect(usageBandOf("1R7WAD07", 7, undefined)).toBeUndefined();
  });

  test("an Inland ENC cell (purpose 7 in name and DSID) takes its band from its scale", () => {
    // Rijkswaterstaat's Waddenzee cells: 1R7WAD01-16, DSID_INTU 7, DSPM_CSCL 2000.
    const props = { DSID_DSNM: "1R7WAD07.000", DSID_INTU: 7, DSPM_CSCL: 2000 };
    expect(cellInfoFromDsid(props, "x")).toMatchObject({
      name: "1R7WAD07",
      band: 6,
      compilationScale: 2000
    });
    expect(cellInfoFromDsid({ ...props, DSPM_CSCL: undefined }, "x").band).toBeUndefined();
  });

  test("DSID without a dataset name falls back to the directory name", () => {
    expect(cellInfoFromDsid({}, "FI3ZZZ")).toMatchObject({ name: "FI3ZZZ", band: 3, edition: 0 });
  });
});
