import fs from "fs";
import os from "os";
import path from "path";
import type { Feature, SpatialRef } from "@dirkwa/s-100/s101";
import { readCellLayers } from "../../src/ingest/cell-reader";
import { usageBandFromScale } from "../../src/ingest/cells";
import { ODC_SOURCE } from "../../src/ingest/odc";
import { POSITION_LAYER } from "../../src/ingest/s57-geojson";
import {
  geometryOf,
  isOdcS101Cell,
  isS101File,
  readS101Cell,
  s101Bounds,
  s101Layers
} from "../../src/ingest/s101-cell";
import { s101VersionRank } from "../../src/ingest/s101-files";
import { sigmaFor } from "../../src/spatial/quality";
import type { Attrs } from "../helpers/s101-dataset";
import { DatasetBuilder, square } from "../helpers/s101-dataset";

/**
 * S-101 cells read as the S-57 layers the cell reader parses: the feature types, attributes
 * and meta features the index and the rule checks use, under their S-57 names.
 */

const BOX: [number, number, number, number] = [10, 50, 10.1, 50.1];

type Props = Record<string, unknown>;

function layer(b: DatasetBuilder, name: string): { geometry: unknown; properties: Props }[] {
  const fc = s101Layers(b.ds)(name);
  return (fc?.features ?? []) as { geometry: unknown; properties: Props }[];
}

const props = (b: DatasetBuilder, name: string): Props[] => layer(b, name).map((f) => f.properties);

describe("isS101File", () => {
  it("takes an S-101 base cell by its dataset name", () => {
    expect(isS101File("/c/101ODCXZ9-492-288.000")).toBe(true);
    expect(isS101File("101FR00ABCDEF.000")).toBe(true);
  });

  it("leaves S-57 cells, short names and updates", () => {
    expect(isS101File("US5WA11M.000")).toBe(false);
    expect(isS101File("101AB12C.000")).toBe(false);
    expect(isS101File("101ODCXZ9-492-288.001")).toBe(false);
  });

  it("knows an Open Data Charts cell by its producer code", () => {
    expect(isOdcS101Cell("101ODCXZ12-3936-2304.000")).toBe(true);
    expect(isOdcS101Cell("101FR00ABCDEF.000")).toBe(false);
  });
});

