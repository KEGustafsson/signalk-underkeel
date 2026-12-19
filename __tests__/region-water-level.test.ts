import fc from "fast-check";
import { parseConfig } from "../src/config";
import type { LonLat } from "../src/foundation/geo";
import { haversine } from "../src/foundation/geo";
import type { FetchLike } from "../src/model/fmi";
import { FORECAST_REACH_METRES } from "../src/model/fmi";
import { areaPoints, MAX_AREA_POINTS } from "../src/model/fmi-area";
import { planningApi } from "../src/planning-api";
import type { RouteServiceDeps } from "../src/route-service";
import { RequestQueue } from "../src/route-service";
import type { ChartIndex } from "../src/spatial/chart-index";
import { WaterLevelService } from "../src/water-level-service";
import { fixtureIndex } from "./helpers/fixture-index";

/**
 * A planned route takes the water level of the region it crosses, not the vessel's (plan §4.5,
 * decision 2026-12-03): FMI's forecast asked across the region, the lowest for depth and the
 * highest for clearances, and chart datum, marked, where FMI has none.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const HOUR = 3600 * 1000;
const PARGAS: LonLat = [22.29, 60.28];
/** A plan at Helsinki, 150 km from the vessel at Pargas. */
const HELSINKI: [number, number, number, number] = [24.9, 60.075, 25.15, 60.225];
const index = {
  catalogue: { cells: [{ name: "A", edition: 1, update: 0, band: 5, soundingDatum: 26 }] }
} as unknown as ChartIndex;

/** An hourly FMI forecast of `cm` above mean water from 2 h before NOW for 72 h. */
function forecastXml(cm: number): string {
  const rows: string[] = [];
  for (let k = -2; k <= 72; k++) {
    const t = new Date(NOW + k * HOUR).toISOString();
    rows.push(
      `<BsWfs:BsWfsElement><BsWfs:Time>${t}</BsWfs:Time><BsWfs:ParameterName>SeaLevel</BsWfs:ParameterName><BsWfs:ParameterValue>${cm}</BsWfs:ParameterValue></BsWfs:BsWfsElement>`
    );
  }
  return `<wfs:FeatureCollection>${rows.join("")}</wfs:FeatureCollection>`;
}

/** FMI's answer where it has no forecast (opendata.fmi.fi, 2026-12-10), HTTP 400. */
const NO_DATA_XML = `<ExceptionReport xmlns="http://www.opengis.net/ows/1.1" version="2.0.0">
  <Exception exceptionCode="OperationParsingFailed">
    <ExceptionText>No data available for &apos;Jyväskylä keskus&apos;!</ExceptionText>
  </Exception>
</ExceptionReport>`;

/** The point a forecast request asks at. */
function askedAt(url: string): LonLat | undefined {
  const m = /latlon=(-?[\d.]+)%2C(-?[\d.]+)/.exec(url);
  return m ? [Number(m[2]), Number(m[1])] : undefined;
}

/**
 * An FMI whose forecast at a point is `cm(point)` centimetres, or none where that is undefined
 * (FMI answers 400 "No data available" inland and outside its model); `asked` lists the points.
 */
function fmi(cm: (p: LonLat) => number | undefined, asked: LonLat[] = []): FetchLike {
  return (url) => {
    const p = askedAt(url);
    if (!p) {
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("<x/>") });
    }
    asked.push(p);
    const level = cm(p);
    return Promise.resolve({
      ok: level !== undefined,
      status: level === undefined ? 400 : 200,
      text: () => Promise.resolve(level === undefined ? NO_DATA_XML : forecastXml(level))
    });
  };
}

/** The services' monotonic clock, ms; `at` moves it with the wall time a test passes. */
let mono = NOW;
const at = (t: number): number => (mono = t);
beforeEach(() => {
  mono = NOW;
});

/** A service on FMI with the vessel's forecast fetched at Pargas. */
async function service(fetch: FetchLike, interval = 600): Promise<WaterLevelService> {
  const config = parseConfig({ waterLevel: { source: "fmi", updateInterval: interval } });
  const s = new WaterLevelService(config, index, fetch, () => mono);
  s.refresh(PARGAS, NOW);
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
  return s;
}

