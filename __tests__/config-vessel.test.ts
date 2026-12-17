import { parseConfig, SCHEMA } from "../src/config";
import { DEFAULT_LOOKAHEAD } from "../src/engine/lookahead";
import { DEFAULT_DATUMS } from "../src/ingest/datum";
import { DEFAULT_DYNAMICS, FALLBACK_HULL, resolveVessel } from "../src/model/vessel";

describe("plugin configuration", () => {
  test("defaults when empty or malformed", () => {
    for (const raw of [undefined, null, {}, "x", { lookahead: 5, vessel: "y" }]) {
      const c = parseConfig(raw);
      expect(c.lookahead).toEqual(DEFAULT_LOOKAHEAD);
      expect(c.dynamics).toEqual(DEFAULT_DYNAMICS);
      expect(c.vessel).toEqual({ draft: undefined, length: undefined, beam: undefined });
      expect(c.leafZoom).toBe(20);
      expect(c.rebuildIndex).toBe(false);
      expect(c.indexDir).toBeUndefined();
    }
  });

  test("route work runs in its own thread unless the setting says not", () => {
    expect(parseConfig({}).routeCheck.ownThread).toBe(true);
    expect(parseConfig({ routeCheck: { ownThread: "no" } }).routeCheck.ownThread).toBe(true);
    expect(parseConfig({ routeCheck: { ownThread: false } }).routeCheck.ownThread).toBe(false);
  });

  test("look-ahead distance and minimum horizon are capped at 5 NM and 600 s", () => {
    const c = parseConfig({ lookahead: { distance: 10 * 1852, minHorizon: 3600 } });
    expect(c.lookahead.distance).toBe(5 * 1852);
    expect(c.lookahead.minHorizon).toBe(600);
    const props = (
      SCHEMA.properties as unknown as Record<string, { properties: Record<string, unknown> }>
    ).lookahead?.properties;
    expect(props?.distance).toMatchObject({ minimum: 0, maximum: 5 * 1852 });
    expect(props?.minHorizon).toMatchObject({ minimum: 0, maximum: 600 });
  });

  test("reads valid values and replaces out-of-range ones toward caution", () => {
    const c = parseConfig({
      indexDir: "/data/index",
      cellsDir: " ",
      rebuildIndex: true,
      leafZoom: 30,
      vessel: { draft: 1.9, length: -3, beam: "4", margin: 0.2 },
      waterLevel: { source: "manual", height: -0.4, sigma: 0.05 },
      lookahead: { distance: -1, warnWithin: 20, alarmWithin: 45, alertRisk: 0.1, warnRisk: 0.02 },
      routeCheck: { probability: 0.9 }
    });
    expect(c.indexDir).toBe("/data/index");
    expect(c.cellsDir).toBeUndefined();
    expect(c.rebuildIndex).toBe(true);
    expect(c.leafZoom).toBe(20);
    expect(c.vessel).toEqual({ draft: 1.9, length: undefined, beam: undefined });
    expect(c.dynamics).toMatchObject({ margin: 0.2 });
    expect(c.waterLevel).toMatchObject({ source: "manual", height: -0.4, sigma: 0.05 });
    expect(c.lookahead.distance).toBe(DEFAULT_LOOKAHEAD.distance);
    // windows nest: warn is never narrower than alarm, certain never wider
    expect(c.lookahead.alarmWithin).toBe(45);
    expect(c.lookahead.warnWithin).toBe(45);
    expect(c.lookahead.certainWithin).toBe(30);
    // risk levels are ordered alert ≤ warn ≤ alarm
    expect(c.lookahead.thresholds).toEqual({ alert: 0.1, warn: 0.1, alarm: 0.2 });
    expect(c.routeCheck.probability).toBe(0.01);
  });

  test("fan spread and turn rate are read in degrees", () => {
    const deg = Math.PI / 180;
    const l = parseConfig({
      lookahead: { sigmaCog: 8, sigmaRot: 0.2, maxTurnRate: 99, kp: 3 }
    }).lookahead;
    expect(l.sigmaCog).toBeCloseTo(8 * deg, 12);
    expect(l.sigmaRot).toBeCloseTo(0.2 * deg, 12);
    expect(l.maxTurnRate).toBe(DEFAULT_LOOKAHEAD.maxTurnRate);
    expect(l.kp).toBe(3);
  });

  test("water level defaults to no source and the default datum table", () => {
    expect(parseConfig({}).waterLevel).toEqual({
      source: "none",
      height: 0,
      sigma: 0.1,
      updateInterval: 600,
      s104Sigma: 0,
      datums: [...DEFAULT_DATUMS]
    });
    expect(parseConfig({ waterLevel: { source: "tide-tables" } }).waterLevel.source).toBe("none");
  });

  test("configured datum mappings replace the default for their code", () => {
    const { datums } = parseConfig({
      waterLevel: {
        datums: [
          { verdat: 26, series: "n2000", sigma: 0.02 },
          { verdat: 24, series: "n2000" },
          { verdat: 1.5, series: "mw" },
          { verdat: 7, series: "lat" }
        ]
      }
    }).waterLevel;
    expect(datums).toEqual([
      { verdat: 3, series: "mw", sigma: 0.1 },
      { verdat: 19, series: "mw", sigma: 0.1 },
      { verdat: 26, series: "n2000", sigma: 0.02 },
      { verdat: 24, series: "n2000", sigma: 0.05 }
    ]);
  });

  test("a saved heel or squat setting is ignored: the keel counts at full depth", () => {
    const old = parseConfig({
      vessel: {
        keel: "table",
        heelTable: [{ heel: 20, delta: -0.3 }],
        blockCoefficient: 0.4,
        confined: true
      }
    });
    expect(old.dynamics).toEqual(parseConfig({}).dynamics);
  });

  test("the schema carries the advisory disclaimer", () => {
    expect(SCHEMA.description).toMatch(/Not for navigation/);
  });
});

describe("vessel model", () => {
  test("configuration overrides Signal K", () => {
    const r = resolveVessel({
      config: { draft: 2.1 },
      signalk: { draft: 1.8, length: 11, beam: 3.6 }
    });
    expect(r.vessel).toEqual({ draft: 2.1, length: 11, beam: 3.6 });
    expect(r.notes).toEqual(["air height unknown: bridges and overhead cables are not checked"]);
    const tall = resolveVessel({
      config: { draft: 2.1, airHeight: 17 },
      signalk: { draft: 1.8, length: 11, beam: 3.6, airHeight: 15 }
    });
    expect(tall.vessel).toEqual({ draft: 2.1, length: 11, beam: 3.6, airHeight: 17 });
    expect(tall.notes).toEqual([]);
  });

  test("missing hull size falls back with a note; missing draft gives no vessel", () => {
    const r = resolveVessel({ config: {}, signalk: { draft: 1.5 } });
    expect(r.vessel).toEqual({ draft: 1.5, ...FALLBACK_HULL });
    expect(r.notes).toHaveLength(3);
    const none = resolveVessel({ config: { draft: 0 }, signalk: { draft: NaN } });
    expect(none.vessel).toBeUndefined();
    expect(none.notes[0]).toBe("vessel draft not configured");
  });
});
