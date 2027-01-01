import { classOf } from "../../src/engine/envelope";
import { DEPTH_UNKNOWN_REASON } from "../../src/engine/leg-reason";
import { DEFAULT_LOOKAHEAD, evaluateLookahead } from "../../src/engine/lookahead";
import { queryUkc } from "../../src/engine/query";
import { checkLeg, footprintStatus } from "../../src/engine/route-check";
import { escapeTrack, trackAt } from "../../src/engine/trajectory";
import { classify } from "../../src/engine/ukc-tiles";
import type { LonLat } from "../../src/foundation/geo";
import { cellLayers, readCellLayers } from "../../src/ingest/cell-reader";
import { ODC_SOURCE } from "../../src/ingest/odc";
import type { GeoJsonFeature } from "../../src/ingest/s57-geojson";
import { DEFAULT_DYNAMICS, vesselTerms } from "../../src/model/vessel";
import { buildChartIndex } from "../../src/spatial/chart-index";
import { FLAGS } from "../../src/spatial/node-store";
import { CHART_DATUM, ctx } from "../helpers/engine";

/**
 * An obstruction across a dredged channel whose depth the chart does not state (plan §4.2,
 * decision 2027-01-01, #141): the "exposed pipeline" over the Detroit River's Fighting Island
 * Channel, dredged to 8.6 m. The depth the chart states for ships beats the 0 m assumed for the
 * pipeline, and the water there is never checked.
 */

const NOW = Date.parse("2027-01-01T12:00:00Z");
const [W, S, E, N] = [22.0, 60.0, 22.02, 60.02];
/** The channel runs north, 220 m wide, between banks charted at 5 m. */
const [WEST_EDGE, MIDDLE, EAST_EDGE] = [22.008, 22.01, 22.012];
const PIPELINE_LAT = 60.01;

const box = (w: number, s: number, e: number, n: number): GeoJsonFeature["geometry"] => ({
  type: "Polygon",
  coordinates: [
    [
      [w, s],
      [e, s],
      [e, n],
      [w, n],
      [w, s]
    ]
  ]
});
const LINE: GeoJsonFeature["geometry"] = {
  type: "LineString",
  coordinates: [
    [22.006, PIPELINE_LAT],
    [22.014, PIPELINE_LAT]
  ]
};
const AREA = box(22.006, PIPELINE_LAT - 0.0002, 22.014, PIPELINE_LAT + 0.0002);
const POINT: GeoJsonFeature["geometry"] = { type: "Point", coordinates: [MIDDLE, PIPELINE_LAT] };

/** NOAA's attributes of the pipeline: always under water, depth unknown (QUASOU 2), no VALSOU. */
const PIPELINE = { WATLEV: 3, QUASOU: ["2"], INFORM: "Exposed pipeline" };

interface Chart {
  geometry?: GeoJsonFeature["geometry"];
  attributes?: Record<string, unknown>;
  source?: string;
  /** Poorly surveyed 0.3 m water from here east. */
  poorFrom?: number;
  /** The channel's dredged depth; 8.6 m when absent. */
  dredged?: number;
  /** A charted depth in the middle of the channel, by the pipeline. */
  sounding?: number;
  /** North of this latitude the survey is zone A2. */
  surveyEdge?: number;
}

function chart(c: Chart = {}) {
  const f = (geometry: GeoJsonFeature["geometry"], properties: Record<string, unknown>) =>
    ({ type: "Feature", geometry, properties }) as GeoJsonFeature;
  const bank = c.poorFrom ?? E;
  const poor = c.poorFrom === undefined ? [] : [box(bank, S, E, N)];
  const layers: Record<string, GeoJsonFeature[]> = {
    DSID: [f(null, { DSID_DSNM: "US5DET01.000", UK_SOURCE: c.source })],
    M_COVR: [f(box(W, S, E, N), { CATCOV: 1 })],
    M_QUAL: [
      f(box(W, S, bank, c.surveyEdge ?? N), { CATZOC: 3 }),
      ...(c.surveyEdge === undefined ? [] : [f(box(W, c.surveyEdge, bank, N), { CATZOC: 2 })]),
      ...poor.map((g) => f(g, { CATZOC: 5 }))
    ],
    SOUNDG:
      c.sounding === undefined
        ? []
        : [
            f(
              { type: "Point", coordinates: [MIDDLE, PIPELINE_LAT + 0.0001] },
              { DEPTH: c.sounding }
            )
          ],
    DEPARE: [
      f(box(W, S, WEST_EDGE, N), { DRVAL1: 5 }),
      f(box(EAST_EDGE, S, bank, N), { DRVAL1: 5 }),
      ...poor.map((g) => f(g, { DRVAL1: 0.3 }))
    ],
    DRGARE: [f(box(WEST_EDGE, S, EAST_EDGE, N), { DRVAL1: c.dredged ?? 8.6 })],
    OBSTRN: c.geometry ? [f(c.geometry, c.attributes ?? PIPELINE)] : []
  };
  const read = (layer: string) => {
    const features = layers[layer];
    return features && { type: "FeatureCollection" as const, features };
  };
  const cell = readCellLayers(
    cellLayers(read, (layer) => layers[layer] !== undefined),
    "US5DET01",
    0
  );
  return buildChartIndex([cell], { minZoom: 12, leafZoom: 20 });
}