const west = (p: LonLat): boolean => p[0] < 23.5;

describe("the forecast points of a region", () => {
  test("no position in a region is past a forecast's reach from its nearest point", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 19, max: 30, noNaN: true }),
        fc.double({ min: 59, max: 66, noNaN: true }),
        fc.double({ min: 0.01, max: 1.5, noNaN: true }),
        fc.double({ min: 0.01, max: 0.8, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (w, s, dx, dy, fx, fy) => {
          const points = areaPoints([w, s, w + dx, s + dy]);
          if (points === undefined) {
            return true;
          }
          const p: LonLat = [w + dx * fx, s + dy * fy];
          // A violation fails here, so fast-check shrinks it to the region that shows it.
          return Math.min(...points.map((q) => haversine(p, q))) <= FORECAST_REACH_METRES;
        }
      ),
      { numRuns: 500 }
    );
  });

  test("two regions over the same water ask the same point; a region too large asks none", () => {
    const a = areaPoints(HELSINKI) ?? [];
    const b = areaPoints([24.95, 60.1, 25.1, 60.2]) ?? [];
    expect(a).toHaveLength(1);
    expect(b).toEqual(a);
    expect(areaPoints([19, 59, 31, 66])).toBeUndefined();
    expect((areaPoints([21, 59.5, 24, 61.4]) ?? []).length).toBeLessThanOrEqual(MAX_AREA_POINTS);
    expect(areaPoints([25, 60, 24, 61])).toBeUndefined();
  });
});

