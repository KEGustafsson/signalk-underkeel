import type { SuppressionContext, Zone } from "../../src/engine/mooring";
import { suppress } from "../../src/engine/mooring";
import { Hysteresis } from "../../src/engine/hysteresis";
import type { FootprintResult, LookaheadResult } from "../../src/engine/lookahead";
import { DEFAULT_LOOKAHEAD } from "../../src/engine/lookahead";
import { uncertainPosition } from "../../src/engine/verdict";
import type { LonLat } from "../../src/foundation/geo";

const box = (w: number, s: number, e: number, n: number): LonLat[] => [
  [w, s],
  [e, s],
  [e, n],
  [w, n]
];

function fp(t: number, ring: LonLat[], risk: number, mean = 1): FootprintResult {
  return {
    t,
    center: ring[0] as LonLat,
    ring,
    buffer: 10,
    charted: 3,
    mean,
    sigma: 0.5,
    risk,
    uncovered: false,
    flags: 0,
    sigmaP: 2.5
  };
}

const LEVEL = { h: 0.2, sigma: 0.05, source: "manual" };

function result(state: LookaheadResult["state"], fps: FootprintResult[]): LookaheadResult {
  return {
    state,
    reason: "shoal ahead in 40 s",
    clearance: 1,
    clearanceSigma: 0.5,
    risk: Math.max(...fps.map((f) => f.risk)),
    timeToShoal: 40,
    escapeHeading: 0.3,
    horizon: 60,
    footprints: fps,
    threshold: 2.5,
    waterLevel: LEVEL
  };
}

const HOME = box(22.0, 60.0, 22.01, 60.005);
const berth = (polygon: LonLat[], holes: LonLat[][] = []): Zone => ({
  name: "home berth",
  polygon,
  holes
});
const WARN = result("warn", [
  fp(0, box(22.001, 60.002, 22.0012, 60.0021), 0),
  fp(30, box(22.004, 60.002, 22.0042, 60.0021), 0.08),
  fp(60, box(22.02, 60.002, 22.0202, 60.0021), 0)
]);

function ctx(over: Partial<SuppressionContext> = {}): SuppressionContext {
  return {
    zones: [berth(HOME)],
    thresholds: DEFAULT_LOOKAHEAD.thresholds,
    certainWithin: DEFAULT_LOOKAHEAD.certainWithin,
    moored: undefined,
    depth: Infinity,
    ...over
  };
}