type Index = ReturnType<typeof chart>;

/** A leg north past the pipeline, down the channel or along the bank beside it. */
const leg = (index: Index, draft: number, lon = MIDDLE, tide = 0) =>
  checkLeg(
    index,
    {
      coordinates: [
        [lon, 60.006],
        [lon, 60.014]
      ],
      departure: NOW,
      speeds: [3],
      xteLimit: 20,
      hullBuffer: 2,
      vessel: { draft, length: 12, beam: 4 },
      dynamics: DEFAULT_DYNAMICS,
      waterLevel: () => ({ ...CHART_DATUM, h: tide }),
      probability: 0.01
    },
    0,
    NOW
  ).leg;

const BANK = 22.007;
const KEEL = { draft: 2, length: 12, beam: 4 };

/** North at 3 m/s from `lat`. */
const nav = (lat: number, lon = MIDDLE) => ({
  position: { value: [lon, lat] as LonLat, at: NOW },
  cog: { value: 0, at: NOW },
  sog: { value: 3, at: NOW },
  heading: { value: 0, at: NOW }
});
const ahead = (index: Index, lat: number, lon = MIDDLE) =>
  evaluateLookahead(nav(lat, lon), ctx(KEEL), index, NOW);

/** What the cursor at `p` reads. */
const ask = (index: Index, p: LonLat) =>
  queryUkc(index, {
    ring: [p],
    bufferMetres: 5,
    terms: vesselTerms(KEEL, {}, DEFAULT_DYNAMICS),
    waterLevel: CHART_DATUM,
    thresholds: DEFAULT_LOOKAHEAD.thresholds
  });