describe("a planned region's water level", () => {
  test("is the region's own forecast, not the vessel's 150 km away", async () => {
    const s = await service(fmi((p) => (west(p) ? -40 : 25)));
    // The vessel's level does not reach Helsinki: a leg there read the fallback before.
    expect(s.over(NOW, NOW + HOUR, [[25, 60.15]], NOW).degraded).toBeDefined();
    const levels = await s.area(HELSINKI, NOW);
    const low = levels?.over(NOW, NOW + HOUR, NOW);
    expect(low).toMatchObject({ h: 0.25, source: "fmi:forecast" });
    expect(low?.degraded).toBeUndefined();
    expect(levels?.highest(NOW, NOW + HOUR, NOW).h).toBeCloseTo(0.25);
  });

  test("relates to the datums of the index in use when it is asked, not when the region was prepared", async () => {
    const s = await service(fmi(() => 25));
    const levels = await s.area(HELSINKI, NOW);
    const datums = (plan: ReturnType<WaterLevelService["plan"]>): unknown =>
      plan && "datums" in plan ? plan.datums : undefined;
    const before = datums(levels?.plan("low", undefined));
    expect(before).toBeDefined();
    expect(before).toEqual(datums(s.plan("low")));
    // A new index took the old one's place while a session of the region waited for its turn.
    s.setIndex({
      catalogue: { cells: [{ name: "B", edition: 1, update: 0, band: 5, soundingDatum: 23 }] }
    } as unknown as ChartIndex);
    const now = datums(levels?.plan("low", undefined));
    expect(now).toEqual(datums(s.plan("low")));
    expect(now).not.toEqual(before);
    expect(datums(levels?.plan("high", undefined))).toEqual(now);
  });

  test("is the lowest of its points for depth and the highest for clearances", async () => {
    // Across two lattice rows: 10 cm in the south, 30 cm in the north.
    const s = await service(fmi((p) => (p[1] < 60.3 ? 10 : 30)));
    const levels = await s.area([24.9, 60.2, 25.1, 60.4], NOW);
    expect(levels?.over(NOW, NOW + HOUR, NOW).h).toBeCloseTo(0.1);
    expect(levels?.highest(NOW, NOW + HOUR, NOW).h).toBeCloseTo(0.3);
  });

  test("leaves out a point FMI has no forecast for", async () => {
    const s = await service(fmi((p) => (p[1] < 60.3 ? 10 : undefined)));
    const levels = await s.area([24.9, 60.2, 25.1, 60.4], NOW);
    const low = levels?.over(NOW, NOW + HOUR, NOW);
    expect(low?.h).toBeCloseTo(0.1);
    expect(low?.degraded).toBeUndefined();
  });

  test("a point FMI does not answer twice is the marked fallback, not the other points' level", async () => {
    const answering = fmi((p) => (p[1] < 60.3 ? 10 : 30));
    const north: FetchLike = (url, init) => {
      const p = askedAt(url);
      return p && p[1] > 60.3
        ? Promise.reject(new DOMException("The operation timed out", "TimeoutError"))
        : answering(url, init);
    };
    const s = await service(north);
    const levels = await s.area([24.9, 60.2, 25.1, 60.4], NOW);
    const low = levels?.over(NOW, NOW + HOUR, NOW);
    expect(low).toMatchObject({ h: 0, source: "fallback" });
    expect(low?.degraded).toMatch(/a point of the planned region/);
    expect(levels?.highest(NOW, NOW + HOUR, NOW).degraded).toBeDefined();
  });

  test.each([
    ["503 Service Unavailable", 503, "<html>busy</html>"],
    ["429 Too Many Requests", 429, ""],
    ["a 400 that is not FMI's no-data answer", 400, "<html>Bad Request</html>"],
    ["a response with no sea-level values", 200, "<wfs:FeatureCollection/>"]
  ])(
    "a point FMI answers with %s is the marked fallback and asked again, not left out",
    async (_name, status, body) => {
      const asked: LonLat[] = [];
      const answering = fmi((p) => (p[1] < 60.3 ? 10 : 30), asked);
      const north: FetchLike = (url, init) => {
        const p = askedAt(url);
        if (p && p[1] > 60.3) {
          asked.push(p);
          return Promise.resolve({
            ok: status === 200,
            status,
            text: () => Promise.resolve(body)
          });
        }
        return answering(url, init);
      };
      const s = await service(north);
      asked.length = 0;
      const levels = await s.area([24.9, 60.2, 25.1, 60.4], NOW);
      const low = levels?.over(NOW, NOW + HOUR, NOW);
      // Left out, the region would take the southern 10 cm, unmarked.
      expect(low).toMatchObject({ h: 0, source: "fallback" });
      expect(low?.degraded).toMatch(/a point of the planned region/);
      expect(levels?.highest(NOW, NOW + HOUR, NOW).degraded).toBeDefined();
      // Each northern point asked twice: the request it did not answer is made once more.
      const northern = asked.filter((p) => p[1] > 60.3).map(String);
      const points = new Set(northern);
      expect(points.size).toBeGreaterThan(0);
      expect(northern).toHaveLength(2 * points.size);
    }
  );

  test("a point whose forecast went stale is the marked fallback, not the other points' level", async () => {
    let lost = false;
    const asked: LonLat[] = [];
    const failed: LonLat[] = [];
    const answering = fmi((p) => (p[1] < 60.3 ? 10 : 30), asked);
    const later: FetchLike = (url, init) => {
      const p = askedAt(url);
      if (lost && p && p[1] > 60.3) {
        failed.push(p);
        return Promise.reject(new DOMException("The operation timed out", "TimeoutError"));
      }
      return answering(url, init);
    };
    const s = await service(later);
    const region: [number, number, number, number] = [24.9, 60.2, 25.1, 60.4];
    expect((await s.area(region, NOW))?.over(NOW, NOW + HOUR, NOW).degraded).toBeUndefined();
    lost = true;
    asked.length = 0;
    const t = NOW + 40 * 60_000;
    const low = (await s.area(region, at(t)))?.over(t, t + HOUR, t);
    // The southern point refreshed; the northern one did not, and is 40 min old.
    expect(asked.some((p) => p[1] < 60.3)).toBe(true);
    expect(failed.length).toBeGreaterThan(0);
    expect(low).toMatchObject({ h: 0, source: "fallback" });
    expect(low?.degraded).toMatch(/min old/);
  });

  test("with no forecast in the region is chart datum, marked, never the vessel's level", async () => {
    // The vessel's water stands 40 cm under mean water; Helsinki has no forecast.
    const s = await service(fmi((p) => (west(p) ? -40 : undefined)));
    const levels = await s.area(HELSINKI, NOW);
    const low = levels?.over(NOW, NOW + HOUR, NOW);
    expect(low).toMatchObject({ h: 0, source: "fallback" });
    expect(low?.degraded).toMatch(/no sea-level forecast for the planned region/);
    // No bound on the water under a bridge either.
    expect(levels?.highest(NOW, NOW + HOUR, NOW).degraded).toBeDefined();
  });

  test("a region too large to ask falls back, saying so", async () => {
    const s = await service(fmi(() => 10));
    const levels = await s.area([19, 59, 31, 66], NOW);
    expect(levels?.over(NOW, NOW, NOW).degraded).toMatch(/too large/);
  });

  test("asks a point again only once its forecast is due", async () => {
    const asked: LonLat[] = [];
    const s = await service(
      fmi(() => 10, asked),
      600
    );
    asked.length = 0;
    await s.area(HELSINKI, NOW);
    await s.area(HELSINKI, at(NOW + 5 * 60_000));
    expect(asked).toHaveLength(1);
    await s.area(HELSINKI, at(NOW + 11 * 60_000));
    expect(asked).toHaveLength(2);
  });

  test("two plans at once over the same water share one request, and both wait for it", async () => {
    const asked: LonLat[] = [];
    const s = await service(fmi(() => 25, asked));
    asked.length = 0;
    const [first, second] = await Promise.all([s.area(HELSINKI, NOW), s.area(HELSINKI, NOW)]);
    expect(asked).toHaveLength(1);
    for (const levels of [first, second]) {
      const low = levels?.over(NOW, NOW + HOUR, NOW);
      expect(low).toMatchObject({ h: 0.25, source: "fmi:forecast" });
      expect(low?.degraded).toBeUndefined();
    }
  });

  test("a request FMI does not answer is made once more; one it refuses is not", async () => {
    const asked: LonLat[] = [];
    let drop = 1;
    const answering = fmi(() => 25, asked);
    // The first forecast request for the region times out, as at a busy start.
    const flaky: FetchLike = (url, init) => {
      if (askedAt(url) && west(askedAt(url) as LonLat) === false && drop-- > 0) {
        asked.push(askedAt(url) as LonLat);
        return Promise.reject(new DOMException("The operation timed out", "TimeoutError"));
      }
      return answering(url, init);
    };
    const s = await service(flaky);
    asked.length = 0;
    drop = 1;
    const low = (await s.area(HELSINKI, NOW))?.over(NOW, NOW + HOUR, NOW);
    expect(asked).toHaveLength(2);
    expect(low).toMatchObject({ h: 0.25, source: "fmi:forecast" });
    expect(low?.degraded).toBeUndefined();
    // "No data available" is FMI's answer: the region is at chart datum, and it is not asked again.
    const none: LonLat[] = [];
    const inland = await service(fmi((p) => (west(p) ? 10 : undefined), none));
    none.length = 0;
    expect((await inland.area(HELSINKI, NOW))?.over(NOW, NOW + HOUR, NOW).degraded).toBeDefined();
    expect(none).toHaveLength(1);
  });

  test("a level kept for an interval is dropped when a point is fetched again", async () => {
    let cm = 10;
    const s = await service(fmi(() => cm));
    const first = await s.area(HELSINKI, NOW);
    expect(first?.over(NOW, NOW + HOUR, NOW).h).toBeCloseTo(0.1);
    cm = 50;
    await s.area(HELSINKI, at(NOW + 11 * 60_000));
    // The same sources serve the first region: it reads the forecast as it is now.
    expect(first?.over(NOW + HOUR, NOW + 2 * HOUR, NOW + 11 * 60_000).h).toBeCloseTo(0.5);
  });

  test("a source whose level is the same everywhere has none by region", async () => {
    const manual = new WaterLevelService(
      parseConfig({ waterLevel: { source: "manual", height: 0.4 } }),
      index,
      fmi(() => 10)
    );
    expect(await manual.area(HELSINKI, NOW)).toBeUndefined();
    const none = new WaterLevelService(
      parseConfig({}),
      index,
      fmi(() => 10)
    );
    expect(await none.area(HELSINKI, NOW)).toBeUndefined();
  });

  test("stop ends the region's sources: a later plan asks nothing", async () => {
    const asked: LonLat[] = [];
    const s = await service(fmi(() => 10, asked));
    await s.area(HELSINKI, NOW);
    s.stop();
    asked.length = 0;
    const levels = await s.area(HELSINKI, NOW + HOUR);
    expect(asked).toEqual([]);
    expect(levels?.over(NOW + HOUR, NOW + HOUR, NOW + HOUR).degraded).toBeDefined();
  });
});

