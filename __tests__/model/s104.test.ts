import fc from "fast-check";
import type { CellInfo } from "../../src/ingest/cells";
import { datumUses } from "../../src/ingest/datum";
import type { LonLat } from "../../src/foundation/geo";
import { project } from "../../src/foundation/geo";
import { providerOf } from "../../src/model/level-plan";
import type { S104Series } from "../../src/model/s104";
import {
  DYNAMICITY_FORECAST,
  DYNAMICITY_PREDICTION,
  MAX_FORECAST_AGE_MS,
  parseS104Answer,
  S104_AT_TOLERANCE_METRES,
  S104_MAX_TIMES,
  S104_NODE_MAX_METRES,
  S104_REACH_METRES,
  S104_SIGMA,
  S104Provider
} from "../../src/model/s104";
import { timeReader } from "../../src/model/s104-read";
import {
  CHART_DATUM_SIGMA,
  highestWaterLevel,
  lowestWaterLevel,
  resolveWaterLevel,
  STALE_AFTER_MS
} from "../../src/model/water-level";

/**
 * The S-104 water level (plan §4.5, decision 2026-12-17): a series per point above an S-100
 * vertical datum, applied only to cells whose depths are on that same datum.
 */

const NOW = Date.parse("2026-12-17T12:00:00Z");
const HOUR = 3600 * 1000;
const BREST: LonLat = [-4.49, 48.38];
const LAT = 23;
const MSL = 3;

function cell(name: string, sdat?: number, areas?: number[]): CellInfo {
  return {
    name,
    edition: 1,
    update: 0,
    band: 5,
    soundingDatum: sdat,
    ...(areas && { datumAreas: areas })
  } as CellInfo;
}

const onLat = datumUses([cell("FR5LAT01", LAT)]);
const onMsl = datumUses([cell("XX5MSL01", MSL)]);

/** A series of `h(k)` metres at hours k = -1 … 48 from NOW, above `datum`. */
function series(
  h: (k: number) => number | null = (k) => 2 + k * 0.1,
  opts: {
    datum?: number;
    dynamicity?: number;
    uncertainty?: number;
    at?: LonLat;
    nodeOff?: number;
    via?: { toDatum: string; grid: string };
  } = {}
): S104Series {
  const values: [number, number | null][] = [];
  for (let k = -1; k <= 48; k++) {
    values.push([NOW + k * HOUR, h(k)]);
  }
  return {
    at: opts.at ?? BREST,
    nodeOff: opts.nodeOff ?? 0,
    source: {
      id: "ibi",
      dataDynamicity: opts.dynamicity ?? 5,
      datum: "datum" in opts ? opts.datum : LAT,
      ...(opts.uncertainty !== undefined && { uncertainty: opts.uncertainty }),
      ...(opts.via && { via: opts.via })
    },
    values
  };
}

function provider(s: S104Series = series(), minSigma = 0, issued = NOW): S104Provider {
  const p = new S104Provider(minSigma);
  p.take(s, { fetchedAt: NOW, issued });
  return p;
}

