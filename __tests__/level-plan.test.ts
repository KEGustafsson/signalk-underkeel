import fc from "fast-check";
import { parseConfig } from "../src/config";
import type { LonLat } from "../src/foundation/geo";
import type { FetchLike } from "../src/model/fmi";
import type { LevelFn, LevelPlan } from "../src/model/level-plan";
import { levelOf, levelPlanOf, planned } from "../src/model/level-plan";
import type { ChartIndex } from "../src/spatial/chart-index";
import { WaterLevelService } from "../src/water-level-service";

/**
 * A water-level function's plan (`model/level-plan.ts`) answers as the function did when the
 * plan was made: the request thread checks routes on the level the server's thread would use.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const HOUR = 3600 * 1000;
const KEMI: LonLat = [24.52, 65.67];
const index = {
  catalogue: {
    cells: [
      { name: "A", edition: 1, update: 0, band: 5, soundingDatum: 26 },
      { name: "B", edition: 1, update: 0, band: 5, soundingDatum: 3 }
    ]
  }
} as unknown as ChartIndex;
const OTHER = [{ name: "C", edition: 2, update: 1, band: 4 }] as never;

function forecastXml(cm: (k: number) => number): string {
  const rows: string[] = [];
  for (let k = -2; k <= 72; k++) {
    const t = new Date(NOW + k * HOUR).toISOString();
    for (const name of ["SeaLevel", "SeaLevelN2000"]) {
      rows.push(
        `<BsWfs:BsWfsElement><BsWfs:Time>${t}</BsWfs:Time><BsWfs:ParameterName>${name}</BsWfs:ParameterName><BsWfs:ParameterValue>${cm(k) + (name === "SeaLevel" ? 0 : 21)}</BsWfs:ParameterValue></BsWfs:BsWfsElement>`
      );
    }
  }
  return `<wfs:FeatureCollection>${rows.join("")}</wfs:FeatureCollection>`;
}

const fmiFetch: FetchLike = (url) =>
  Promise.resolve({
    ok: true,
    status: 200,
    text: () =>
      Promise.resolve(url.includes("forecast") ? forecastXml((k) => 30 - 4 * (k % 9)) : "<x/>")
  });

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setImmediate(r));
  }
};

type Source = "none" | "manual" | "tide" | "silentTide" | "fmi" | "unfetched";

async function services(): Promise<Record<Source, WaterLevelService>> {
  const none = new WaterLevelService(parseConfig({}), index, fmiFetch);
  const manual = new WaterLevelService(
    parseConfig({ waterLevel: { source: "manual", height: 0.4, sigma: 0.05 } }),
    index,
    fmiFetch
  );
  const tide = new WaterLevelService(
    parseConfig({ waterLevel: { source: "signalk-tide", sigma: 0.1 } }),
    index,
    fmiFetch
  );
  tide.record("environment.tide.heightNow", 1.4, NOW - 60_000);
  tide.record("environment.tide.heightLow", 0.3, NOW - 60_000);
  tide.record("environment.tide.timeLow", new Date(NOW + 2 * HOUR).toISOString(), NOW - 60_000);
  const silentTide = new WaterLevelService(
    parseConfig({ waterLevel: { source: "signalk-tide" } }),
    index,
    fmiFetch
  );
  const fmi = new WaterLevelService(
    parseConfig({ waterLevel: { source: "fmi" } }),
    index,
    fmiFetch
  );
  fmi.refresh(KEMI, NOW);
  const unfetched = new WaterLevelService(
    parseConfig({ waterLevel: { source: "fmi" } }),
    index,
    fmiFetch
  );
  await settle();
  return { none, manual, tide, silentTide, fmi, unfetched };
}

/** A plan as the request thread receives it. */
const posted = (plan: LevelPlan | undefined): LevelPlan => structuredClone(plan as LevelPlan);