describe("s101Layers", () => {
  it("reads depths and hazards with their S-57 attributes", () => {
    const b = new DatasetBuilder().meta(BOX);
    b.feature("DepthArea", { depthRangeMinimumValue: "2", depthRangeMaximumValue: "5" }, [
      b.surface(square(10, 50, 0.01))
    ]);
    b.feature("DredgedArea", { depthRangeMinimumValue: "7.5" }, [
      b.surface(square(10.02, 50, 0.01))
    ]);
    b.feature("Wreck", { valueOfSounding: "4.1", waterLevelEffect: "3" }, [b.point(10.05, 50.05)]);
    b.feature("UnderwaterAwashRock", { valueOfSounding: "0.4", waterLevelEffect: "5" }, [
      b.point(10.06, 50.05)
    ]);
    b.feature("Obstruction", { valueOfSounding: "1.2" }, [b.point(10.07, 50.05)]);
    b.feature("Sounding", {}, [
      b.soundings([
        [10.01, 50.01, 3.2],
        [10.02, 50.02, 4.5]
      ])
    ]);
    expect(props(b, "DEPARE")).toEqual([{ DRVAL1: 2, DRVAL2: 5 }]);
    expect(props(b, "DRGARE")).toEqual([{ DRVAL1: 7.5 }]);
    expect(props(b, "WRECKS")).toEqual([{ VALSOU: 4.1, WATLEV: 3 }]);
    expect(props(b, "UWTROC")).toEqual([{ VALSOU: 0.4, WATLEV: 5 }]);
    expect(props(b, "OBSTRN")).toEqual([{ VALSOU: 1.2 }]);
    expect(layer(b, "SOUNDG")[0]?.geometry).toEqual({
      type: "MultiPoint",
      coordinates: [
        [10.01, 50.01, 3.2],
        [10.02, 50.02, 4.5]
      ]
    });
  });

  it("reads the shoreline constructions, floating objects and unsurveyed areas", () => {
    const b = new DatasetBuilder().meta(BOX);
    b.feature("ShorelineConstruction", { waterLevelEffect: "2" }, [
      b.curve([
        [10, 50],
        [10.01, 50]
      ])
    ]);
    b.feature("Pontoon", {}, [b.surface(square(10.01, 50.01, 0.001))]);
    b.feature("FloatingDock", {}, [b.surface(square(10.02, 50.01, 0.001))]);
    b.feature("Hulk", {}, [b.point(10.03, 50.01)]);
    b.feature("UnsurveyedArea", {}, [b.surface(square(10.05, 50.05, 0.01))]);
    expect(props(b, "SLCONS")).toEqual([{ WATLEV: 2 }]);
    expect(layer(b, "PONTON")).toHaveLength(1);
    expect(layer(b, "FLODOC")).toHaveLength(1);
    expect(layer(b, "HULKES")).toHaveLength(1);
    expect(layer(b, "UNSARE")).toHaveLength(1);
  });

  it("reads the zone of confidence of the bathymetric quality areas", () => {
    const b = new DatasetBuilder().meta(BOX);
    b.feature(
      "QualityOfBathymetricData",
      {
        zoneOfConfidence: {
          categoryOfZoneOfConfidenceInData: "3",
          horizontalPositionUncertainty: { uncertaintyFixed: "20" },
          verticalUncertainty: { uncertaintyFixed: "1" }
        }
      },
      [b.surface(square(10, 50, 0.1))]
    );
    expect(props(b, "M_QUAL")).toEqual([{ CATZOC: 3, POSACC: 20, SOUACC: 1 }]);
  });

  it("reads unassessed bathymetry as zone U, whatever zone of confidence it states", () => {
    const b = new DatasetBuilder().meta(BOX);
    const area = b.surface(square(10, 50, 0.1));
    const zone = { categoryOfZoneOfConfidenceInData: "3" };
    b.feature("QualityOfBathymetricData", { dataAssessment: "3", zoneOfConfidence: zone }, [area]);
    b.feature("QualityOfBathymetricData", { dataAssessment: "3" }, [area]);
    b.feature("QualityOfBathymetricData", { dataAssessment: "1", zoneOfConfidence: zone }, [area]);
    b.feature("QualityOfBathymetricData", { dataAssessment: "1" }, [area]);
    expect(props(b, "M_QUAL")).toEqual([{ CATZOC: 6 }, { CATZOC: 6 }, { CATZOC: 3 }, {}]);
  });

  it("takes the worst of a quality area's dated zones of confidence", () => {
    const b = new DatasetBuilder().meta(BOX);
    const area = b.surface(square(10, 50, 0.1));
    const zone = (category: string, position: string, depth: string, dates: Attrs): Attrs => ({
      categoryOfZoneOfConfidenceInData: category,
      fixedDateRange: dates,
      horizontalPositionUncertainty: { uncertaintyFixed: position },
      verticalUncertainty: { uncertaintyFixed: depth }
    });
    const first = zone("1", "5", "3", { dateEnd: "20201231" });
    const then = zone("5", "600", "0.5", { dateStart: "20210101" });
    const unstated = zone("", "5", "0.5", { dateStart: "20210101" });
    for (const zones of [
      [first, then],
      [then, first],
      [first, unstated]
    ]) {
      b.feature("QualityOfBathymetricData", { dataAssessment: "1", zoneOfConfidence: zones }, [
        area
      ]);
    }
    expect(props(b, "M_QUAL")).toEqual([
      { CATZOC: 5, POSACC: 600, SOUACC: 3 },
      { CATZOC: 5, POSACC: 600, SOUACC: 3 },
      { CATZOC: 6, POSACC: 5, SOUACC: 3 }
    ]);
  });

  it("takes the largest uncertainties of a SpatialQuality record's dated accuracies", () => {
    const b = new DatasetBuilder().meta(BOX);
    const accuracy = (position: string, depth: string): Attrs => ({
      horizontalPositionUncertainty: { uncertaintyFixed: position },
      verticalUncertainty: { uncertaintyFixed: depth }
    });
    const quality = b.info("SpatialQuality", {
      spatialAccuracy: [accuracy("5", "3"), accuracy("600", "0.5")]
    });
    const area = b.feature(
      "QualityOfBathymetricData",
      { dataAssessment: "1", zoneOfConfidence: { categoryOfZoneOfConfidenceInData: "2" } },
      [b.surface(square(10, 50, 0.1))]
    );
    area.inas.push(quality);
    b.feature("Hulk", {}, [b.point(10.02, 50.02, [quality])]);
    expect(props(b, "M_QUAL")).toEqual([{ CATZOC: 2, POSACC: 600, SOUACC: 3 }]);
    expect(props(b, POSITION_LAYER)).toEqual([{ PRIM: "vector", POSACC: 600 }]);
  });

  it("reads routeing and the rules' objects with their S-57 attributes and names", () => {
    const b = new DatasetBuilder().meta(BOX);
    const line: [number, number][] = [
      [10, 50],
      [10.05, 50.05]
    ];
    b.feature(
      "RecommendedTrack",
      { trafficFlow: "4", depthRangeMinimumValue: "6", orientationValue: "45" },
      [b.curve(line)]
    );
    b.feature("NavigationLine", { orientation: { orientationValue: "225" } }, [b.curve(line)]);
    b.feature("TrafficSeparationSchemeLanePart", { orientationValue: "90" }, [
      b.surface(square(10, 50, 0.01))
    ]);
    b.feature("AnchorageArea", { restriction: ["1", "2"] }, [b.surface(square(10.02, 50, 0.01))]);
    b.feature("RestrictedArea", { restriction: ["7", "14"], featureName: { name: "Zone A" } }, [
      b.surface(square(10.04, 50, 0.01))
    ]);
    b.feature("SpanFixed", { verticalClearanceFixed: { verticalClearanceValue: "18.5" } }, [
      b.curve(line)
    ]);
    b.feature(
      "SpanOpening",
      {
        verticalClearanceClosed: { verticalClearanceValue: "4" },
        verticalClearanceOpen: { verticalClearanceValue: "40" }
      },
      [b.curve(line)]
    );
    b.feature(
      "CableOverhead",
      {
        verticalClearanceFixed: { verticalClearanceValue: "30" },
        verticalClearanceSafe: {
          verticalClearanceValue: "25",
          datumDifferenceInformation: { verticalDatum: "16" }
        }
      },
      [b.curve(line)]
    );
    expect(props(b, "RECTRC")).toEqual([{ TRAFIC: 4, DRVAL1: 6, ORIENT: 45 }]);
    expect(props(b, "NAVLNE")).toEqual([{ ORIENT: 225 }]);
    expect(props(b, "TSSLPT")).toEqual([{ ORIENT: 90 }]);
    expect(props(b, "ACHARE")).toEqual([{ RESTRN: [1, 2] }]);
    expect(props(b, "RESARE")).toEqual([{ RESTRN: [7, 14], OBJNAM: "Zone A" }]);
    expect(props(b, "BRIDGE")).toEqual([{ VERCLR: 18.5 }, { VERCCL: 4, VERCOP: 40 }]);
    expect(props(b, "CBLOHD")).toEqual([{ VERCLR: 30, VERCSA: 25, VERDAT: 16 }]);
  });

  it("reads the datum an edition 2.0 feature states for its clearance", () => {
    const b = new DatasetBuilder().meta(BOX);
    const clearance = { verticalClearanceFixed: { verticalClearanceValue: "18.5" } };
    const line: [number, number][] = [
      [10, 50],
      [10.05, 50.05]
    ];
    b.feature("SpanFixed", { ...clearance, verticalDatum: "3" }, [b.curve(line)]);
    expect(props(b, "BRIDGE")).toEqual([{ VERCLR: 18.5, VERDAT: 3 }]);
  });

  it("gives the dataset's identification, datum and compilation scale as DSID", () => {
    const b = new DatasetBuilder("101FR00ABCDEF", "3.2").meta(BOX, "22000", "12");
    expect(props(b, "DSID")).toEqual([
      {
        DSID_DSNM: "101FR00ABCDEF.000",
        DSID_EDTN: 3,
        DSID_UPDN: 2,
        DSPM_SDAT: 12,
        DSPM_VDAT: 12,
        DSPM_DUNI: 1,
        DSPM_HUNI: 1,
        DSPM_CSCL: 22000
      }
    ]);
    expect(props(b, "M_SDAT")).toEqual([{ VERDAT: 12 }]);
    expect(props(b, "M_COVR")).toEqual([{ CATCOV: 1 }]);
  });

  it("names an Open Data Charts cell's source and gives it no compilation scale", () => {
    const b = new DatasetBuilder("101ODCXZ12-1-2").meta(BOX);
    const [dsid] = props(b, "DSID");
    expect(dsid?.UK_SOURCE).toBe(ODC_SOURCE);
    expect(dsid).not.toHaveProperty("DSPM_CSCL");
  });

  it("gives the positional quality of the spatial records that state one", () => {
    const b = new DatasetBuilder().meta(BOX);
    const approximate = b.info("SpatialQuality", { qualityOfHorizontalMeasurement: "4" });
    const accuracy = b.info("SpatialQuality", {
      spatialAccuracy: { horizontalPositionUncertainty: { uncertaintyFixed: "50" } }
    });
    b.feature("Coastline", {}, [
      b.curve(
        [
          [10, 50],
          [10.01, 50]
        ],
        [approximate]
      )
    ]);
    b.feature("Hulk", {}, [b.point(10.02, 50.02, [accuracy])]);
    const surveyed = b.info("SpatialQuality", { qualityOfHorizontalMeasurement: "1" });
    const piece = (x: number): SpatialRef =>
      b.curve([
        [x, 50.03],
        [x + 0.01, 50.03]
      ]);
    b.feature("Coastline", {}, [b.composite([piece(10), piece(10.01)], [surveyed])]);
    b.feature("Obstruction", {}, [b.surface(square(10.05, 50.05, 0.001), [], [approximate])]);
    expect(props(b, POSITION_LAYER)).toEqual([
      { PRIM: "vector", POSACC: 50 },
      { PRIM: "vector", QUAPOS: 4 },
      { PRIM: "vector", QUAPOS: 1 },
      { PRIM: "vector", QUAPOS: 4 }
    ]);
  });

  it("leaves feature types it does not read and features without geometry", () => {
    const b = new DatasetBuilder().meta(BOX);
    b.feature("LightAllAround", {}, [b.point(10, 50)]);
    b.feature("DepthArea", { depthRangeMinimumValue: "1" }, []);
    expect(s101Layers(b.ds)("LIGHTS")).toBeUndefined();
    expect(layer(b, "DEPARE")).toEqual([]);
  });
});