describe("an S-104 answer from another plugin", () => {
  const raw = {
    etag: '"e1"',
    issued: "2026-12-17T06:00:00Z",
    sources: [{ id: "ibi", dataDynamicity: 5, s100VerticalDatum: 23, uncertainty: 0.2 }],
    points: [
      {
        at: BREST,
        source: "ibi",
        times: ["2026-12-17T13:00:00Z", "2026-12-17T12:00:00Z"],
        heights: [2.5, null]
      },
      { at: [0, 0], source: null, times: [], heights: [] }
    ]
  };

  test("pairs each point with its source and its values in time order", () => {
    const a = parseS104Answer(raw, [BREST, [0, 0]], NOW);
    expect(a).toEqual({
      fetchedAt: NOW,
      issued: Date.parse("2026-12-17T06:00:00Z"),
      etag: '"e1"',
      points: [
        {
          at: BREST,
          nodeOff: 0,
          source: { id: "ibi", dataDynamicity: 5, datum: LAT, uncertainty: 0.2 },
          values: [
            [NOW, null],
            [NOW + HOUR, 2.5]
          ]
        },
        "no S-104 source covers the point"
      ]
    });
  });

  test("is refused whole when it does not answer every point asked", () => {
    expect(parseS104Answer(raw, [BREST], NOW)).toMatch(/2 points for 1 asked/);
    expect(parseS104Answer({ points: [] }, [], NOW)).toMatch(/no points and sources/);
    expect(parseS104Answer(null, [], NOW)).toMatch(/no points and sources/);
  });

  test("gives no series for a point whose times and heights do not pair up", () => {
    const bad = (p: unknown) =>
      (parseS104Answer({ ...raw, points: [p] }, [BREST], NOW) as { points: unknown[] }).points[0];
    expect(bad({ source: "ibi", times: ["2026-12-17T12:00:00Z"], heights: [] })).toMatch(
      /does not pair/
    );
    expect(bad({ source: "ibi", times: ["not a time"], heights: [1] })).toMatch(/does not pair/);
    expect(bad({ source: "ibi", times: ["2026-12-17T12:00:00Z"], heights: ["1"] })).toMatch(
      /does not pair/
    );
    // eslint-disable-next-line no-sparse-arrays -- a hole an in-process answer can hold
    const holed = [1, , 3];
    const times = ["2026-12-17T12:00:00Z", "2026-12-17T13:00:00Z", "2026-12-17T14:00:00Z"];
    expect(bad({ source: "ibi", times, heights: holed })).toMatch(/does not pair/);
    expect(bad({ source: "other", times: [], heights: [] })).toMatch(/without describing it/);
  });

  test("gives no series for a point whose source is described twice", () => {
    const twice = {
      ...raw,
      sources: [
        { id: "ibi", dataDynamicity: 5, s100VerticalDatum: 3 },
        { id: "ibi", dataDynamicity: 5, s100VerticalDatum: 23 }
      ]
    };
    const a = parseS104Answer(twice, [BREST, [0, 0]], NOW) as { points: unknown[] };
    expect(a.points[0]).toBe("the S-104 answer describes source ibi more than once");
  });

  test("takes no impossible date for a time, and no time that is not ISO 8601", () => {
    for (const issued of [
      "2026-02-30T12:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-17T24:00:00Z",
      "Thu, 17 Dec 2026 12:00:00 GMT"
    ]) {
      expect(parseS104Answer({ ...raw, issued }, [BREST, [0, 0]], NOW)).toMatch(/is not a time/);
    }
    const leap = parseS104Answer(
      { ...raw, issued: "2028-02-29T06:00:00+02:00" },
      [BREST, [0, 0]],
      NOW
    );
    expect(leap).toMatchObject({ issued: Date.parse("2028-02-29T04:00:00Z") });
    const p = { source: "ibi", times: ["2026-02-30T12:00:00Z"], heights: [1] };
    const a = parseS104Answer({ ...raw, points: [p] }, [BREST], NOW) as { points: unknown[] };
    expect(a.points[0]).toMatch(/does not pair/);
  });

  test("gives no series for a point the answer places elsewhere", () => {
    const at = (place: unknown) =>
      (
        parseS104Answer({ ...raw, points: [{ ...raw.points[0], at: place }] }, [BREST], NOW) as {
          points: unknown[];
        }
      ).points[0];
    expect(at(project(BREST, 0, S104_AT_TOLERANCE_METRES - 10))).toMatchObject({ at: BREST });
    expect(at(undefined)).toMatchObject({ at: BREST });
    expect(at(project(BREST, 0, 3000))).toBe(
      "the S-104 answer is for a place 3000 m from the point asked"
    );
    expect(at([200, 0])).toMatch(/not \[lon, lat\]/);
    expect(at("here")).toMatch(/not \[lon, lat\]/);
  });

  test("gives no series for a source whose stated fields are not numbers of their kind", () => {
    const with_ = (fields: Record<string, unknown>) =>
      (
        parseS104Answer(
          { ...raw, sources: [{ id: "ibi", s100VerticalDatum: 23, ...fields }] },
          [BREST, [0, 0]],
          NOW
        ) as { points: unknown[] }
      ).points[0];
    expect(with_({ uncertainty: "0.8" })).toMatch(/uncertainty of source ibi that is not a length/);
    expect(with_({ uncertainty: -1 })).toMatch(/not a length/);
    expect(with_({ dataDynamicity: "2" })).toMatch(
      /dataDynamicity of source ibi that is not a code/
    );
    expect(with_({ dataDynamicity: 2.5 })).toMatch(/not a code/);
    expect(with_({ uncertainty: null, dataDynamicity: null })).toMatchObject({
      source: { id: "ibi", dataDynamicity: DYNAMICITY_FORECAST, datum: LAT }
    });
  });

  test("gives no series with two values at one time, and refuses too many times", () => {
    const p = {
      source: "ibi",
      times: ["2026-12-17T12:00:00Z", "2026-12-17T13:00:00Z", "2026-12-17T13:00:00Z"],
      heights: [1, null, 2]
    };
    const a = parseS104Answer({ ...raw, points: [p] }, [BREST], NOW) as { points: unknown[] };
    expect(a.points[0]).toMatch(/does not pair one height with each time/);
    const times = Array.from({ length: S104_MAX_TIMES + 1 }, (_, k) =>
      new Date(NOW + k * 60000).toISOString()
    );
    const many = { source: "ibi", times, heights: times.map(() => 1) };
    expect(parseS104Answer({ ...raw, points: [many] }, [BREST], NOW)).toBe(
      `the S-104 answer holds ${S104_MAX_TIMES + 1} times for one point, over ${S104_MAX_TIMES}`
    );
    const enough = { ...many, times: times.slice(1), heights: many.heights.slice(1) };
    expect(typeof parseS104Answer({ ...raw, points: [enough] }, [BREST], NOW)).toBe("object");
    const wide = Array.from({ length: 1200 }, (_, k) => new Date(NOW + k * 60000).toISOString());
    const half = (from: number): { source: string; times: string[]; heights: number[] } => ({
      source: "ibi",
      times: wide.slice(from, from + 600),
      heights: wide.slice(from, from + 600).map(() => 1)
    });
    expect(parseS104Answer({ ...raw, points: [half(0), half(600)] }, [BREST, BREST], NOW)).toBe(
      `the S-104 answer holds over ${S104_MAX_TIMES} distinct times`
    );
  });

  test("counts instants, not their spellings, and no times of a point it cannot read", () => {
    const at = (k: number): number => NOW + k * 60000;
    const zulu = Array.from({ length: 600 }, (_, k) => new Date(at(k)).toISOString());
    const offset = zulu.map((t) => t.replace("Z", "+00:00"));
    const point = (times: string[], h: number | string = 1): Record<string, unknown> => ({
      source: "ibi",
      times,
      heights: times.map(() => h)
    });
    const same = parseS104Answer(
      { ...raw, points: [point(zulu), point(offset)] },
      [BREST, BREST],
      NOW
    ) as { points: unknown[] };
    expect(same.points.every((p) => typeof p === "object")).toBe(true);
    const later = Array.from({ length: 600 }, (_, k) => new Date(at(600 + k)).toISOString());
    const one = parseS104Answer(
      { ...raw, points: [point(zulu, "deep"), point(later)] },
      [BREST, BREST],
      NOW
    ) as { points: unknown[] };
    expect(one.points[0]).toMatch(/does not pair one height with each time/);
    expect(typeof one.points[1]).toBe("object");
  });

  test("reads no time longer than a time can be", () => {
    const long = `2026-12-17T12:00:00.${"0".repeat(40)}Z`;
    const a = parseS104Answer(
      { ...raw, points: [{ source: "ibi", times: [long], heights: [1] }] },
      [BREST],
      NOW
    ) as { points: unknown[] };
    expect(a.points[0]).toMatch(/does not pair one height with each time/);
    expect(parseS104Answer({ ...raw, issued: long.repeat(1000) }, [BREST, [0, 0]], NOW)).toBe(
      "the S-104 answer's issue time is not a time"
    );
    const reader = timeReader();
    const read = Array.from({ length: 5000 }, (_, k) => reader.parse(`${long}${k}`));
    expect(read.filter((t) => t !== undefined)).toEqual([]);
    expect(reader.over).toBeUndefined();
  });

  test("keeps how far the grid node it is read at is, and refuses one beyond half the reach", () => {
    const one = (node: unknown) =>
      (
        parseS104Answer({ ...raw, points: [{ ...raw.points[0], node }] }, [BREST], NOW) as {
          points: (S104Series | string)[];
        }
      ).points[0];
    const near = project(BREST, 90, 3000);
    expect(Math.abs((one(near) as S104Series).nodeOff - 3000)).toBeLessThan(20);
    expect((one(undefined) as S104Series).nodeOff).toBe(0);
    expect(one(project(BREST, 90, S104_NODE_MAX_METRES + 100))).toMatch(
      /read at a grid node 5\d{3} m from it, over 5000 m/
    );
    expect(one([200, 0])).toMatch(/grid node that is not \[lon, lat\]/);
  });

  test("reads a datum conversion, and refuses a source whose conversion cannot be read", () => {
    const via = { toDatum: "lat", grid: "msl-lat" };
    const withVia = (v: unknown) =>
      parseS104Answer(
        { ...raw, sources: [{ ...raw.sources[0], via: v }] },
        [BREST, [0, 0]],
        NOW
      ) as { points: (S104Series | string)[] };
    expect((withVia(via).points[0] as S104Series).source.via).toEqual(via);
    expect((withVia(null).points[0] as S104Series).source).not.toHaveProperty("via");
    expect(withVia({ toDatum: "lat" }).points[0]).toMatch(
      /states a datum conversion of source ibi that cannot be read/
    );
  });

  test("is refused whole when it describes more sources than points asked", () => {
    const sources = [0, 1].map((k) => ({ id: `s${k}`, dataDynamicity: 5, s100VerticalDatum: 23 }));
    expect(parseS104Answer({ ...raw, sources, points: [raw.points[0]] }, [BREST], NOW)).toBe(
      "the S-104 answer describes 2 sources for 1 points"
    );
  });

  test("is refused whole when it states an issue time that is not a time", () => {
    expect(parseS104Answer({ ...raw, issued: "yesterday" }, [BREST, [0, 0]], NOW)).toBe(
      "the S-104 answer's issue time is not a time"
    );
    expect(parseS104Answer({ ...raw, issued: 0 }, [BREST, [0, 0]], NOW)).toMatch(/is not a time/);
    const unstated = parseS104Answer({ ...raw, issued: null }, [BREST, [0, 0]], NOW);
    expect(typeof unstated).toBe("object");
    expect(unstated).not.toHaveProperty("issued");
  });

  test("keeps a source that states no vertical datum, which then serves no level", () => {
    const a = parseS104Answer(
      { ...raw, sources: [{ id: "ibi", dataDynamicity: 5, s100VerticalDatum: null }] },
      [BREST, [0, 0]],
      NOW
    ) as { points: S104Series[] };
    const p = new S104Provider();
    p.take(a.points[0] as S104Series, { fetchedAt: NOW });
    expect(p.health(NOW)).toEqual({
      ok: false,
      message: "S-104 source ibi states no vertical datum"
    });
  });
});

