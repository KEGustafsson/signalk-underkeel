import fc from "fast-check";
import { parseConfig } from "../../src/config";
import type { RouteCheckInput } from "../../src/engine/route-check";
import { checkFootprint, checkRoute, corridorRing } from "../../src/engine/route-check";
import { departureWindow } from "../../src/engine/departure-window";
import { checkRules } from "../../src/engine/rule-check";
import { rhumbCourse } from "../../src/engine/corridor";
import { highestWaterLevel } from "../../src/model/water-level";
import { vesselFor } from "../../src/route-service";
import type { LonLat } from "../../src/foundation/geo";
import { toMercator } from "../../src/foundation/geo";
import type { RuleFeature } from "../../src/ingest/rule-features";
import { cutAtAntimeridian, parseRuleLayer } from "../../src/ingest/rule-features";
import type { Geom } from "../../src/foundation/geometry";
import { geomBounds } from "../../src/foundation/geometry";
import type { WaterLevel } from "../../src/model/uncertainty";
import { DEFAULT_DYNAMICS } from "../../src/model/vessel";
import { chartObjects } from "../../src/planning-objects";
import type { ChartIndex } from "../../src/spatial/chart-index";
import {
  isCurrentRules,
  meetsRing,
  readRules,
  RuleIndex,
  RULES_VERSION,
  serializeRules
} from "../../src/spatial/rules";
import { CHART_DATUM } from "../helpers/engine";
import { fixtureIndex } from "../helpers/fixture-index";

/**
 * What a leg is held to besides depth (plan §4.11): bridges and overhead cables against the
 * boat's air height at the window's highest water, entry-prohibited areas, and the direction
 * of traffic in a separation scheme's lanes. On the synthetic fairway, which passes a 1.5 m
 * keel at chart datum.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const FAIRWAY: LonLat[] = [
  [22.004, 60.01],
  [22.03, 60.01]
];
const merc = (p: LonLat) => toMercator(p[0], p[1]);
/** A line across the fairway at 22.017° E. */
const ACROSS = { type: "line" as const, coords: [merc([22.017, 60.005]), merc([22.017, 60.015])] };
/** An area over the fairway's middle. */
const OVER = {
  type: "polygon" as const,
  polygons: [
    {
      outer: [
        merc([22.015, 60.008]),
        merc([22.02, 60.008]),
        merc([22.02, 60.012]),
        merc([22.015, 60.012])
      ],
      holes: []
    }
  ]
};

/** The fixture index with `rules`, its cell's heights and depths on the datum `verdat`. */
function withRules(rules: RuleFeature[], verdat: number | undefined = 3): ChartIndex {
  const base = fixtureIndex();
  return {
    ...base,
    catalogue: {
      ...base.catalogue,
      cells: base.catalogue.cells.map((c) => ({
        ...c,
        verticalDatum: verdat,
        soundingDatum: verdat
      }))
    },
    rules: new RuleIndex(rules)
  };
}

const level = (h: number, extra: Partial<WaterLevel> = {}): WaterLevel => ({
  h,
  sigma: 0.1,
  source: "test",
  ...extra
});

function input(extra: Partial<RouteCheckInput> = {}, airHeight?: number): RouteCheckInput {
  return {
    coordinates: FAIRWAY,
    departure: NOW,
    speeds: [2.5],
    xteLimit: 20,
    hullBuffer: 10,
    vessel: { draft: 1.5, length: 12, beam: 4, ...(airHeight !== undefined && { airHeight }) },
    dynamics: DEFAULT_DYNAMICS,
    waterLevel: () => CHART_DATUM,
    highWater: () => level(0),
    probability: 0.01,
    ...extra
  };
}

const bridge = (clearance?: number): RuleFeature => ({
  objectClass: "BRIDGE",
  geom: ACROSS,
  cellRef: 0,
  ...(clearance !== undefined && { clearance })
});

const leg = (index: ChartIndex, i: RouteCheckInput) => checkRoute(index, i, NOW).legs[0];