describe("an obstruction of unknown depth across a dredged channel", () => {
  const pipeline = chart({ geometry: LINE });
  const clear = chart();

  test("leaves a leg over it unverified at the dredged depth, and says why", () => {
    expect(leg(clear, 2)).toMatchObject({ status: "ok", charted: 8.6, flags: ["DREDGED"] });
    const over = leg(pipeline, 2);
    expect(over).toMatchObject({
      status: "unverified",
      charted: 8.6,
      flags: ["DREDGED", "DEPTH_UNKNOWN"],
      reason: DEPTH_UNKNOWN_REASON
    });
    expect(over.risk).toBeLessThan(0.01);
  });

  test("charted as an area does the same, and hides no depth the chart states in it", () => {
    expect(leg(chart({ geometry: AREA }), 2)).toMatchObject({
      status: "unverified",
      charted: 8.6,
      flags: ["DREDGED", "DEPTH_UNKNOWN"]
    });
    // A foul area over the whole chart, a sounding of 1 m in the channel, and a survey edge that
    // splits the tiles: the area gives way, the sounding does not.
    const foul = chart({ geometry: box(W, S, E, N), sounding: 1, surveyEdge: PIPELINE_LAT });
    expect(leg(foul, 2)).toMatchObject({ status: "fail", charted: 1 });
    expect(leg(foul, 2).flags).toContain("DEPTH_UNKNOWN");
  });

  test("is never ok, however little the boat draws, and fails on the dredged depth itself", () => {
    expect(leg(pipeline, 0.3).status).toBe("unverified");
    const deep = leg(pipeline, 9);
    expect(deep.status).toBe("fail");
    // What fails it is the charted depth: the reason of an unverified leg would mislead.
    expect(deep.reason).toBeUndefined();
  });

  test("keeps its mark in a channel charted no deeper than the depth assumed", () => {
    const tide = 4;
    // The survey edge splits the tiles along the pipeline.
    const at0 = { dredged: 0, surveyEdge: PIPELINE_LAT };
    expect(leg(chart(at0), 2, MIDDLE, tide).status).toBe("ok");
    expect(leg(chart({ ...at0, geometry: LINE }), 2, MIDDLE, tide)).toMatchObject({
      status: "unverified",
      flags: ["DREDGED", "DEPTH_UNKNOWN"]
    });
  });

  test("fails a leg beside the channel at 0 m, where the chart states no depth for ships", () => {
    expect(leg(clear, 2, BANK).status).toBe("ok");
    expect(leg(pipeline, 2, BANK)).toMatchObject({ status: "fail", charted: 0 });
  });

  test("is named with no depth, where a charted 0 m is named as such", () => {
    const named = (c: Chart) => {
      const beside = leg(chart(c), 2, BANK);
      return [beside.worst?.hazard?.valsou, beside.explanation?.hazard?.depth];
    };
    expect(named({ geometry: LINE })).toEqual([null, null]);
    expect(named({ geometry: LINE, attributes: { ...PIPELINE, VALSOU: 0 } })).toEqual([0, 0]);
    const said = (index: Index) => ask(index, [BANK, PIPELINE_LAT]).sentence;
    expect(said(pipeline)).toMatch(/^depth not charted, taken as 0 m OBSTRN .*\(±/);
    expect(said(chart({ geometry: LINE, attributes: { ...PIPELINE, VALSOU: 0 } }))).toMatch(
      /^charted 0 m OBSTRN /
    );
  });

  test.each<[string, Chart]>([
    ["as a point, which a boat can go round", { geometry: POINT }],
    ["that dries", { geometry: LINE, attributes: { ...PIPELINE, WATLEV: 4 } }],
    ["whose water level is not stated", { geometry: LINE, attributes: { QUASOU: ["2"] } }],
    ["on a chart not for navigation", { geometry: LINE, source: ODC_SOURCE }]
  ])("fails the leg as before when charted %s", (_, c) => {
    const r = leg(chart(c), 2);
    expect(r.status).toBe("fail");
    expect(r.flags).not.toContain("DEPTH_UNKNOWN");
  });

  test("at a depth the chart states counts at that depth", () => {
    const at7 = chart({ geometry: LINE, attributes: { WATLEV: 3, VALSOU: 7 } });
    expect(leg(at7, 2)).toMatchObject({ status: "ok", charted: 7, flags: ["DREDGED"] });
  });

  test("underway is a notice with its reason, not the alarm, and never normal", () => {
    expect(ahead(clear, 60.009).state).toBe("normal");
    expect(ahead(pipeline, 60.009)).toMatchObject({
      state: "alert",
      reason: "obstruction ahead, depth not charted"
    });
    expect(ahead(pipeline, PIPELINE_LAT)).toMatchObject({
      state: "alert",
      reason: "obstruction under the vessel, depth not charted"
    });
    expect(ahead(pipeline, 60.0095, BANK).state).toBe("alarm");
  });

  test("is never the way out: the boat turning to the escape heading keeps clear of it", () => {
    const out = evaluateLookahead(nav(60.0085), { ...ctx(KEEL), escape: true }, pipeline, NOW);
    expect(out.state).toBe("alert");
    // Held, the course crosses the pipeline 167 m ahead.
    expect(out.escapeHeading).not.toBeNull();
    const heading = out.escapeHeading as number;
    const change = heading > Math.PI ? heading - 2 * Math.PI : heading;
    const track = escapeTrack(0, 3, change, DEFAULT_LOOKAHEAD.maxTurnRate);
    const north = Array.from({ length: Math.ceil(out.horizon) }, (_, t) => {
      const [, lat] = trackAt([MIDDLE, 60.0085], track, t).position;
      return lat;
    });
    // The hull and its buffer keep off it too, half a boat and 10 m.
    expect(Math.max(...north)).toBeLessThan(PIPELINE_LAT - 16 / 111_320);
  });

  test("lets no poorly surveyed shoal beyond the channel's own survey into it", () => {
    // 0.3 m water placed ±1000 m, 440 m from the leg behind zone B water (the survey shadow).
    const poorFrom = 22.018;
    expect(leg(chart({ poorFrom }), 2).status).toBe("ok");
    const r = leg(chart({ geometry: LINE, poorFrom }), 2);
    expect(r).toMatchObject({ status: "unverified", flags: ["DREDGED", "DEPTH_UNKNOWN"] });
    expect(r.risk).toBeLessThan(0.01);
  });

  test("keeps every other verdict from reading clear", () => {
    const th = DEFAULT_LOOKAHEAD.thresholds;
    const flags = FLAGS.DREDGED | FLAGS.DEPTH_UNKNOWN;
    expect(footprintStatus(0, 8.6, flags, false, 0.01)).toBe("unverified");
    expect(classOf({ risk: 0, uncovered: false, charted: 8.6, flags }, th)).toBe("unverified");
    const v = { dMin: 8.6, sigmaD: 0.5, sigmaP: 25, flags, cellRef: 0 };
    const tile = { threshold: 2, sigmaExtra: 0.3, thresholds: th, degraded: false };
    expect(classify(v, tile)).toBe("unverified");
    expect(ask(pipeline, [MIDDLE, 60.006]).class).toBe("clear");
    expect(ask(pipeline, [MIDDLE, PIPELINE_LAT]).class).toBe("unverified");
  });
});