describe("the S-104 level at a point", () => {
  test("is linear between the values and states its datum", () => {
    const s = provider().levelAt(BREST, NOW + 1.5 * HOUR);
    expect(s?.h).toBeCloseTo(2.15, 10);
    expect(s).toMatchObject({ source: "s104:ibi", datum: LAT });
  });

  test("has none next to a gap, outside the series or past its reach", () => {
    const p = provider(series((k) => (k === 3 ? null : 1)));
    expect(p.levelAt(BREST, NOW + 2.5 * HOUR)).toBeUndefined();
    expect(p.levelAt(BREST, NOW + 3 * HOUR)).toBeUndefined();
    expect(p.levelAt(BREST, NOW + 4 * HOUR)?.h).toBe(1);
    expect(p.levelAt(BREST, NOW + 49 * HOUR)).toBeUndefined();
    const far = project(BREST, 90, S104_REACH_METRES + 100);
    const near = project(BREST, 90, S104_REACH_METRES - 100);
    expect(p.levelAt(far, NOW)).toBeUndefined();
    expect(p.levelAt(near, NOW)?.h).toBe(1);
  });

  test("is finite between heights near the largest number, and never beyond the two", () => {
    const p = provider(series((k) => (k === 0 ? Number.MAX_VALUE : -Number.MAX_VALUE)));
    expect(p.levelAt(BREST, NOW + 0.5 * HOUR)?.h).toBeCloseTo(0);
    expect(p.levelAt(BREST, NOW - 0.5 * HOUR)?.h).toBeCloseTo(0);
    const level = provider(series(() => -0.3));
    expect(level.levelAt(BREST, NOW + 12)?.h).toBe(-0.3);
  });

  test("is served only within the reach of the grid node it is read at", () => {
    const p = provider(series(() => 1, { nodeOff: 3000 }));
    expect(p.reach()).toEqual({ centre: BREST, metres: S104_REACH_METRES - 3000 });
    expect(p.levelAt(project(BREST, 0, S104_REACH_METRES - 3100), NOW)?.h).toBe(1);
    expect(p.levelAt(project(BREST, 0, S104_REACH_METRES - 2900), NOW)).toBeUndefined();
  });

  test("adds a datum conversion's σ in quadrature, to the source's own σ or the default", () => {
    const via = { toDatum: "lat", grid: "msl-lat" };
    const own = provider(series(undefined, { uncertainty: 0.2, via }));
    expect(own.levelAt(BREST, NOW)?.sigma).toBeCloseTo(Math.hypot(0.2, S104_SIGMA.datumConversion));
    const prediction = provider(series(undefined, { dynamicity: DYNAMICITY_PREDICTION, via }));
    expect(prediction.levelAt(BREST, NOW)?.sigma).toBeCloseTo(
      Math.hypot(S104_SIGMA.prediction, S104_SIGMA.datumConversion)
    );
    expect(
      provider(series(undefined, { uncertainty: 0.2, via }), 0.5).levelAt(BREST, NOW)?.sigma
    ).toBe(0.5);
  });

  test("takes the source's own σ, else the default for its kind, never under the setting", () => {
    expect(provider().levelAt(BREST, NOW)?.sigma).toBeCloseTo(S104_SIGMA.forecast, 10);
    expect(provider().levelAt(BREST, NOW + 10 * HOUR)?.sigma).toBeCloseTo(
      S104_SIGMA.forecast + 10 * S104_SIGMA.perLeadHour,
      10
    );
    const prediction = series(undefined, { dynamicity: DYNAMICITY_PREDICTION });
    expect(provider(prediction).levelAt(BREST, NOW + 40 * HOUR)?.sigma).toBe(S104_SIGMA.prediction);
    const stated = series(undefined, { uncertainty: 0.07 });
    expect(provider(stated).levelAt(BREST, NOW)?.sigma).toBe(0.07);
    expect(provider(stated, 0.25).levelAt(BREST, NOW)?.sigma).toBe(0.25);
  });

  test("a larger least σ never gives a smaller σ (invariant 2)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 2, noNaN: true }),
        fc.double({ min: 0, max: 2, noNaN: true }),
        fc.integer({ min: -1, max: 48 }),
        (a, b, k) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const t = NOW + k * HOUR;
          const sLo = provider(series(), lo).levelAt(BREST, t)?.sigma ?? NaN;
          const sHi = provider(series(), hi).levelAt(BREST, t)?.sigma ?? NaN;
          return sHi >= sLo && sHi >= hi;
        }
      )
    );
  });

  test("is not usable before an answer, and a forecast issued too long ago is stale", () => {
    const none = new S104Provider();
    none.fail("no plugin offers tidalCurrentsS100");
    expect(none.health(NOW)).toEqual({ ok: false, message: "no plugin offers tidalCurrentsS100" });
    const old = provider(series(), 0, NOW - MAX_FORECAST_AGE_MS - HOUR);
    expect(old.health(NOW)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/37 h ago/)
    });
    const ahead = provider(series(), 0, NOW + HOUR);
    expect(ahead.health(NOW).message).toMatch(/after the system clock/);
    const prediction = series(undefined, { dynamicity: DYNAMICITY_PREDICTION });
    expect(provider(prediction, 0, NOW - 10 * MAX_FORECAST_AGE_MS).health(NOW).ok).toBe(true);
  });

  test("keeps what it held through a failed ask, saying why, until it is stale", () => {
    const p = provider();
    p.fail("S-104 request failed: no answer in 15 s");
    expect(p.health(NOW)).toEqual({
      ok: true,
      lastUpdate: NOW,
      message: "S-104 request failed: no answer in 15 s"
    });
    expect(resolveWaterLevel(p, onLat, BREST, NOW, NOW).degraded).toBeUndefined();
    const later = NOW + STALE_AFTER_MS + 60000;
    expect(resolveWaterLevel(p, onLat, BREST, later, later).degraded).toMatch(/min old/);
  });

  test("falls back, marked, when an answer refuses the point, never above its last level", () => {
    const p = provider(series((k) => (k <= 1 ? -0.2 - 0.8 * k : -1.0 + 0.1 * (k - 1))));
    const before = p.revision();
    const refusedAt = NOW + HOUR;
    p.take("no S-104 source covers the point", { fetchedAt: refusedAt });
    p.take("no S-104 source covers the point", { fetchedAt: refusedAt + HOUR });
    expect(p.health(refusedAt + HOUR)).toEqual({
      ok: false,
      lastUpdate: refusedAt,
      message: "no S-104 source covers the point"
    });
    expect(p.revision()).toBe(before + 1);
    const wl = resolveWaterLevel(p, onLat, BREST, refusedAt + HOUR, refusedAt + HOUR);
    expect(wl.degraded).toMatch(/no S-104 source covers the point/);
    expect(wl.h).toBeCloseTo(-1.0);
    expect(providerOf(p.state()).health(NOW)).toEqual(p.health(NOW));
    p.take(series(), { fetchedAt: refusedAt + 2 * HOUR });
    expect(p.health(refusedAt + 2 * HOUR).ok).toBe(true);
  });

  test("keeps as its floor the lowest level a look-ahead may have been served, a gap or not", () => {
    const gapped = (k: number): number | null => (k === 1 ? null : k === 2 ? -0.6 : -0.4);
    for (const refusal of [NOW + HOUR, NOW + 30 * 60000]) {
      const p = provider(series(gapped));
      p.take("no S-104 source covers the point", { fetchedAt: refusal });
      const wl = resolveWaterLevel(p, onLat, BREST, refusal, refusal);
      expect(wl.degraded).toMatch(/no S-104 source covers the point/);
      expect(wl.h).toBeCloseTo(-0.6);
    }
  });

  test("takes an answer with no level when it comes as a refusal, so the one held stays its floor", () => {
    const p = provider(series((k) => (k === 2 ? -0.8 : -0.2)));
    const gap = series((k) => (k >= 0 && k <= 2 ? null : 0.5));
    p.take(gap, { fetchedAt: NOW + HOUR });
    const wl = resolveWaterLevel(p, onLat, BREST, NOW + HOUR, NOW + HOUR);
    // A first answer with no level now is taken as it is: there is no floor to keep.
    const first = new S104Provider();
    first.take(gap, { fetchedAt: NOW + HOUR });
    expect([p.health(NOW + HOUR).ok, wl.degraded, wl.h, first.health(NOW + HOUR).ok]).toEqual([
      false,
      expect.stringMatching(/the S-104 answer has no level at/),
      expect.closeTo(-0.8, 10),
      true
    ]);
  });

  test("takes an answer on another datum than the charts' as a refusal over one held on theirs", () => {
    const p = provider(series((k) => (k === 2 ? -0.8 : -0.2)));
    const msl = series(() => 0.5, { datum: 3 });
    p.take(msl, { fetchedAt: NOW + HOUR }, LAT);
    const wl = resolveWaterLevel(p, onLat, BREST, NOW + HOUR, NOW + HOUR);
    // Without the charts' datum it is taken, as it is when the charts are on its own.
    const loose = provider(series());
    loose.take(msl, { fetchedAt: NOW + HOUR });
    const theirs = provider(series());
    theirs.take(msl, { fetchedAt: NOW + HOUR }, 3);
    expect([
      p.health(NOW + HOUR).ok,
      wl.degraded,
      wl.h,
      loose.health(NOW + HOUR).ok,
      theirs.health(NOW + HOUR).ok
    ]).toEqual([
      false,
      expect.stringMatching(/on VERDAT 3, the charts on VERDAT 23/),
      expect.closeTo(-0.8, 10),
      true,
      true
    ]);
  });

  test("takes an answer it would not serve as a refusal over one held, so that stays its floor", () => {
    const held = series((k) => (k === 2 ? -0.8 : -0.2));
    const old = provider(held);
    old.take(
      series(() => 0.5),
      { fetchedAt: NOW + HOUR, issued: NOW - 40 * HOUR }
    );
    const none = provider(held);
    none.take(
      series(() => 0.5, { datum: undefined }),
      { fetchedAt: NOW + HOUR }
    );
    const levels = [old, none].map((p) =>
      resolveWaterLevel(p, onLat, BREST, NOW + HOUR, NOW + HOUR)
    );
    // A first answer too old to serve is taken as it is: there is no floor to keep.
    const first = new S104Provider();
    first.take(
      series(() => 0.5),
      { fetchedAt: NOW + HOUR, issued: NOW - 40 * HOUR }
    );
    expect([levels.map((wl) => [wl.degraded, wl.h]), first.health(NOW + HOUR).message]).toEqual([
      [
        [expect.stringMatching(/forecast of ibi was issued 41 h ago/), expect.closeTo(-0.8, 10)],
        [expect.stringMatching(/source ibi states no vertical datum/), expect.closeTo(-0.8, 10)]
      ],
      expect.stringMatching(/forecast of ibi was issued 41 h ago/)
    ]);
  });

  test("keeps as its floor a level before its fetch too, one a route check may have used", () => {
    const p = provider(series((k) => (k === -1 ? -0.9 : -0.3)));
    p.take("no S-104 source covers the point", { fetchedAt: NOW + HOUR });
    const wl = resolveWaterLevel(p, onLat, BREST, NOW + HOUR, NOW + HOUR);
    expect(wl.degraded).toMatch(/no S-104 source covers the point/);
    expect(wl.h).toBeCloseTo(-0.9);
  });

  test("answers the same from its state on another thread", () => {
    const p = provider(series(), 0.12);
    const copy = providerOf(p.state());
    for (const k of [-1, 0, 5.5, 30]) {
      const t = NOW + k * HOUR;
      expect(copy.levelAt(BREST, t, "mw")).toEqual(p.levelAt(BREST, t));
    }
    expect(copy.health(NOW)).toEqual(p.health(NOW));
    expect(copy.knots?.(NOW, NOW + 2 * HOUR)).toEqual([NOW, NOW + HOUR, NOW + 2 * HOUR]);
  });
});