describe("air height under a bridge", () => {
  const index = withRules([bridge(18)]);

  test("a 17 m mast passes under an 18 m bridge at chart datum", () => {
    expect(leg(index, input({}, 17))).toMatchObject({ status: "ok" });
  });

  test("the bridge fixture blocks the same mast at high water", () => {
    const high = leg(index, input({ highWater: () => level(1) }, 17));
    expect(high?.status).toBe("fail");
    expect(high?.flags).toContain("AIR_DRAFT");
  });

  test("a mast taller than the clearance fails whatever the water", () => {
    expect(leg(index, input({}, 18))?.flags).toContain("AIR_DRAFT");
  });

  test("without an air height the bridge is not checked", () => {
    const r = leg(index, input({ highWater: () => level(5) }));
    expect(r?.status).toBe("ok");
    expect(r?.flags).not.toContain("AIR_DRAFT");
  });

  test("a bridge with no stated clearance leaves the leg unverified", () => {
    const r = leg(withRules([bridge()]), input({}, 3));
    expect(r?.status).toBe("unverified");
    expect(r?.flags).toContain("CLEARANCE_UNKNOWN");
  });

  test("a fallback water level cannot bound the rise: a close clearance is unverified", () => {
    const fallback = () => level(0, { degraded: "no water level" });
    expect(leg(index, input({ highWater: fallback }, 17))?.status).toBe("unverified");
    // A clearance well over the mast passes, marked for the rise it takes, never silently.
    const clear = leg(index, input({ highWater: fallback }, 12));
    expect(clear?.status).toBe("ok");
    expect(clear?.flags).toContain("CLEARANCE_RISE_ASSUMED");
  });

  test("the object's own datum wins over its cell's, and a cell of datum areas gives none", () => {
    // Heights above HAT in the cell, but the bridge's clearance is on mean water, as its depths.
    const own = withRules([{ ...bridge(18), verdat: 3 }], 30);
    const ownCells = own.catalogue.cells.map((c) => ({ ...c, soundingDatum: 3 }));
    const mixed = { ...own, catalogue: { ...own.catalogue, cells: ownCells } };
    expect(leg(mixed, input({ highWater: () => level(1) }, 17))?.flags).toContain("AIR_DRAFT");
    const areas = withRules([bridge(20)], 30);
    const withAreas = {
      ...areas,
      catalogue: {
        ...areas.catalogue,
        cells: areas.catalogue.cells.map((c) => ({ ...c, datumAreas: [3] }))
      }
    };
    expect(leg(withAreas, input({}, 17))).toMatchObject({
      status: "ok",
      flags: expect.arrayContaining(["CLEARANCE_RISE_ASSUMED"])
    });
  });

  test("a clearance above HAT holds at any water; one above MHWS allows for a rise past it", () => {
    const hat = withRules([bridge(18)], 30);
    expect(leg(hat, input({ highWater: () => level(9) }, 17))?.status).toBe("ok");
    const mhws = withRules([bridge(18)], 17);
    expect(leg(mhws, input({}, 17))?.status).toBe("ok");
    expect(leg(mhws, input({}, 17.2))?.status).toBe("fail");
  });

  test("the rise above a high-water datum is assumed, never silent; VERDAT 28 is one", () => {
    for (const verdat of [16, 17, 18, 20, 21, 28, 29]) {
      const high = withRules([bridge(18)], verdat);
      expect(leg(high, input({ highWater: () => level(9) }, 17))).toMatchObject({
        status: "ok",
        flags: expect.arrayContaining(["CLEARANCE_RISE_ASSUMED"])
      });
      expect(leg(high, input({}, 17.2))?.status).toBe("fail");
    }
    expect(leg(withRules([bridge(18)], 30), input({}, 17))?.flags).not.toContain(
      "CLEARANCE_RISE_ASSUMED"
    );
  });

  test("the planning API's box under the bridge fails for the mast at high water", () => {
    const ring = corridorRing([22.016, 60.01], [22.018, 60.01], 30);
    const box = (h: number) =>
      checkFootprint(index, input({ highWater: () => level(h) }, 17), ring, 2.5, {
        start: NOW,
        end: NOW + 3_600_000,
        at: ring
      });
    expect(box(0).status).toBe("ok");
    expect(box(1)).toMatchObject({ status: "fail", flags: expect.arrayContaining(["AIR_DRAFT"]) });
  });

  test("the departure window rounds a high water up, never giving the bridge more room", async () => {
    // 18 m less 0.501 m is under the 17.5 m the mast needs; rounded down it would just pass.
    const w = await departureWindow(
      index,
      input({ highWater: () => level(0.501, { sigma: 0 }) }, 17),
      NOW,
      NOW,
      30 * 60_000
    );
    expect(w.steps.map((s) => s.status)).toEqual(["fail"]);
  });

  test("the departure window keeps each departure's own high water", async () => {
    // High water for departures from the second hour on.
    const tide = (start: number) => level(start >= NOW + 3_600_000 ? 1 : 0);
    const w = await departureWindow(
      index,
      input({ highWater: (start) => tide(start) }, 17),
      NOW,
      NOW + 2 * 3_600_000,
      30 * 60_000
    );
    expect(w.steps.map((s) => s.status)).toEqual(["ok", "ok", "fail", "fail", "fail"]);
  });
});