describe("a prepared region", () => {
  const REGION: [number, number, number, number] = [22, 60, 22.04, 60.02];
  const NEVER = new AbortController().signal;
  const measured = { h: 0, sigma: 0.1, source: "test" };
  const fallback = { h: 0, sigma: 0.3, source: "fallback", degraded: "no forecast" };

  function deps(over: Partial<RouteServiceDeps>): RouteServiceDeps {
    return {
      index: fixtureIndex(),
      indexReason: undefined,
      config: parseConfig({}),
      vessel: () => ({ draft: 1.5, length: 12, beam: 4 }),
      waterLevel: () => measured,
      highWater: () => measured,
      getRoute: () => Promise.reject(new Error("no routes")),
      now: () => NOW,
      queue: new RequestQueue(),
      ...over
    };
  }

  async function flagsIn(d: RouteServiceDeps): Promise<string[]> {
    const api = planningApi(() => d, "test");
    const prepared = await api.prepare(REGION, NEVER);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    const r = await prepared.value.session(
      { departure: NOW, until: NOW + HOUR, speed: 3 },
      NEVER,
      async (s) => s.segment([22.01, 60.01], [22.02, 60.01]).flags
    );
    if (!r.ok) {
      throw new Error(r.error);
    }
    return r.value;
  }

  test("is held to its own levels, whatever the vessel's", async () => {
    const asked: unknown[] = [];
    // The vessel has a level; the region has none.
    const own = await flagsIn(
      deps({
        areaLevels: (region) => {
          asked.push(region);
          return Promise.resolve({ waterLevel: () => fallback, highWater: () => fallback });
        }
      })
    );
    expect(asked).toEqual([REGION]);
    expect(own).toContain("WATER_LEVEL_FALLBACK");
    // The vessel has none; the region has one.
    const theirs = await flagsIn(
      deps({
        waterLevel: () => fallback,
        areaLevels: () => Promise.resolve({ waterLevel: () => measured, highWater: () => measured })
      })
    );
    expect(theirs).not.toContain("WATER_LEVEL_FALLBACK");
  });

  test("keeps the source's levels where it has none by region", async () => {
    expect(await flagsIn(deps({ areaLevels: () => Promise.resolve(undefined) }))).not.toContain(
      "WATER_LEVEL_FALLBACK"
    );
    expect(await flagsIn(deps({ waterLevel: () => fallback }))).toContain("WATER_LEVEL_FALLBACK");
  });

  test("follows the vessel's source only while that source runs (no levels by area)", async () => {
    let source: object = {};
    const d = deps({ levelSource: () => source, areaLevels: () => Promise.resolve(undefined) });
    const api = planningApi(() => d, "test");
    const prepared = await api.prepare(REGION, NEVER);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    const flags = async (): Promise<string[]> => {
      const r = await prepared.value.session(
        { departure: NOW, until: NOW + HOUR, speed: 3 },
        NEVER,
        async (s) => s.segment([22.01, 60.01], [22.02, 60.01]).flags
      );
      if (!r.ok) {
        throw new Error(r.error);
      }
      return r.value;
    };
    expect(await flags()).not.toContain("WATER_LEVEL_FALLBACK");
    // A restart, or a source change, makes another service; its levels are not this plan's.
    source = {};
    expect(await flags()).toContain("WATER_LEVEL_FALLBACK");
  });

  test("a request aborted while the levels are fetched is refused", async () => {
    const c = new AbortController();
    const api = planningApi(
      () =>
        deps({
          areaLevels: () => {
            c.abort();
            return Promise.resolve(undefined);
          }
        }),
      "test"
    );
    expect(await api.prepare(REGION, c.signal)).toMatchObject({ ok: false, status: 503 });
  });
});