describe("an S-104 level and the charts' datums (decision 2026-12-17)", () => {
  test("applies to cells whose depths are on the level's own datum", () => {
    const wl = resolveWaterLevel(provider(), onLat, BREST, NOW + HOUR, NOW);
    expect(wl).toEqual({ h: 2.1, sigma: expect.any(Number), source: "s104:ibi" });
    expect(wl.degraded).toBeUndefined();
  });

  test("gives no level to cells on another datum: the fallback, naming both", () => {
    const wl = resolveWaterLevel(provider(), onMsl, BREST, NOW + HOUR, NOW);
    expect(wl.h).toBeLessThanOrEqual(0);
    expect(wl.sigma).toBe(CHART_DATUM_SIGMA);
    expect(wl.degraded).toMatch(
      /above VERDAT 23, not usable for XX5MSL01: its depths are on VERDAT 3/
    );
  });

  test("gives none where one group of cells is off the datum, or on several, or on none", () => {
    const mixed = datumUses([cell("FR5LAT01", LAT), cell("XX5MSL01", MSL)]);
    expect(resolveWaterLevel(provider(), mixed, BREST, NOW, NOW).degraded).toMatch(/VERDAT 3/);
    const areas = datumUses([cell("FR5AREA1", LAT, [MSL])]);
    expect(resolveWaterLevel(provider(), areas, BREST, NOW, NOW).degraded).toMatch(
      /more than one vertical datum/
    );
    const none = datumUses([cell("XX5NONE1")]);
    expect(resolveWaterLevel(provider(), none, BREST, NOW, NOW).degraded).toMatch(
      /states no vertical datum/
    );
    expect(resolveWaterLevel(provider(), [], BREST, NOW, NOW).degraded).toMatch(/no chart cells/);
  });

  test("over an interval takes the lowest for depth and the highest for overhead", () => {
    const p = provider(series((k) => 2 + Math.sin(k)));
    const low = lowestWaterLevel(p, onLat, BREST, NOW, NOW + 6 * HOUR, NOW);
    const high = highestWaterLevel(p, onLat, BREST, NOW, NOW + 6 * HOUR, NOW);
    const hs = [0, 1, 2, 3, 4, 5, 6].map((k) => 2 + Math.sin(k));
    expect(low.h).toBeCloseTo(Math.min(...hs), 10);
    expect(high.h).toBeCloseTo(Math.max(...hs), 10);
    expect(highestWaterLevel(p, onMsl, BREST, NOW, NOW + HOUR, NOW).degraded).toMatch(/VERDAT 3/);
  });

  test("a level on a datum no cell is on is never applied, whatever its height", () => {
    fc.assert(
      fc.property(
        fc.double({ min: -5, max: 15, noNaN: true }),
        fc.integer({ min: 1, max: 50 }).filter((d) => d !== MSL),
        (h, datum) => {
          const wl = resolveWaterLevel(
            provider(series(() => h, { datum })),
            onMsl,
            BREST,
            NOW,
            NOW
          );
          return wl.degraded !== undefined && wl.h <= 0;
        }
      )
    );
  });
});