describe("mooring zones", () => {
  test("a warn whose risky footprints lie in a zone becomes an alert that names it", () => {
    expect(suppress(WARN, ctx())).toMatchObject({
      state: "alert",
      reason: "in mooring zone home berth: shoal ahead in 40 s"
    });
    expect(suppress(WARN, ctx({ zones: [] })).state).toBe("warn");
    expect(suppress(WARN, ctx({ zones: [berth(box(22.0, 60.0, 22.003, 60.005))] })).state).toBe(
      "warn"
    );
  });

  test("no warn or alarm is suppressed while the position buffer is capped", () => {
    // The rings lie in the zone, but the vessel may be well outside it.
    // The chart alone gives alert; the capped buffer raises it to warn.
    const chart = { state: "alert" as const, reason: "shoal risk ahead in 30 s", tts: null };
    const raised = uncertainPosition(chart, 150, "HDOP 12");
    // A warn the chart gave passes through uncertainPosition with the chart's reason.
    const fromChart = uncertainPosition({ state: "warn", reason: WARN.reason, tts: 40 }, 150);
    const cases: LookaheadResult[] = [
      { ...WARN, state: raised.state, reason: raised.reason, capped: true },
      { ...WARN, state: fromChart.state, reason: fromChart.reason, capped: true },
      { ...WARN, state: "alarm", capped: true }
    ];
    for (const capped of cases) {
      expect(suppress(capped, ctx())).toEqual(capped);
    }
    // The same chart warn with the buffer uncapped is covered.
    expect(suppress({ ...WARN, capped: false }, ctx()).state).toBe("alert");
  });

  test("a held chart alarm on a capped tick is not suppressed", () => {
    // Hysteresis holds an alarm's reason while a capped tick lowers the raw state to warn;
    // the published reason is then the chart's, and only the tick's flag says it was capped.
    const hysteresis = new Hysteresis(DEFAULT_LOOKAHEAD);
    const alarm = { ...WARN, state: "alarm" as const, reason: "shoal ahead in 20 s" };
    hysteresis.next(alarm);
    const raised = uncertainPosition({ state: "alert", reason: "shoal risk", tts: null }, 150);
    const held = hysteresis.next({
      ...WARN,
      state: raised.state,
      reason: raised.reason,
      capped: true
    });
    expect(held).toMatchObject({ state: "alarm", reason: alarm.reason, capped: true });
    expect(suppress(held, ctx())).toEqual(held);
  });

  test("normal and alert pass unchanged, and nothing becomes normal", () => {
    for (const state of ["normal", "alert", "unknown", "off"] as const) {
      expect(suppress({ ...WARN, state }, ctx()).state).toBe(state);
    }
  });

  test("a footprint edge that leaves a concave zone between its vertices is not covered", () => {
    // A U-shaped zone open to the north; the footprint's ends sit in both arms.
    const u: LonLat[] = [
      [22.0, 60.0],
      [22.01, 60.0],
      [22.01, 60.005],
      [22.006, 60.005],
      [22.006, 60.001],
      [22.004, 60.001],
      [22.004, 60.005],
      [22.0, 60.005]
    ];
    const across = result("warn", [fp(30, box(22.003, 60.002, 22.007, 60.0021), 0.08)]);
    expect(suppress(across, ctx({ zones: [berth(u)] })).state).toBe("warn");
    const inArm = result("warn", [fp(30, box(22.001, 60.002, 22.003, 60.0021), 0.08)]);
    expect(suppress(inArm, ctx({ zones: [berth(u)] })).state).toBe("alert");
  });

  test("a pocket reached only through vertices on a footprint edge is not covered", () => {
    // In thousandths of a degree from 22 E, 60 N: a zone whose notch walls end at
    // vertices lying exactly on the footprint's north edge, so no edge crosses a wall.
    const at = (x: number, y: number): LonLat => [22 + x / 1000, 60 + y / 1000];
    const notched = [
      at(0, -2),
      at(8, -2),
      at(8, 2),
      at(4.11, 2),
      at(4.11, 0),
      at(4.6, -1),
      at(3.5, -1),
      at(4.01, 0),
      at(4.01, 2),
      at(0, 2)
    ];
    const ring = [at(0.5, 0), at(7.5, 0), at(7.5, -1.5), at(0.5, -1.5)];
    const r = result("warn", [fp(30, ring, 0.08)]);
    expect(suppress(r, ctx({ zones: [berth(notched)] })).state).toBe("warn");
    // The same footprint in a zone without the notch is covered, its edge on the boundary.
    const plain = [at(0, -2), at(8, -2), at(8, 0), at(0, 0)];
    expect(suppress(r, ctx({ zones: [berth(plain)] })).state).toBe("alert");
  });

  test("a zone does not count for a boat said to be under way; where nothing says so it does", () => {
    const state = (moored?: boolean) => suppress(WARN, ctx({ moored })).state;
    expect([state(true), state(false), state(undefined)]).toEqual(["alert", "warn", "alert"]);
  });

  test("a zone does not lower a likely shoal the sounder confirms", () => {
    // The result needs 2.5 m at a level of 0.2 m.
    const state = (depth: number) => suppress(WARN, ctx({ moored: true, depth })).state;
    expect([state(2.8), state(2.6)]).toEqual(["alert", "warn"]);
  });

  describe("at a berth charted as land", () => {
    const HULL = box(22.001, 60.002, 22.0012, 60.0021);
    const ASHORE = result("alarm", [fp(0, HULL, 1, -Infinity)]);
    const there = { moored: true };

    test("a boat moored in its zone is alert, and the reason says whether the depth is known", () => {
      const reason = (over: Partial<SuppressionContext>) => suppress(ASHORE, ctx(over));
      expect(reason(there)).toMatchObject({
        state: "alert",
        reason: "in mooring zone home berth, depth not measured: shoal ahead in 40 s"
      });
      // The result needs 2.5 m at a level of 0.2 m.
      expect(reason({ ...there, depth: 2.8 })).toMatchObject({
        state: "alert",
        reason: "in mooring zone home berth, afloat by the sounder: shoal ahead in 40 s"
      });
    });

    test.each<[string, Partial<SuppressionContext>, LookaheadResult]>([
      ["no zone is marked there", { ...there, zones: [] }, ASHORE],
      ["the boat is under way", { ...there, moored: false }, ASHORE],
      ["nothing says it is moored", { ...there, moored: undefined }, ASHORE],
      ["the sounder shows too little water", { ...there, depth: 2.6 }, ASHORE],
      ["the position is not to be trusted", there, { ...ASHORE, capped: true }],
      [
        "part of the risk is outside the zone",
        there,
        result("alarm", [fp(0, HULL, 1, -Infinity), fp(20, box(22.02, 60, 22.021, 60.001), 1, -1)])
      ]
    ])("it stays an alarm when %s", (_what, over, r) => {
      expect(suppress(r, ctx(over)).state).toBe("alarm");
    });
  });

  test("a grounding certain outside the zone keeps the alarm, however high the alert level", () => {
    const ashore = fp(0, box(22.001, 60.002, 22.0012, 60.0021), 1, -Infinity);
    const outside = fp(20, box(22.02, 60, 22.021, 60.001), 0.54, -0.1);
    const thresholds = { alert: 0.8, warn: 0.9, alarm: 0.95 };
    const state = (...fps: FootprintResult[]) =>
      suppress(result("alarm", fps), ctx({ moored: true, thresholds })).state;
    expect([state(ashore), state(ashore, outside)]).toEqual(["alert", "alarm"]);
  });

  test("a footprint touching a hole cut out of a mooring zone is outside the zone", () => {
    // The risky footprint is box(22.004, 60.002, 22.0042, 60.0021).
    const state = (hole: LonLat[]) => suppress(WARN, ctx({ zones: [berth(HOME, [hole])] })).state;
    // The footprint inside the hole, the hole inside the footprint, the two crossing, the same.
    expect(state(box(22.003, 60.001, 22.005, 60.003))).toBe("warn");
    expect(state(box(22.0041, 60.00202, 22.0042, 60.00205))).toBe("warn");
    expect(state(box(22.0041, 60.0015, 22.0045, 60.0025))).toBe("warn");
    expect(state(box(22.004, 60.002, 22.0042, 60.0021))).toBe("warn");
    // A hole elsewhere, or only sharing the footprint's edge, leaves it in the zone.
    expect(state(box(22.008, 60.001, 22.009, 60.002))).toBe("alert");
    expect(state(box(22.0042, 60.002, 22.005, 60.0021))).toBe("alert");
  });
});