/** `index` with no datum stated by its cell, as the Traficom WFS cell: a clearance has none either. */
function noDatum(index: ChartIndex): ChartIndex {
  const cells = index.catalogue.cells.map((c) => {
    const { verticalDatum: _v, soundingDatum: _s, ...rest } = c;
    return rest;
  });
  return { ...index, catalogue: { ...index.catalogue, cells } };
}

const STATUS_RANK = { ok: 0, marginal: 1, unverified: 2, fail: 3 } as const;

describe("a clearance that states no datum", () => {
  // The FTIA's bridge register at Lillholmen, Pargas: 6 m, no datum, over a boat 4 m high.
  const index = noDatum(withRules([bridge(6)]));

  test("is held to the highest water above chart datum with 2 sigma, where a level is known", () => {
    // 6 m less 0.1 + 2 x 0.5 m leaves 4.9 m, over the 4.5 m the boat needs.
    const calm = leg(index, input({ highWater: () => level(0.1, { sigma: 0.5 }) }, 4));
    expect(calm).toMatchObject({
      status: "ok",
      flags: expect.arrayContaining(["CLEARANCE_RISE_ASSUMED"])
    });
    // At 1 m of water with the same sigma 4 m are left: not verified, and never a fail on a
    // datum that is assumed.
    const high = leg(index, input({ highWater: () => level(1, { sigma: 0.5 }) }, 4));
    expect(high?.status).toBe("unverified");
    expect(high?.flags).toContain("CLEARANCE_UNKNOWN");
    expect(high?.flags).not.toContain("AIR_DRAFT");
  });

  test("takes more than 2 m where the water stands higher than that above chart datum", () => {
    const tidal = noDatum(withRules([bridge(20)]));
    const at = (h: number) => leg(tidal, input({ highWater: () => level(h) }, 17));
    expect(at(2)?.status).toBe("ok");
    expect(at(3)?.status).toBe("unverified");
  });

  test("keeps the 2 m with a fallback level, or with none", () => {
    const fallback = () => level(0, { degraded: "no water level" });
    expect(leg(index, input({ highWater: fallback }, 4))?.status).toBe("unverified");
    const { highWater: _h, ...none } = input({}, 4);
    expect(leg(index, none)?.status).toBe("unverified");
    expect(leg(index, input({ highWater: fallback }, 3.5))).toMatchObject({
      status: "ok",
      flags: expect.arrayContaining(["CLEARANCE_RISE_ASSUMED"])
    });
  });

  test("a stated datum the level cannot be related to keeps the 2 m too", () => {
    // Clearance above mean sea level, depths below lowest astronomical tide.
    const base = withRules([{ ...bridge(6), verdat: 3 }], 23);
    expect(leg(base, input({ highWater: () => level(0.1, { sigma: 0.5 }) }, 4))?.status).toBe(
      "unverified"
    );
  });

  test("a taller boat, a wider margin or more water never passes where less did not", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 30, noNaN: true }),
        fc.double({ min: 0.5, max: 25, noNaN: true }),
        fc.double({ min: 0, max: 3, noNaN: true }),
        fc.double({ min: -1, max: 5, noNaN: true }),
        fc.double({ min: 0, max: 3, noNaN: true }),
        fc.constantFrom("airHeight", "airMargin", "water") as fc.Arbitrary<
          "airHeight" | "airMargin" | "water"
        >,
        fc.boolean(),
        (clearance, airHeight, airMargin, water, more, which, known) => {
          const idx = noDatum(withRules([bridge(clearance)]));
          const status = (air: number, margin: number, h: number): number => {
            const high = () => level(h, known ? { sigma: 0.3 } : { degraded: "fallback" });
            const i = input(
              { highWater: high, dynamics: { ...DEFAULT_DYNAMICS, airMargin: margin } },
              air
            );
            return STATUS_RANK[leg(idx, i)?.status ?? "fail"];
          };
          const a = status(airHeight, airMargin, water);
          const b = status(
            airHeight + (which === "airHeight" ? more : 0),
            airMargin + (which === "airMargin" ? more : 0),
            water + (which === "water" ? more : 0)
          );
          // A violation fails here, so fast-check shrinks it to the inputs that show it.
          return b >= a;
        }
      ),
      { numRuns: 300 }
    );
  });
});