describe("a source's own model run (signalk-tidal-currents#42)", () => {
  const run = (issued: unknown, dataDynamicity = DYNAMICITY_FORECAST) => ({
    issued: new Date(NOW - HOUR).toISOString(),
    sources: [
      { id: "ibi", dataDynamicity, s100VerticalDatum: LAT, ...(issued !== undefined && { issued }) }
    ],
    points: [
      {
        at: BREST,
        source: "ibi",
        times: [-1, 0, 48].map((k) => new Date(NOW + k * HOUR).toISOString()),
        heights: [1.9, 2, 6.8]
      }
    ]
  });
  const read = (issued: unknown, perSource: boolean, dataDynamicity = DYNAMICITY_FORECAST) =>
    parseS104Answer(run(issued, dataDynamicity), [BREST], NOW, undefined, perSource);
  const first = (a: ReturnType<typeof read>): S104Series | string =>
    typeof a === "string" ? a : (a.points[0] as S104Series | string);
  const taken = (a: ReturnType<typeof read>): S104Provider => {
    const p = new S104Provider();
    if (typeof a === "string") {
      throw new Error(a);
    }
    p.take(first(a), a);
    return p;
  };
  const RUN = new Date(NOW - 40 * HOUR).toISOString();

  test("is read only where the offer announces it", () => {
    expect(first(read(RUN, true))).toMatchObject({ source: { issued: NOW - 40 * HOUR } });
    expect((first(read(RUN, false)) as S104Series).source).not.toHaveProperty("issued");
    expect((first(read(undefined, false)) as S104Series).source).not.toHaveProperty("runUnknown");
  });

  test("marks a forecast that states none as of an unknown run, never a prediction", () => {
    expect(first(read(undefined, true))).toMatchObject({ source: { runUnknown: true } });
    expect(first(read(null, true))).toMatchObject({ source: { runUnknown: true } });
    const prediction = first(read(undefined, true, DYNAMICITY_PREDICTION)) as S104Series;
    expect(prediction.source).not.toHaveProperty("runUnknown");
  });

  test("gives no series for a source whose issue time is not a time", () => {
    expect(first(read("last night", true))).toBe(
      "the S-104 answer states an issue time of source ibi that is not a time"
    );
    expect(first(read(0, true))).toMatch(/issue time of source ibi that is not a time/);
  });

  test("makes a forecast stale by its own run, not the answer's newest file", () => {
    // The answer's own issue is an hour old; the source's run 40 h.
    expect(taken(read(undefined, false)).health(NOW).ok).toBe(true);
    expect(taken(read(RUN, true)).health(NOW)).toMatchObject({
      ok: false,
      message: "S-104 forecast of ibi was issued 40 h ago"
    });
    const fresh = new Date(NOW - 2 * HOUR).toISOString();
    expect(taken(read(fresh, true)).health(NOW).ok).toBe(true);
  });

  test("counts a forecast's lead from its own run", () => {
    const fresh = new Date(NOW - 10 * HOUR).toISOString();
    expect(taken(read(fresh, true)).levelAt(BREST, NOW)?.sigma).toBeCloseTo(
      S104_SIGMA.forecast + 10 * S104_SIGMA.perLeadHour,
      10
    );
    expect(taken(read(fresh, false)).levelAt(BREST, NOW)?.sigma).toBeCloseTo(
      S104_SIGMA.forecast + S104_SIGMA.perLeadHour,
      10
    );
  });

  test("keeps a first answer of an unknown run as a floor that only lowers the fallback", () => {
    const low = (k: number) => (k === 0 ? -0.6 : 0.4);
    const fallbackOf = (p: S104Provider) => resolveWaterLevel(p, onLat, BREST, NOW, NOW);
    const p = new S104Provider();
    p.take(series(low, {}), { fetchedAt: NOW });
    const unknownRun = {
      ...series(low, {}),
      source: { ...series().source, runUnknown: true as const }
    };
    const q = new S104Provider();
    q.take(unknownRun, { fetchedAt: NOW });
    expect(fallbackOf(q)).toMatchObject({
      h: -0.6,
      source: "fallback",
      degraded: "water level from s104: S-104 forecast of ibi states no model run"
    });
    const high = {
      ...unknownRun,
      values: unknownRun.values.map(([t]): [number, number] => [t, 1.5])
    };
    const r = new S104Provider();
    r.take(high, { fetchedAt: NOW });
    expect(fallbackOf(r)).toMatchObject({ h: 0, source: "fallback" });
    // A later answer it serves takes its place.
    q.take(series(), { fetchedAt: NOW });
    expect(fallbackOf(q).degraded).toBeUndefined();
    expect(fallbackOf(p).degraded).toBeUndefined();
  });

  test("serves no forecast of an unknown run, and takes one as a refusal over a level held", () => {
    expect(taken(read(undefined, true)).health(NOW)).toEqual({
      ok: false,
      lastUpdate: NOW,
      message: "S-104 forecast of ibi states no model run"
    });
    expect(taken(read(undefined, true, DYNAMICITY_PREDICTION)).health(NOW).ok).toBe(true);
    const p = taken(read(new Date(NOW - 2 * HOUR).toISOString(), true));
    const unknown = read(undefined, true);
    if (typeof unknown === "string") {
      throw new Error(unknown);
    }
    p.take(first(unknown), unknown);
    expect(p.health(NOW)).toMatchObject({
      ok: false,
      message: "S-104 forecast of ibi states no model run"
    });
    expect(p.state().held?.issued).toBe(NOW - 2 * HOUR);
  });
});