const question = fc.record({
  start: fc.integer({ min: -3, max: 80 }),
  hours: fc.integer({ min: 0, max: 30 }),
  // Around Kemi, within the forecast's reach and past it.
  at: fc.array(
    fc.tuple(
      fc.double({ min: 23.5, max: 25.5, noNaN: true }),
      fc.double({ min: 65.2, max: 66.1, noNaN: true })
    ),
    { maxLength: 4 }
  ),
  area: fc.boolean(),
  late: fc.constantFrom(0, 10, 29, 31, 400)
});

describe("a level function's plan", () => {
  test("answers as the service does, for every source, datum set and side", async () => {
    const all = await services();
    for (const [name, s] of Object.entries(all)) {
      for (const cells of [undefined, OTHER]) {
        const low = levelOf(posted(s.plan("low", cells)), () => NOW);
        const high = levelOf(posted(s.plan("high", cells)), () => NOW);
        const differing: unknown[] = [];
        fc.assert(
          fc.property(question, (q) => {
            const start = NOW + q.start * HOUR;
            const end = start + q.hours * HOUR;
            const a = [
              s.over(start, end, q.at, NOW, q.area, cells),
              s.highest(start, end, q.at, NOW, q.area, cells)
            ];
            const b = [low(start, end, q.at, q.area), high(start, end, q.at, q.area)];
            if (JSON.stringify(a) !== JSON.stringify(b)) {
              differing.push({ name, q, a, b });
            }
          }),
          { numRuns: 150 }
        );
        expect(differing).toEqual([]);
      }
    }
  });

  test("goes stale on the clock it is asked at, as the source's data does", async () => {
    const { fmi, tide } = await services();
    for (const s of [fmi, tide]) {
      const plan = posted(s.plan("low"));
      for (const late of [0, 29 * 60_000, 32 * 60_000]) {
        const at = NOW + late;
        expect(levelOf(plan, () => at)(at, at + HOUR, [KEMI])).toEqual(
          s.over(at, at + HOUR, [KEMI], at)
        );
      }
      const stale = NOW + 32 * 60_000;
      expect(levelOf(plan, () => stale)(stale, stale, [KEMI]).degraded).toMatch(/min old/);
    }
  });

  test("holds the data of the instant it was made: a later reading does not reach it", async () => {
    const { tide } = await services();
    const plan = posted(tide.plan("low"));
    tide.record("environment.tide.heightNow", 0.2, NOW);
    expect(levelOf(plan, () => NOW)(NOW, NOW, []).h).toBe(1.4);
    expect(tide.over(NOW, NOW, [], NOW).h).toBe(0.2);
  });

  test("a region's levels have a plan that answers as they do, with no position", async () => {
    const { fmi } = await services();
    const region = await fmi.area([24.2, 65.5, 24.8, 65.8], NOW);
    expect(region).toBeDefined();
    for (const pick of ["low", "high"] as const) {
      const fn = levelOf(posted(region?.plan(pick, undefined)), () => NOW);
      for (const hours of [0, 5, 40, 100]) {
        const want =
          pick === "low"
            ? region?.over(NOW, NOW + hours * HOUR, NOW)
            : region?.highest(NOW, NOW + hours * HOUR, NOW);
        expect(fn(NOW, NOW + hours * HOUR, [[0, 0]], true)).toEqual(want);
      }
    }
  });

  test("a function no plan describes has none, and a fixed plan answers its level", () => {
    const bare: LevelFn = () => ({ h: 0, sigma: 0.3, source: "chart-datum" });
    expect(levelPlanOf(bare)).toBeUndefined();
    const fixed = { h: 0, sigma: 0.3, source: "chart-datum", degraded: "plugin not started" };
    const fn = planned(bare, () => ({ fixed }));
    expect(levelOf(posted(levelPlanOf(fn)), () => NOW)(NOW, NOW, [])).toEqual(fixed);
  });

  test("a provider that cannot give its data has no plan", () => {
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "manual" } }),
      index,
      fmiFetch
    );
    const provider = (s as unknown as { provider: { state?: unknown } }).provider;
    provider.state = () => undefined;
    expect(s.plan("low")).toBeUndefined();
  });
});