describe("geometryOf", () => {
  it("gives a surface's holes with its exterior ring, and several surfaces as one", () => {
    const b = new DatasetBuilder();
    const holed = b.surface(square(0, 0, 10), [square(2, 2, 1)]);
    const other = b.surface(square(20, 0, 1));
    const one = geometryOf(b.ds, [holed]) as { type: string; coordinates: unknown[] };
    expect(one.type).toBe("Polygon");
    expect(one.coordinates).toHaveLength(2);
    expect(geometryOf(b.ds, [holed, other])?.type).toBe("MultiPolygon");
  });

  it("gives curves as lines and a lone point as a point", () => {
    const b = new DatasetBuilder();
    const a = b.curve([
      [0, 0],
      [1, 1]
    ]);
    const c = b.curve([
      [2, 2],
      [3, 3]
    ]);
    expect(geometryOf(b.ds, [a])?.type).toBe("LineString");
    expect(geometryOf(b.ds, [a, c])?.type).toBe("MultiLineString");
    expect(geometryOf(b.ds, [b.point(1, 2)])).toEqual({ type: "Point", coordinates: [1, 2] });
    expect(geometryOf(b.ds, [])).toBeNull();
  });
});

it("fails by its name on a damaged cell: no bytes, a web page, zeros", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-s101-damaged-"));
  const file = path.join(dir, "101FR00ABCDEF.000");
  for (const content of ["", "<!DOCTYPE html>", "\0".repeat(64)]) {
    fs.writeFileSync(file, content);
    expect(s101Bounds(file)).toBeUndefined();
    expect(s101VersionRank(file)).toBe(-1);
    expect(() => readS101Cell(file, 0)).toThrow(`S-101 cell ${file} cannot be read: `);
  }
  fs.rmSync(dir, { recursive: true });
});