describe("the air margin", () => {
  const index = withRules([bridge(18)]);
  const withMargin = (airMargin: number, airHeight: number) =>
    leg(index, input({ dynamics: { ...DEFAULT_DYNAMICS, airMargin } }, airHeight));

  test("is 0.5 m unless set, and a wider one fails a mast the default passes", () => {
    expect(DEFAULT_DYNAMICS.airMargin).toBe(0.5);
    expect(leg(index, input({}, 17))?.status).toBe("ok");
    // 18 m less the 0.2 m the level's 2 sigma takes leaves 17.8 m: short of 17 m + 1 m.
    const wide = withMargin(1, 17);
    expect(wide?.status).toBe("fail");
    expect(wide?.flags).toContain("AIR_DRAFT");
  });

  test("a narrower one passes a mast the default fails, and none passes one as high as the room", () => {
    expect(leg(index, input({}, 17.5))?.status).toBe("fail");
    expect(withMargin(0.2, 17.5)?.status).toBe("ok");
    expect(withMargin(0, 17.8)?.status).toBe("ok");
    expect(withMargin(0, 17.9)?.status).toBe("fail");
  });

  test("the setting is read as vessel.airMargin, 0 to 10 m, and is replaced toward caution outside that", () => {
    expect(parseConfig({}).dynamics.airMargin).toBe(0.5);
    expect(parseConfig({ vessel: { airMargin: 1.2 } }).dynamics.airMargin).toBe(1.2);
    expect(parseConfig({ vessel: { airMargin: 0 } }).dynamics.airMargin).toBe(0);
    expect(parseConfig({ vessel: { airMargin: 10 } }).dynamics.airMargin).toBe(10);
    expect(parseConfig({ vessel: { airMargin: -1 } }).dynamics.airMargin).toBe(0.5);
    expect(parseConfig({ vessel: { airMargin: 50 } }).dynamics.airMargin).toBe(10);
    expect(parseConfig({ vessel: { airMargin: "x" } }).dynamics.airMargin).toBe(0.5);
  });
});

describe("restricted areas and traffic lanes", () => {
  test("an entry-prohibited area fails the leg; an area to be avoided is only named", () => {
    const prohibited = withRules([
      { objectClass: "RESARE", geom: OVER, cellRef: 0, restrictions: [7] }
    ]);
    expect(leg(prohibited, input())).toMatchObject({
      status: "fail",
      flags: expect.arrayContaining(["ENTRY_PROHIBITED"])
    });
    const avoid = withRules([
      { objectClass: "RESARE", geom: OVER, cellRef: 0, restrictions: [14] }
    ]);
    expect(leg(avoid, input())).toMatchObject({
      status: "ok",
      flags: expect.arrayContaining(["AREA_TO_BE_AVOIDED"])
    });
  });

  test("a lane is followed its own way, crossed near a right angle, never against it", () => {
    const lane = (orient: number) =>
      withRules([{ objectClass: "TSSLPT", geom: OVER, cellRef: 0, orient }]);
    // The fairway runs east, 90°.
    expect(leg(lane(90), input())?.status).toBe("ok");
    expect(leg(lane(0), input())?.status).toBe("ok");
    const against = leg(lane(270), input());
    expect(against?.status).toBe("fail");
    expect(against?.flags).toEqual(expect.arrayContaining(["TRAFFIC_LANE", "TSS_WRONG_WAY"]));
    expect(leg(lane(25), input())?.status).toBe("fail");
  });

  test("a box in a lane has no course to judge, and is only named", () => {
    const index = withRules([{ objectClass: "TSSLPT", geom: OVER, cellRef: 0, orient: 270 }]);
    const ring = corridorRing([22.016, 60.01], [22.018, 60.01], 30);
    const v = checkFootprint(index, input(), ring, 2.5, {
      start: NOW,
      end: NOW + 60_000,
      at: ring
    });
    expect(v).toMatchObject({ status: "ok", flags: expect.arrayContaining(["TRAFFIC_LANE"]) });
  });
});

describe("rule features", () => {
  test("S-57 attributes as GDAL writes them: lists as arrays or strings, closed clearance first", () => {
    const line = {
      type: "LineString",
      coordinates: [
        [22, 60],
        [22.1, 60]
      ]
    };
    const collection = (props: Record<string, unknown>) => ({
      type: "FeatureCollection" as const,
      features: [{ type: "Feature" as const, geometry: line, properties: props }]
    });
    const [opening] = parseRuleLayer(
      "BRIDGE",
      collection({ VERCCL: "4.5", VERCOP: 30, VERCLR: 12 }),
      2
    );
    expect(opening).toMatchObject({ objectClass: "BRIDGE", clearance: 4.5, cellRef: 2 });
    const [cable] = parseRuleLayer("CBLOHD", collection({ VERCSA: 21 }), 0);
    expect(cable?.clearance).toBe(21);
    // A cable at its safe clearance, below its physical one.
    const [safe] = parseRuleLayer("CBLOHD", collection({ VERCLR: 25, VERCSA: 21 }), 0);
    expect(safe?.clearance).toBe(21);
    const [bridged] = parseRuleLayer("BRIDGE", collection({ VERCLR: 12, VERDAT: "3" }), 0);
    expect(bridged).toMatchObject({ clearance: 12, verdat: 3 });
    const [area] = parseRuleLayer("RESARE", collection({ RESTRN: ["7", "14"] }), 0);
    expect(area?.restrictions).toEqual([7, 14]);
    const [listed] = parseRuleLayer("RESARE", collection({ RESTRN: "8,14" }), 0);
    expect(listed?.restrictions).toEqual([8, 14]);
    const [lane] = parseRuleLayer("TSSLPT", collection({ ORIENT: -90 }), 0);
    expect(lane?.orient).toBe(270);
    // What a planner keeps to: a leading line with its direction, a two-way recommended track.
    const [leading] = parseRuleLayer("NAVLNE", collection({ ORIENT: 135 }), 0);
    expect(leading).toMatchObject({ objectClass: "NAVLNE", orient: 135 });
    expect(leading?.twoWay).toBeUndefined();
    const [both] = parseRuleLayer("RECTRC", collection({ TRAFIC: "4" }), 0);
    expect(both?.twoWay).toBe(true);
    const [inbound] = parseRuleLayer("RECTRC", collection({ TRAFIC: 1 }), 0);
    expect(inbound?.twoWay).toBeUndefined();
  });

  test("a fairway's navigation line keeps its draught, sweep, name and class, as either writes them", () => {
    const collection = (props: Record<string, unknown>) => ({
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [22, 60],
              [22.1, 60]
            ]
          },
          properties: props
        }
      ]
    });
    // As the charts and the contract write it (`ingest/ftia-contract.ts`).
    const [charted] = parseRuleLayer(
      "NAVLINE",
      collection({
        LNAM: "ftia-line.42-e22n60",
        DRAUGHT: 2.4,
        DRVAL1: 2.7,
        OBJNAM: "Heisalan väylä",
        FAIRWAY_CLASS: "2,6"
      }),
      0
    );
    expect(charted).toMatchObject({
      twoWay: true,
      designDraft: 2.4,
      depth: 2.7,
      name: "Heisalan väylä",
      boatRoute: true
    });
    // As a Traficom WFS cell written before kept it.
    const [wfs] = parseRuleLayer(
      "NAVLINE",
      collection({ mitoitussyvays: 4.3, haraussyvyys: 5 }),
      0
    );
    expect(wfs).toMatchObject({ designDraft: 4.3, depth: 5 });
    // No class stated: neither a boating route nor a shipping fairway.
    expect(wfs?.boatRoute).toBeUndefined();
    // The FTIA writes 0 where a line states no design draught: none, not a line laid out for 0 m.
    const [unstated] = parseRuleLayer(
      "NAVLINE",
      collection({ LNAM: "ftia-line.43", mitoitussyvays: 0, FAIRWAY_CLASS: "3" }),
      0
    );
    expect(unstated?.designDraft).toBeUndefined();
    expect(unstated?.depth).toBeUndefined();
    // A shallow commercial fairway (VL3) alone: a shipping line, not a boating route.
    expect(unstated?.boatRoute).toBe(false);
    const [track] = parseRuleLayer("RECTRC", collection({ DRVAL1: 6.1, TRAFIC: 4 }), 0);
    expect(track?.depth).toBe(6.1);
  });

  test("a FAIRWAY_CLASS is read on the FTIA's scale only on the FTIA register's own objects", () => {
    const line = (lnam: string, cls: string) => ({
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "LineString" as const,
            coordinates: [
              [22, 60],
              [22.1, 60]
            ]
          },
          properties: { LNAM: lnam, FAIRWAY_CLASS: cls, TRAFIC: 4 }
        }
      ]
    });
    const kinds = fc.constantFrom("NAVLINE" as const, "RECTRC" as const);
    const classes = fc
      .array(fc.integer({ min: 1, max: 7 }), { minLength: 1, maxLength: 3 })
      .map((c) => c.join(","));
    // Another chart's own LNAM (agency code and ids) or none: its class scale is not the FTIA's.
    const other = fc.oneof(
      fc.constant(""),
      fc.stringMatching(/^[A-Z]{2} \d{10}$/),
      fc.stringMatching(/^[0-9A-F]{16}$/)
    );
    const wrong = { other: 0, register: 0 };
    fc.assert(
      fc.property(kinds, classes, other, fc.nat(99_999), (kind, cls, lnam, id) => {
        const [theirs] = parseRuleLayer(kind, line(lnam, cls), 0);
        const [ftia] = parseRuleLayer(kind, line(`ftia-line.${id}-e22n60`, cls), 0);
        const boating = cls.split(",").some((c) => Number(c) >= 4);
        wrong.other += theirs?.boatRoute === undefined ? 0 : 1;
        wrong.register += ftia?.boatRoute === boating ? 0 : 1;
      }),
      { numRuns: 300 }
    );
    expect(wrong).toEqual({ other: 0, register: 0 });
  });

  test("rules.json round-trips; another version or a short file is refused", () => {
    const index = new RuleIndex([bridge(18)]);
    const text = serializeRules(index);
    expect(isCurrentRules(text.slice(0, 512))).toBe(true);
    expect(readRules(text).features()).toEqual(index.features());
    const version = `"version":${RULES_VERSION}`;
    expect(() => readRules(text.replace(version, `"version":${RULES_VERSION + 1}`))).toThrow();
    // An earlier version still loads, for an index whose cells are away, and is not current.
    const v1 = text.replace(version, '"version":1');
    expect(readRules(v1).features()).toEqual(index.features());
    expect(isCurrentRules(v1.slice(0, 512))).toBe(false);
    expect(() => readRules(text.replace('"count":1', '"count":2'))).toThrow();
    // A coordinate past any number is refused rather than looped over.
    const huge = JSON.parse(text) as { features: { geom: { coords: number[][] } }[] };
    (huge.features[0]?.geom.coords[0] as number[])[0] = Number.POSITIVE_INFINITY;
    expect(() => readRules(JSON.stringify(huge).replace("null", "1e309"))).toThrow();
  });

  test("a corridor meets a line across it, an area holding it, and nothing beside it", () => {
    const ring = corridorRing([22.016, 60.01], [22.018, 60.01], 30).map(merc);
    expect(meetsRing(ACROSS, ring)).toBe(true);
    expect(meetsRing(OVER, ring)).toBe(true);
    const beside = {
      type: "line" as const,
      coords: [merc([22.017, 60.02]), merc([22.018, 60.03])]
    };
    expect(meetsRing(beside, ring)).toBe(false);
    const big = {
      type: "polygon" as const,
      polygons: [
        {
          outer: [merc([21, 59]), merc([23, 59]), merc([23, 61]), merc([21, 61])],
          holes: []
        }
      ]
    };
    expect(meetsRing(big, ring)).toBe(true);
    // A second polygon inside the corridor meets it though the first lies outside.
    const parts = {
      type: "polygon" as const,
      polygons: [
        {
          outer: [merc([23, 61]), merc([23.1, 61]), merc([23.1, 61.1]), merc([23, 61.1])],
          holes: []
        },
        {
          outer: [
            merc([22.0168, 60.0099]),
            merc([22.0172, 60.0099]),
            merc([22.0172, 60.0101]),
            merc([22.0168, 60.0101])
          ],
          holes: []
        }
      ]
    };
    expect(meetsRing(parts, ring)).toBe(true);
  });

  test("the planning API lists the objects in a box in lon/lat, with the cell they are from", () => {
    const index = withRules([bridge(18)]);
    const [o] = chartObjects(index, [22.0, 60.0], [22.05, 60.02]);
    expect(o).toMatchObject({ class: "BRIDGE", clearance: 18, cell: "FI5SYNTH" });
    expect(o?.geometry.type).toBe("LineString");
    const [lon, lat] = (o?.geometry.coordinates as LonLat[])[0] as LonLat;
    expect(lon).toBeCloseTo(22.017, 6);
    expect(lat).toBeCloseTo(60.005, 6);
    expect(chartObjects(index, [22.1, 60.1], [22.2, 60.2])).toEqual([]);
    // Its copy of the restrictions cannot change the index.
    const area = withRules([{ objectClass: "RESARE", geom: OVER, cellRef: 0, restrictions: [7] }]);
    chartObjects(area, [22.0, 60.0], [22.05, 60.02])[0]?.restrictions?.splice(0);
    expect(leg(area, input())?.flags).toContain("ENTRY_PROHIBITED");
    // The lookup walks the grid over the whole box: a box past 40 000 km² is refused.
    expect(() => chartObjects(index, [0, 50], [10, 70])).toThrow(RangeError);
    // A box with no height has no area: its corners are checked first.
    expect(() => chartObjects(index, [0, 60], [1e20, 60])).toThrow(RangeError);
    expect(() => chartObjects(index, [0, 86], [0.1, 86])).toThrow(RangeError);
  });
});