describe("an S-101 cell parsed as a chart cell", () => {
  function parsed(b: DatasetBuilder) {
    const name = b.ds.name.replace(/\.000$/, "");
    return readCellLayers(s101Layers(b.ds), name, 0, usageBandFromScale(22000), name);
  }

  it("takes its band from its display scale, its datum and its positional quality", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX, "22000", "12");
    const { info } = parsed(b);
    expect(info.name).toBe("101FR00ABCDEF");
    expect(info.band).toBe(usageBandFromScale(22000));
    expect(info.verticalDatum).toBe(12);
    expect(info.soundingDatum).toBe(12);
    expect(info.positionQuality).toBe(true);
    expect(info.source).toBeUndefined();
  });

  it("lists an area on another vertical datum as a datum area", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX, "22000", "12");
    b.feature("VerticalDatumOfData", { verticalDatum: "23" }, [b.surface(square(10, 50, 0.01))]);
    b.feature("VerticalDatumOfData", { verticalDatum: "12" }, [b.surface(square(10.05, 50, 0.01))]);
    expect(parsed(b).info.datumAreas).toEqual([23]);
  });

  it("reads an Open Data Charts cell's depths as advisory and an official cell's as not", () => {
    const depth = (b: DatasetBuilder): DatasetBuilder => {
      b.feature("DepthArea", { depthRangeMinimumValue: "2", depthRangeMaximumValue: "5" }, [
        b.surface(square(10, 50, 0.01))
      ]);
      return b;
    };
    const odc = parsed(depth(new DatasetBuilder("101ODCXZ12-1-2").meta(BOX)));
    const enc = parsed(depth(new DatasetBuilder("101FR00ABCDEF").meta(BOX)));
    const area = (c: ReturnType<typeof parsed>) =>
      c.features.find((f) => f.objectClass === "DEPARE");
    expect(odc.info.source).toBe(ODC_SOURCE);
    expect(area(odc)).toMatchObject({ advisory: true });
    expect(area(enc)).not.toMatchObject({ advisory: true });
  });

  it("widens the depth σ by the factor of depth a quality area states", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
    const uncertainty = { uncertaintyFixed: "0.5", uncertaintyVariableFactor: "0.05" };
    b.feature(
      "QualityOfBathymetricData",
      {
        dataAssessment: "1",
        zoneOfConfidence: {
          categoryOfZoneOfConfidenceInData: "1",
          verticalUncertainty: uncertainty
        }
      },
      [b.surface(square(10, 50, 0.1))]
    );
    const [zone] = parsed(b).features.filter((f) => f.role === "quality");
    expect(sigmaFor(zone?.catzoc, 20, zone).sigmaD).toBeCloseTo((0.5 + 0.05 * 20) / 2);
  });

  it("reads foul ground as an obstruction at its sounding, at chart datum without one", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
    b.feature("FoulGround", { valueOfSounding: "1.5" }, [b.point(10.05, 50.05)]);
    b.feature("FoulGround", {}, [b.surface(square(10.02, 50.02, 0.01))]);
    const foul = parsed(b).features.filter((f) => f.objectClass === "OBSTRN");
    expect(foul).toMatchObject([
      { role: "depth", depth: 1.5, hazard: true },
      { role: "depth", depth: 0 }
    ]);
  });

  it("reads a swept area at its depth, under either edition's name", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
    for (const code of ["HighConfidenceDepthArea", "SweptArea"]) {
      b.feature(code, { depthRangeMinimumValue: "9.5" }, [b.surface(square(10, 50, 0.01))]);
    }
    const swept = parsed(b).features.filter((f) => f.objectClass === "SWPARE");
    const area = { role: "swept", depth: 9.5 };
    expect(swept).toMatchObject([area, area]);
  });

  describe("a bridge", () => {
    const deck = square(10.02, 50, 0.01);
    const span = (b: DatasetBuilder, spas: SpatialRef[]): Feature =>
      b.feature("SpanFixed", { verticalClearanceFixed: { verticalClearanceValue: "18.5" } }, spas);
    const belongs = (from: Feature, to: Feature): void => {
      from.fasc.push({ rrid: to.id, association: "BridgeAggregation", role: "" });
    };
    const clearances = (b: DatasetBuilder): (number | undefined)[] =>
      parsed(b)
        .rules.filter((r) => r.objectClass === "BRIDGE")
        .map((r) => r.clearance);

    it("without spans is a bridge with no clearance", () => {
      const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
      b.feature("Bridge", {}, [b.surface(deck)]);
      b.feature("Bridge", {}, []);
      const other = b.feature("Pontoon", {}, [b.surface(square(10.05, 50, 0.001))]);
      belongs(
        b.feature("Bridge", {}, [
          b.curve([
            [10.05, 50],
            [10.05, 50.01]
          ])
        ]),
        other
      );
      expect(clearances(b)).toStrictEqual([undefined, undefined]);
    });

    it("is checked at its spans, whichever of them states the association", () => {
      for (const from of ["bridge", "span"]) {
        const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
        const bridge = b.feature("Bridge", {}, [b.surface(deck)]);
        const fixed = span(b, [b.surface(deck)]);
        belongs(from === "bridge" ? bridge : fixed, from === "bridge" ? fixed : bridge);
        expect(clearances(b)).toStrictEqual([18.5]);
      }
    });

    it("whose spans have no geometry, or are another bridge's, is read itself", () => {
      const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
      belongs(b.feature("Bridge", {}, [b.surface(deck)]), span(b, []));
      span(b, [b.surface(square(10.05, 50, 0.001))]);
      expect(clearances(b)).toStrictEqual([undefined, 18.5]);
    });
  });

  it("keeps an unsurveyed area unsurveyed", () => {
    const b = new DatasetBuilder("101FR00ABCDEF").meta(BOX);
    b.feature("UnsurveyedArea", {}, [b.surface(square(10, 50, 0.01))]);
    const unsurveyed = parsed(b).features.filter((f) => f.objectClass === "UNSARE");
    expect(unsurveyed).toHaveLength(1);
    expect(unsurveyed[0]).toMatchObject({ role: "unsurveyed" });
  });
});