describe("what a planner keeps to", () => {
  test("leading lines, tracks and anchorages are listed, and no verdict reads them", () => {
    const index = withRules([
      { objectClass: "NAVLNE", geom: ACROSS, cellRef: 0, orient: 0 },
      { objectClass: "ACHARE", geom: OVER, cellRef: 0 },
      { objectClass: "NAVLINE", geom: ACROSS, cellRef: 0, twoWay: true, designDraft: 2.4 }
    ]);
    // The leg is just what it is without them, and so is a box over them.
    expect(leg(index, input({}, 30))).toEqual(leg(withRules([]), input({}, 30)));
    expect(index.rules.classes).toEqual(new Set(["NAVLNE", "ACHARE", "NAVLINE"]));
    const box: LonLat[] = [
      [22.01, 60.0],
      [22.03, 60.0],
      [22.03, 60.02],
      [22.01, 60.02],
      [22.01, 60.0]
    ];
    expect(checkRules(index, [box], { airHeight: 30 })).toEqual({ status: "ok", flags: [] });
    const objects = chartObjects(index, [22.0, 60.0], [22.05, 60.02]);
    expect(objects.map((o) => o.class).sort()).toEqual(["ACHARE", "NAVLINE", "NAVLNE"]);
    expect(objects.find((o) => o.class === "NAVLINE")).toMatchObject({
      twoWay: true,
      designDraft: 2.4
    });
  });

  test("an FTIA line two cells hold is listed once, from the first, with its depth, name and route", () => {
    const line = {
      objectClass: "NAVLINE" as const,
      geom: ACROSS,
      twoWay: true,
      designDraft: 2.4,
      depth: 2.7,
      name: "Heisalan väylä",
      boatRoute: true
    };
    const index = withRules([
      // The Traficom WFS cell's, then the Open Data Charts cell's two pieces of it.
      { ...line, cellRef: 0, lnam: "ftia-line.42" },
      { ...line, cellRef: 1, lnam: "ftia-line.42-e22n60" },
      { ...line, cellRef: 1, lnam: "ftia-line.42-e22n60" },
      { ...line, cellRef: 1, lnam: "ftia-line.43-e22n60" },
      // Not the FTIA's: never merged.
      { ...line, cellRef: 1, lnam: "FI 0000817561" },
      { ...line, cellRef: 1, lnam: "FI 0000817561" }
    ]);
    const objects = chartObjects(index, [22.0, 60.0], [22.05, 60.02]);
    expect(objects).toHaveLength(4);
    expect(objects[0]).toMatchObject({ depth: 2.7, name: "Heisalan väylä", boatRoute: true });
  });
});

describe("a fairway gap strip", () => {
  test("is read with its depth, listed as no chart object, and read by no verdict", () => {
    const ring = [
      [22, 60],
      [22.1, 60],
      [22.1, 60.1],
      [22, 60]
    ];
    const layer = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: { type: "Polygon" as const, coordinates: [ring] },
          properties: { DRVAL1: 2.7, LNAM: "G" }
        }
      ]
    };
    const [strip] = parseRuleLayer("FAIRWAYGAP", layer, 1);
    expect(strip).toMatchObject({ objectClass: "FAIRWAYGAP", depth: 2.7, cellRef: 1, lnam: "G" });
    const index = withRules([{ objectClass: "FAIRWAYGAP", geom: OVER, cellRef: 0, depth: 0.5 }]);
    expect(leg(index, input({}, 30))).toEqual(leg(withRules([]), input({}, 30)));
    expect(chartObjects(index, [22.0, 60.0], [22.05, 60.02])).toEqual([]);
  });
});

describe("rules at the edges of the chart", () => {
  test("a corridor across ±180° finds the bridge on the far side", () => {
    const across = {
      objectClass: "BRIDGE" as const,
      geom: {
        type: "line" as const,
        coords: [merc([-179.9998, 59.999]), merc([-179.9998, 60.001])]
      },
      cellRef: 0,
      clearance: 18
    };
    const index = withRules([across]);
    const r = checkRoute(
      index,
      input(
        {
          highWater: () => level(1),
          coordinates: [
            [179.999, 60],
            [179.9998, 60]
          ]
        },
        17
      ),
      NOW
    ).legs[0];
    expect(r?.flags).toContain("AIR_DRAFT");
  });

  test("a lane's direction is compared with the course the chart draws, the rhumb line", () => {
    // The tangent plane gives 41°, the rhumb line 38°: a lane at 339° is followed, 59° off it.
    expect(rhumbCourse([0, 75], [10, 78])).toBeCloseTo(38, 0);
    // A lane about the departure, which the leg's corridor meets.
    const sea = {
      type: "polygon" as const,
      polygons: [
        {
          outer: [
            merc([-0.05, 74.99]),
            merc([0.05, 74.99]),
            merc([0.05, 75.01]),
            merc([-0.05, 75.01])
          ],
          holes: []
        }
      ]
    };
    const index = withRules([{ objectClass: "TSSLPT", geom: sea, cellRef: 0, orient: 339 }]);
    const r = leg(
      index,
      input({
        coordinates: [
          [0, 75],
          [10, 78]
        ]
      })
    );
    expect(r?.flags).toContain("TRAFFIC_LANE");
    expect(r?.flags).not.toContain("TSS_WRONG_WAY");
  });

  test("a shape at ±180° written with +180° among western vertices stays local and whole", () => {
    const width = (g: Geom) => {
      const b = geomBounds(g);
      return b.maxX - b.minX;
    };
    const line = cutAtAntimeridian({
      type: "line",
      coords: [merc([-179.9, 60]), merc([180, 60])]
    });
    expect(line).toHaveLength(1);
    expect(width(line[0] as Geom)).toBeLessThan(20_000);
    const ring = (w: number, e: number) => [
      merc([w, 60]),
      merc([e, 60]),
      merc([e, 61]),
      merc([w, 61])
    ];
    const [area] = cutAtAntimeridian({
      type: "polygon",
      polygons: [{ outer: ring(-179.8, 180), holes: [ring(-179.95, 180)] }]
    });
    expect(area?.type === "polygon" && area.polygons[0]?.holes).toHaveLength(1);
    expect(width(area as Geom)).toBeLessThan(30_000);
    // Geometry clear of the meridian keeps its exact coordinates.
    const fairway = { type: "line" as const, coords: [merc([22, 60]), merc([22.1, 60])] };
    expect(cutAtAntimeridian(fairway)).toEqual([fairway]);
  });

  test("a bridge across ±180° is cut there: it meets no leg far from it", () => {
    const collection = {
      type: "FeatureCollection" as const,
      features: [
        {
          type: "Feature" as const,
          geometry: {
            type: "LineString",
            coordinates: [
              [179.999, 60.01],
              [-179.999, 60.01]
            ]
          },
          properties: { VERCLR: 10 }
        }
      ]
    };
    const parts = parseRuleLayer("BRIDGE", collection, 0);
    expect(parts).toHaveLength(2);
    const index = withRules(parts);
    // The fairway at 22° E crosses 60.01° N, far from the bridge.
    expect(leg(index, input({ highWater: () => level(1) }, 17))?.flags).not.toContain("AIR_DRAFT");
    const near = leg(
      index,
      input(
        {
          highWater: () => level(1),
          coordinates: [
            [-179.9995, 60.005],
            [-179.9995, 60.015]
          ]
        },
        17
      )
    );
    expect(near?.flags).toContain("AIR_DRAFT");
  });

  test("with no water-level source the high water is no bound on the rise", () => {
    expect(
      highestWaterLevel(undefined, [], undefined, NOW, NOW + 60_000, NOW).degraded
    ).toBeDefined();
  });

  test("a request's draft for an unresolved vessel keeps the configured air height", () => {
    const v = vesselFor({ draft: 2 }, { vessel: () => undefined, airHeight: () => 17 });
    expect(v?.airHeight).toBe(17);
    expect(
      vesselFor({ draft: 2, airHeight: 12 }, { vessel: () => undefined, airHeight: () => 17 })
        ?.airHeight
    ).toBe(12);
  });
});
