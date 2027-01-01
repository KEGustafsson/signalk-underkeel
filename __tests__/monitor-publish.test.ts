import type { Delta } from "@signalk/server-api";
import { parseConfig } from "../src/config";
import { SLOW_TICK_MS } from "../src/escape-search";
import type { Clock } from "../src/clock";
import { Monitor } from "../src/monitor";
import {
  KEEP_ALIVE_MS,
  LIVENESS_KEEP_ALIVE_MS,
  STATUS_REFRESH_MS,
  StatusReporter,
  statusReason,
  ValuePublisher
} from "../src/tick-publisher";
import { NOTIFY_REFRESH_MS } from "../src/engine/notify";
import { BUILDING_REASON, LOADING_REASON, WFS_WAITING_REASON } from "../src/index-loader";
import type { ChartIndex } from "../src/spatial/chart-index";
import { fixtureIndex, LAND, M_PER_DEG_LON, ROCK } from "./helpers/fixture-index";
import { lastValue, navDelta, T0, values } from "./helpers/plugin-harness";

/**
 * What a tick publishes: values on change with a keep-alive, the status on
 * change, the look-ahead notification at once on a state or reason change
 * and its countdown at most every NOTIFY_REFRESH_MS, and the escape search
 * after the tick, skipped after a slow one.
 */

const NOTIFICATION = "notifications.navigation.underKeel";

interface Rig {
  monitor: Monitor;
  deltas: Partial<Delta>[];
  statuses: string[];
  errors: string[];
  /** Advances the clock by a second and ticks. */
  tick(nav?: Delta): void;
  /** Deferred callbacks, run by `flush`. */
  deferred: (() => void)[];
  flush(): void;
  /** Milliseconds each vessel lookup takes, to make a tick slow. */
  lookupMs: number;
  /** Wall time less monotonic time, ms: set it to step the system clock. */
  skew: number;
}

/** `index` null starts the monitor without one. */
function rig(
  defer: boolean,
  index: ChartIndex | null = fixtureIndex(),
  reason?: string,
  waterLevel: object = { source: "manual", height: 0 }
): Rig {
  let now = T0;
  const deltas: Partial<Delta>[] = [];
  const statuses: string[] = [];
  const errors: string[] = [];
  const deferred: (() => void)[] = [];
  const r = { lookupMs: 0, skew: 0 } as Rig;
  const app = {
    handleMessage: (_id: string, d: Partial<Delta>) => deltas.push(d),
    setPluginStatus: (m: string) => statuses.push(m),
    setPluginError: (m: string) => errors.push(m),
    error: () => undefined,
    subscriptionmanager: { subscribe: () => undefined },
    getSelfPath: (p: string) => {
      now += r.lookupMs;
      return p === "design.draft" ? { value: { maximum: 3.2 } } : undefined;
    }
  };
  const clock: Clock = {
    now: () => now + r.skew,
    monotonic: () => now,
    setInterval: () => 1,
    clearInterval: () => undefined,
    ...(defer
      ? {
          defer: (fn: () => void) => deferred.push(fn) && fn,
          cancel: (fn: unknown) => deferred.splice(deferred.indexOf(fn as () => void), 1)
        }
      : {})
  };
  const config = parseConfig({ waterLevel });
  const monitor = new Monitor(
    app as never,
    "signalk-underkeel",
    config,
    index ?? undefined,
    reason,
    clock
  );
  monitor.start();
  return Object.assign(r, {
    monitor,
    deltas,
    statuses,
    errors,
    deferred,
    tick(nav?: Delta) {
      now += 1000;
      if (nav) {
        monitor.onDelta(nav);
      }
      monitor.tick();
    },
    flush() {
      deferred.splice(0).forEach((fn) => fn());
    }
  });
}

const sent = (deltas: Partial<Delta>[], path: string) =>
  values(deltas).filter((v) => v.path === path).length;

/** Heading east at 3 m/s, `seconds` of travel west of the rock, at `at`. */
const approach = (seconds: number, at: number) =>
  navDelta(ROCK[0] - (3 * seconds) / M_PER_DEG_LON, ROCK[1], 3, at);

describe("tick publishing", () => {
  test("unchanged values wait for the keep-alive; state and envelope rev for a shorter one", () => {
    const r = rig(false);
    const still = navDelta(22.003, 60.0125, 0, T0);
    r.deltas.length = 0;
    const ticks = KEEP_ALIVE_MS / 1000 + 5;
    for (let i = 0; i < ticks; i++) {
      r.tick({ ...still, updates: still.updates.map((u) => ({ ...u, timestamp: undefined })) });
    }
    const liveness = Math.floor(ticks / (LIVENESS_KEEP_ALIVE_MS / 1000));
    expect(sent(r.deltas, "navigation.underKeel.state")).toBe(liveness);
    expect(sent(r.deltas, "navigation.underKeel.envelopeRev")).toBe(liveness);
    // Once when it first changes, then at the keep-alive; the level was sent at start.
    expect(sent(r.deltas, "navigation.underKeel.clearance")).toBe(2);
    expect(sent(r.deltas, "navigation.underKeel.waterLevel")).toBe(1);
  });

  test("at the dock the state and rev go out every 5 s, never with a longer gap", () => {
    const r = rig(false);
    const still = navDelta(22.003, 60.0125, 0, T0);
    const sentAt: Record<string, number[]> = { state: [], rev: [] };
    for (let i = 0; i < 240; i++) {
      r.deltas.length = 0;
      r.tick({ ...still, updates: still.updates.map((u) => ({ ...u, timestamp: undefined })) });
      if (sent(r.deltas, "navigation.underKeel.state") > 0) {
        sentAt.state?.push(i);
      }
      if (sent(r.deltas, "navigation.underKeel.envelopeRev") > 0) {
        sentAt.rev?.push(i);
      }
    }
    const step = LIVENESS_KEEP_ALIVE_MS / 1000;
    for (const at of Object.values(sentAt)) {
      expect(at.length).toBe(240 / step);
      expect(Math.max(...at.slice(1).map((t, i) => t - (at[i] ?? 0)))).toBe(step);
    }
  });

  test("a new state goes out on the tick it changes, between keep-alives", () => {
    const r = rig(false);
    const published: { state: string; sent: unknown }[] = [];
    let previous = r.monitor.last.state;
    for (let t = 150; t > 25; t--) {
      r.deltas.length = 0;
      r.tick(approach(t, T0 + (151 - t) * 1000));
      const state = r.monitor.last.state;
      if (state !== previous) {
        const v = values(r.deltas).find((x) => x.path === "navigation.underKeel.state");
        published.push({ state, sent: v?.value });
      }
      previous = state;
    }
    expect(published.length).toBeGreaterThanOrEqual(2);
    expect(published.filter((p) => p.sent !== p.state)).toEqual([]);
  });

  test("a boat moored in its zone on charted land is seen, not heard, until something changes", () => {
    const r = rig(false);
    const [x, y] = LAND;
    const d = 0.0005;
    const polygon: [number, number][] = [
      [x - d, y - d],
      [x + d, y - d],
      [x + d, y + d],
      [x - d, y + d]
    ];
    const heard = (
      state: string,
      depth: number | null = null,
      sog = 0,
      belowSurface: number | null = null
    ): unknown => {
      const nav = navDelta(x, y, sog, 0);
      const values = [
        ...(nav.updates[0]?.values ?? []),
        { path: "navigation.state", value: state },
        { path: "environment.depth.belowSurface", value: belowSurface },
        { path: "environment.depth.belowTransducer", value: depth }
      ];
      r.tick({ ...nav, updates: [{ values }] } as never);
      const n = lastValue(r.deltas, NOTIFICATION) as { state: string; method: string[] };
      return [n.state, ...n.method];
    };
    const alarm = ["alarm", "visual", "sound"];
    expect(heard("moored")).toEqual(alarm);
    r.monitor.setZones([{ name: "home berth", polygon, holes: [] }]);
    expect(heard("moored")).toEqual(["alert", "visual"]);
    expect(r.monitor.last.reason).toMatch(/^in silent area home berth, depth not measured:/);
    // The harness boat draws 3.2 m.
    expect(heard("moored", 4)).toEqual(["alert", "visual"]);
    expect(heard("moored", 3)).toEqual(alarm);
    // The depth below the surface is the water there is; below the transducer there is less.
    expect(heard("moored", 4, 0, 3)).toEqual(alarm);
    expect(heard("moored", 3, 0, 4)).toEqual(["alert", "visual"]);
    // A path the sounder leaves empty does not take back what it says on the other.
    expect(heard("moored", null, 0, 3)).toEqual(alarm);
    expect(heard("moored", 0)).toEqual(["alert", "visual"]);
    expect(heard("motoring")).toEqual(alarm);
    expect(heard("moored", null, 1)).toEqual(alarm);
  });

  describe("when the look-ahead can no longer check the chart", () => {
    const notice = (r: Rig) =>
      lastValue(r.deltas, NOTIFICATION) as { state: string; method: string[]; message: string };
    const lose = (r: Rig) => Array.from({ length: 12 }, () => r.tick());
    const alarmed = (): Rig => {
      const r = rig(false);
      [42, 41, 40].forEach((s, i) => r.tick(approach(s, T0 + (i + 1) * 1000)));
      expect(notice(r)).toMatchObject({ state: "alarm", method: ["visual", "sound"] });
      return r;
    };

    test("an alarm sounds on while the position is lost, until a fix shows clear water", () => {
      const r = alarmed();
      lose(r);
      expect(r.monitor.last).toMatchObject({ state: "unknown", reason: "position stale" });
      expect(notice(r)).toMatchObject({
        state: "alarm",
        method: ["visual", "sound"],
        message: expect.stringMatching(
          /^UKC monitoring degraded: position stale; last alarm: shoal/
        ) as string
      });
      const clear = navDelta(22.003, 60.0125, 0, T0);
      const now = { updates: clear.updates.map((u) => ({ ...u, timestamp: undefined })) };
      Array.from({ length: 6 }, () => r.tick({ ...clear, ...now }));
      expect(notice(r)).toMatchObject({ state: "normal", method: [] });
      lose(r);
      expect(notice(r)).toMatchObject({ state: "alert", method: ["visual"] });
    });

    /** Ticks on the values given, by path; true when the notification sounds. */
    const heard = (r: Rig, values: Record<string, unknown>): boolean => {
      const said = Object.entries(values).map(([path, value]) => ({ path, value }));
      r.tick({ updates: [{ values: said }] } as never);
      return notice(r).method.includes("sound");
    };
    /** A boat, 3.2 m deep, moored on charted land in its silent area. */
    const berthed = (waterLevel?: object): Rig => {
      const r = rig(false, fixtureIndex(), undefined, waterLevel);
      const [longitude, latitude] = LAND;
      const d = 0.0005;
      const polygon: [number, number][] = [
        [longitude - d, latitude - d],
        [longitude + d, latitude - d],
        [longitude + d, latitude + d],
        [longitude - d, latitude + d]
      ];
      r.monitor.setZones([{ name: "home berth", polygon, holes: [] }]);
      const moored = {
        "navigation.position": { latitude, longitude },
        "navigation.state": "moored"
      };
      expect(heard(r, moored)).toBe(false);
      return r;
    };

    test("a boat lying in its silent area stays silent", () => {
      const r = berthed();
      lose(r);
      expect(r.monitor.last.state).toBe("unknown");
      expect(notice(r)).toMatchObject({ state: "alert", method: ["visual"] });
      // What brings the alarm back does so without a position too.
      expect(heard(r, { "environment.depth.belowTransducer": 3 })).toBe(true);
      expect(heard(r, { "environment.depth.belowTransducer": 4 })).toBe(false);
      expect(heard(r, { "navigation.state": "motoring" })).toBe(true);
      expect(heard(r, { "navigation.state": "moored" })).toBe(false);
      r.monitor.setZones([]);
      expect(heard(r, {})).toBe(true);
    });

    test("a falling tide makes no shallow sounding pass for enough water", () => {
      const r = berthed({ source: "signalk-tide" });
      const depth = { "environment.depth.belowTransducer": 3 };
      const [longitude, latitude] = LAND;
      const fix = { "navigation.position": { latitude, longitude } };
      expect(heard(r, { "environment.tide.heightNow": 1, ...depth, ...fix })).toBe(true);
      lose(r);
      expect(heard(r, { "environment.tide.heightNow": 0, ...depth })).toBe(true);
    });

    test("a deleted area brings the alarm back while each tick fails, too", () => {
      const r = berthed();
      r.monitor.vessel = () => {
        throw new Error("boom");
      };
      expect(heard(r, {})).toBe(false);
      r.monitor.setZones([]);
      expect(heard(r, {})).toBe(true);
      expect(r.monitor.last).toMatchObject({ state: "unknown", reason: "internal error: boom" });
    });

    test("an alarm ends for a boat stopped short of the shoal whose GPS then sends no course", () => {
      const r = alarmed();
      // 120 m short of the rock, where the last approach left it: clear where the boat lies.
      const at = { latitude: ROCK[1], longitude: ROCK[0] - 120 / M_PER_DEG_LON };
      const fix = { path: "navigation.position", value: at };
      const tick = () => r.tick({ updates: [{ values: [fix] }] } as never);
      Array.from({ length: 5 }, tick);
      expect(notice(r)).toMatchObject({ state: "alarm", method: ["visual", "sound"] });
      Array.from({ length: 7 }, tick);
      expect(r.monitor.last).toMatchObject({
        state: "unknown",
        reason: "course or speed stale: only the current position is checked"
      });
      expect(notice(r)).toMatchObject({ state: "alert", method: ["visual"] });
    });
  });

  test("each value's keep-alive counts from when that value was last sent", () => {
    const out: Partial<Delta>[] = [];
    const p = new ValuePublisher({ handleMessage: (_id, d) => out.push(d) }, "p");
    p.send(
      [
        { path: "a", value: 1 },
        { path: "b", value: 1 }
      ],
      0
    );
    p.send([{ path: "a", value: 2 }], 5_000);
    p.send(
      [
        { path: "a", value: 2 },
        { path: "b", value: 1 }
      ],
      KEEP_ALIVE_MS
    );
    expect(values(out).map((v) => v.path)).toEqual(["a", "b", "a", "b"]);
  });

  test("a changed value is sent on the tick it changes", () => {
    const r = rig(false);
    r.tick(approach(170, T0 + 1000));
    r.deltas.length = 0;
    // Three seconds closer: time to shoal moves one 3 s step.
    r.tick(approach(167, T0 + 2000));
    expect(sent(r.deltas, "navigation.underKeel.timeToShoal")).toBe(1);
  });

  test("the plugin status is set only when its text changes", () => {
    const r = rig(false);
    const still = () => {
      const d = navDelta(22.003, 60.0125, 0, 0);
      return { ...d, updates: d.updates.map((u) => ({ ...u, timestamp: undefined })) };
    };
    for (let i = 0; i < 5; i++) {
      r.tick(still());
    }
    expect(r.statuses.filter((s) => s === r.statuses.at(-1))).toHaveLength(1);
    r.tick(approach(40, T0 + 6000));
    r.tick(approach(39, T0 + 7000));
    expect(r.statuses.at(-1)).toMatch(/^Monitoring: (warn|alarm)/);
  });

  test("the status carries no countdown: through the warn zone it changes with the state", () => {
    const r = rig(false);
    const states: string[] = [];
    r.statuses.length = 0;
    for (let t = 150; t > 25; t--) {
      r.tick(approach(t, T0 + (151 - t) * 1000));
      if (states.at(-1) !== r.monitor.last.state) {
        states.push(r.monitor.last.state);
      }
    }
    expect(states).toEqual(expect.arrayContaining(["warn", "alarm"]));
    // One status per state entered, at most: the seconds to shoal no longer change it.
    expect(r.statuses.length).toBeLessThanOrEqual(states.length);
    expect(r.statuses.filter((s) => / in \d+ s/.test(s))).toEqual([]);
    expect(r.statuses).toContain("Monitoring: warn — shoal ahead");
    // /status keeps the countdown.
    expect(r.monitor.last.reason).toMatch(/ in \d+ s|under the vessel/);
  });

  test("statusReason drops only the countdown", () => {
    expect(statusReason("shoal ahead in 42 s")).toBe("shoal ahead");
    expect(statusReason("no chart coverage ahead in 7 s")).toBe("no chart coverage ahead");
    expect(statusReason("HDOP 6.0; shoal risk ahead in 90 s")).toBe("HDOP 6.0; shoal risk ahead");
    expect(statusReason("shoal under the vessel")).toBe("shoal under the vessel");
  });

  test("a status whose numbers drift is set again at most every 30 s; new words at once", () => {
    const set: string[] = [];
    const errors: string[] = [];
    const s = new StatusReporter({
      setPluginStatus: (m) => set.push(m),
      setPluginError: (m) => errors.push(m)
    });
    for (let i = 0; i < 60; i++) {
      s.status(`Monitoring: warn — HDOP ${(6 + i / 10).toFixed(1)}`, i * 1000);
    }
    expect(set.length).toBe(Math.ceil(60_000 / STATUS_REFRESH_MS));
    s.status("Monitoring: alarm — HDOP 9.9", 60_500);
    expect(set.at(-1)).toBe("Monitoring: alarm — HDOP 9.9");
    // An error after a status, and the same error again, is set once.
    s.error("cannot read index", 61_000);
    s.error("cannot read index", 62_000);
    expect(errors).toEqual(["cannot read index"]);
  });

  test("the countdown is refreshed at most every 30 s; a new state goes out at once", () => {
    const r = rig(false);
    // From 140 s out the rock is a warn whose countdown drops every tick.
    let t = 140;
    r.tick(approach(t, T0 + 1000));
    r.tick(approach(--t, T0 + 2000));
    const states = () =>
      values(r.deltas)
        .filter((v) => v.path === NOTIFICATION)
        .map((v) => (v.value as { state: string }).state);
    const before = states().length;
    const warnTicks = 25;
    for (let i = 0; i < warnTicks; i++) {
      r.tick(approach(--t, T0 + 3000 + i * 1000));
    }
    expect(r.monitor.last.state).toBe("warn");
    expect(states().length - before).toBeLessThanOrEqual(
      Math.ceil((warnTicks * 1000) / NOTIFY_REFRESH_MS)
    );
    // Close in until alarm is published: its notification goes out on that same tick.
    for (let i = 0; i < 60 && r.monitor.last.state !== "alarm"; i++) {
      r.tick(approach(--t, T0 + 30_000 + i * 1000));
    }
    expect(r.monitor.last.state).toBe("alarm");
    expect(states().at(-1)).toBe("alarm");
  });
});

test("a position-integrity warning whose numbers drift is refreshed at most every 30 s", () => {
  const r = rig(false);
  const still = (at: number, hdop: number): Delta => {
    const d = navDelta(22.003, 60.0125, 0, at);
    for (const u of d.updates) {
      u.values.push({ path: "navigation.gnss.horizontalDilution" as never, value: hdop });
    }
    return d;
  };
  const ticks = 20;
  for (let i = 0; i < ticks; i++) {
    r.tick(still(T0 + (i + 1) * 1000, 6 + i / 10));
  }
  const warns = values(r.deltas).filter(
    (v) =>
      v.path === "notifications.navigation.positionIntegrity" &&
      (v.value as { state: string }).state === "warn"
  );
  expect(warns[0]?.value).toMatchObject({ message: expect.stringMatching(/HDOP 6\.0/) });
  expect(warns.length).toBeLessThanOrEqual(Math.ceil((ticks * 1000) / NOTIFY_REFRESH_MS));
});

describe("wave height", () => {
  test("queries take a stale wave height as missing, as the look-ahead does", () => {
    const r = rig(false);
    r.tick({
      context: "vessels.self",
      updates: [
        {
          timestamp: new Date(T0 + 1000).toISOString(),
          values: [{ path: "environment.water.waves.significantHeight", value: 1.2 }]
        }
      ]
    } as unknown as Delta);
    expect(r.monitor.waveHeight()).toBe(1.2);
    for (let i = 0; i < 11; i++) {
      r.tick();
    }
    expect(r.monitor.waveHeight()).toBeUndefined();
  });
});

describe("clock", () => {
  const datetime = (iso: number) =>
    ({
      updates: [{ values: [{ path: "navigation.datetime", value: new Date(iso).toISOString() }] }]
    }) as unknown as Delta;
  const tide = (h: number, at: number) =>
    ({
      updates: [
        {
          timestamp: new Date(at).toISOString(),
          values: [{ path: "environment.tide.heightNow", value: h }]
        }
      ]
    }) as unknown as Delta;
  const state = (r: Rig) => lastValue(r.deltas, "navigation.underKeel.state");

  test("after the clock steps back, a fix dated ahead of it is stale and the keep-alive goes on", () => {
    const r = rig(false);
    r.tick(navDelta(22.003, 60.0125, 0, T0 + 1000));
    expect(state(r)).toBe("normal");
    // GNSS or NTP sets the clock back an hour; no new fix arrives.
    r.skew = -3600_000;
    r.tick();
    expect(state(r)).toBe("unknown");
    expect(r.monitor.fresh().heading).toBeUndefined();
    // Unchanged, the state still goes out at its keep-alive.
    r.deltas.length = 0;
    for (let i = 0; i < LIVENESS_KEEP_ALIVE_MS / 1000; i++) {
      r.tick();
    }
    expect(sent(r.deltas, "navigation.underKeel.state")).toBe(1);
  });

  test("a tide level is held back while the system clock is over 60 s off GNSS time", () => {
    const r = rig(false, fixtureIndex(), undefined, { source: "signalk-tide" });
    const level = () => {
      const l = r.monitor.waterLevel();
      return [l.h, l.degraded];
    };
    r.tick(tide(0.4, T0 + 1000));
    expect(level()).toEqual([0.4, undefined]);
    // GNSS time 61 s behind the system clock: one delivery is not yet a live receiver.
    r.tick(datetime(T0 + 2000 - 61_000));
    expect(level()).toEqual([0.4, undefined]);
    r.tick(datetime(T0 + 3000 - 61_000));
    expect(r.monitor.waterLevel().degraded).toBe(
      "water level from signalk-tide: system clock 61 s ahead of GNSS time (navigation.datetime)"
    );
    // The clock set to GNSS time passes at once, with no new navigation.datetime.
    r.skew = -61_000;
    r.tick(tide(0.4, T0 + 4000 - 61_000));
    expect(level()).toEqual([0.4, undefined]);
    // Within 60 s it is no reason.
    r.skew = -2000;
    r.tick();
    expect(r.monitor.waterLevel().degraded).toBeUndefined();
  });

  /** `navigation.datetime` of `t`, stamped by its source with `t` as well. */
  const stamped = (t: number) =>
    ({
      updates: [
        {
          timestamp: new Date(t).toISOString(),
          values: [{ path: "navigation.datetime", value: new Date(t).toISOString() }]
        }
      ]
    }) as unknown as Delta;

  test("a system clock 10 min ahead of a live receiver holds the tide level back", () => {
    const r = rig(false, fixtureIndex(), undefined, { source: "signalk-tide" });
    r.skew = 600_000;
    r.tick(tide(0.4, T0 + 1000 + 600_000));
    // The receiver stamps its updates with GNSS time, 10 min before the system clock.
    r.tick(stamped(T0 + 2000));
    r.tick(stamped(T0 + 3000));
    expect(r.monitor.waterLevel().degraded).toBe(
      "water level from signalk-tide: system clock 600 s ahead of GNSS time (navigation.datetime)"
    );
  });

  test("a navigation.datetime replayed from a receiver that stopped is no clock fault", () => {
    const r = rig(false, fixtureIndex(), undefined, { source: "signalk-tide" });
    r.tick(tide(0.4, T0 + 1000));
    // The server's last value, from two minutes ago, replayed on subscribe, and again later.
    const old = T0 - 120_000;
    r.tick(stamped(old));
    expect(r.monitor.waterLevel().degraded).toBeUndefined();
    r.tick(stamped(old));
    expect(r.monitor.waterLevel().degraded).toBeUndefined();
  });

  test("a live receiver after a replayed value gives GNSS time", () => {
    const r = rig(false, fixtureIndex(), undefined, { source: "signalk-tide" });
    r.tick(tide(0.4, T0 + 1000));
    r.tick(stamped(T0 - 120_000));
    // The receiver comes back; the system clock is right.
    r.tick(stamped(T0 + 3000));
    r.tick(stamped(T0 + 4000));
    expect(r.monitor.waterLevel().degraded).toBeUndefined();
    // GNSS time is the live receiver's: a clock stepped 90 s ahead of it is off.
    r.skew = 90_000;
    r.tick(tide(0.4, T0 + 5000 + 90_000));
    expect(r.monitor.waterLevel().degraded).toBe(
      "water level from signalk-tide: system clock 90 s ahead of GNSS time (navigation.datetime)"
    );
  });

  test("a level that is not timed is not held back for the clock", () => {
    const r = rig(false);
    r.tick(datetime(T0 + 1000 + 3600_000));
    expect(r.monitor.waterLevel()).toEqual({ h: 0, sigma: 0.1, source: "manual" });
  });

  test("a tide level dated after the system clock is the marked fallback", () => {
    const r = rig(false, fixtureIndex(), undefined, { source: "signalk-tide" });
    r.tick(tide(0.4, T0 + 1000));
    r.skew = -3600_000;
    r.tick();
    expect(r.monitor.waterLevel().degraded).toBe(
      "water level from signalk-tide is dated after the system clock"
    );
  });
});

describe("a tick that throws", () => {
  test("publishes unknown with the reason, ends no warning, and the next tick runs", () => {
    const r = rig(false);
    const errors: string[] = [];
    (r.monitor as unknown as { app: { error(m: string): void } }).app.error = (m) => errors.push(m);
    r.tick(approach(10, T0 + 1000));
    const before = r.monitor.last.state;
    expect(["warn", "alarm"]).toContain(before);
    const vessel = r.monitor.vessel.bind(r.monitor);
    r.monitor.vessel = () => {
      throw new Error("boom");
    };
    r.deltas.length = 0;
    r.tick(approach(9, T0 + 2000));
    expect(r.monitor.last).toMatchObject({ state: "unknown", reason: "internal error: boom" });
    expect(lastValue(r.deltas, "navigation.underKeel.state")).toBe("unknown");
    expect(lastValue(r.deltas, NOTIFICATION)).toMatchObject({
      state: before,
      method: ["visual", "sound"],
      message: expect.stringContaining("internal error: boom") as string
    });
    r.tick(approach(8, T0 + 3000));
    expect(errors).toEqual(["look-ahead failed: boom"]);
    r.monitor.vessel = vessel;
    r.tick(approach(7, T0 + 4000));
    expect(["warn", "alarm"]).toContain(r.monitor.last.state);
  });

  test("a queued escape search is dropped when the next tick fails", () => {
    const r = rig(true);
    (r.monitor as unknown as { app: { error(): void } }).app.error = () => undefined;
    r.tick(approach(40, T0 + 1000));
    r.tick(approach(39, T0 + 2000));
    expect(r.deferred.length).toBe(1);
    r.monitor.vessel = () => {
      throw new Error("boom");
    };
    r.deltas.length = 0;
    r.tick(approach(38, T0 + 3000));
    r.flush();
    expect(lastValue(r.deltas, "navigation.underKeel.state")).toBe("unknown");
    const headings = values(r.deltas).filter(
      (v) => v.path === "navigation.underKeel.escapeHeading"
    );
    expect(headings.every((v) => v.value === null)).toBe(true);
  });

  test("after a failed tick a higher state is published at once, as after any unknown", () => {
    const states = (fail: boolean): string[] => {
      const r = rig(false);
      (r.monitor as unknown as { app: { error(): void } }).app.error = () => undefined;
      const out: string[] = [];
      const vessel = r.monitor.vessel.bind(r.monitor);
      for (let k = 0; k < 4; k++) {
        r.monitor.vessel =
          fail && k === 2
            ? () => {
                throw new Error("boom");
              }
            : vessel;
        r.tick(approach(k < 3 ? 400 - k : 12, T0 + (k + 1) * 1000));
        out.push(r.monitor.last.state);
      }
      return out;
    };
    // Scored ticks raise a held normal over two ticks; after an unknown one, at once.
    expect(states(false)).toEqual(["normal", "normal", "normal", "normal"]);
    expect(states(true)).toEqual(["normal", "normal", "unknown", "alarm"]);
  });

  test("a watcher that throws keeps no input from being recorded", () => {
    const r = rig(false);
    (r.monitor as unknown as { app: { error(): void } }).app.error = () => undefined;
    r.monitor.watch(["navigation.position"], () => {
      throw new Error("watcher");
    });
    r.tick(approach(10, T0 + 1000));
    expect(["warn", "alarm"]).toContain(r.monitor.last.state);
  });

  test("the state and notification go out before the envelope, whose throw holds back nothing", () => {
    const r = rig(false);
    (r.monitor as unknown as { app: { error(): void } }).app.error = () => undefined;
    r.monitor.envelope.update = () => {
      throw new Error("envelope");
    };
    let after = 0;
    r.monitor.afterTick = () => after++;
    r.deltas.length = 0;
    r.tick(approach(10, T0 + 1000));
    expect(lastValue(r.deltas, NOTIFICATION)).toMatchObject({
      state: expect.stringMatching(/^(warn|alarm)$/)
    });
    expect(["warn", "alarm"]).toContain(lastValue(r.deltas, "navigation.underKeel.state"));
    expect(after).toBe(1);
  });
});

describe("escape search after the tick", () => {
  test("runs once the tick's result is out and publishes its heading", () => {
    const r = rig(true);
    r.tick(approach(40, T0 + 1000));
    r.tick(approach(39, T0 + 2000));
    expect(r.monitor.last.state).toBe("alarm");
    expect(r.deferred.length).toBe(1);
    r.deltas.length = 0;
    r.flush();
    const heading = values(r.deltas).find((v) => v.path === "navigation.underKeel.escapeHeading");
    expect(heading?.value).toEqual(expect.any(Number));
  });

  test("a tick slower than the limit skips the search and says so in the status", () => {
    const r = rig(true);
    r.tick(approach(40, T0 + 1000));
    r.flush();
    r.lookupMs = SLOW_TICK_MS;
    r.tick(approach(39, T0 + 2000));
    r.flush();
    r.tick(approach(38, T0 + 3000));
    expect(r.deferred.length).toBe(0);
    expect(r.statuses.at(-1)).toMatch(/escape search skipped: a tick took \d+ ms/);
    r.lookupMs = 0;
    // The skip holds until the next search is due, ESCAPE_EVERY_MS after it.
    r.tick(approach(37, T0 + 4000));
    expect(r.deferred.length).toBe(0);
    expect(r.statuses.at(-1)).toMatch(/skipped/);
    for (let s = 36; s > 30 && r.deferred.length === 0; s--) {
      r.tick(approach(s, T0 + (41 - s) * 1000));
    }
    expect(r.deferred.length).toBe(1);
    expect(r.statuses.at(-1)).not.toMatch(/skipped/);
  });

  test("a tick that turns normal publishes no heading, nor does the slow tick that clears it", () => {
    const r = rig(true);
    r.tick(approach(40, T0 + 1000));
    r.tick(approach(39, T0 + 2000));
    r.flush();
    const heading = () =>
      values(r.deltas)
        .filter((v) => v.path === "navigation.underKeel.escapeHeading")
        .at(-1)?.value;
    expect(heading()).toEqual(expect.any(Number));
    // Clear of the rock: the heading goes on the tick the held alarm lifts, not a tick later.
    const clear = (at: number) => navDelta(ROCK[0] - 1000 / M_PER_DEG_LON, ROCK[1] + 0.01, 0, at);
    for (let i = 0; i < 30 && r.monitor.last.state !== "normal"; i++) {
      r.tick(clear(T0 + 3000 + i * 1000));
    }
    expect(r.monitor.last.state).toBe("normal");
    expect(r.monitor.last.escapeHeading).toBeNull();
    expect(heading()).toBeNull();
    r.tick(approach(40, T0 + 10_000));
    r.tick(approach(39, T0 + 11_000));
    r.flush();
    expect(heading()).toEqual(expect.any(Number));
    r.lookupMs = SLOW_TICK_MS;
    r.tick(approach(38, T0 + 12_000));
    expect(heading()).toBeNull();
  });

  test("a tick at low speed publishes no heading, even while the alarm is held", () => {
    const r = rig(true);
    r.tick(approach(40, T0 + 1000));
    r.tick(approach(39, T0 + 2000));
    r.flush();
    const heading = () =>
      values(r.deltas)
        .filter((v) => v.path === "navigation.underKeel.escapeHeading")
        .at(-1)?.value;
    expect(heading()).toEqual(expect.any(Number));
    // Stopped short of the rock: still in danger, but there is no course to turn from.
    r.tick(navDelta(ROCK[0] - 30 / M_PER_DEG_LON, ROCK[1], 0, T0 + 3000));
    expect(r.monitor.last.state).toBe("alarm");
    expect(r.monitor.last.escapeHeading).toBeNull();
    expect(heading()).toBeNull();
    expect(r.deferred.length).toBe(0);
  });

  test("stop cancels a pending search", () => {
    const r = rig(true);
    r.tick(approach(40, T0 + 1000));
    r.tick(approach(39, T0 + 2000));
    expect(r.deferred.length).toBe(1);
    r.monitor.stop();
    r.deltas.length = 0;
    r.flush();
    expect(sent(r.deltas, "navigation.underKeel.escapeHeading")).toBe(0);
  });
});

describe("index status", () => {
  test.each([BUILDING_REASON, LOADING_REASON, WFS_WAITING_REASON])(
    "%s is a status, not a server error, while the engine stays off",
    (reason) => {
      const r = rig(false, null, reason);
      r.tick();
      expect(r.monitor.last).toMatchObject({ state: "off", reason });
      expect(r.statuses.at(-1)).toBe(reason);
      expect(r.errors).toEqual([]);
    }
  );

  test("a failed index load is a server error", () => {
    const r = rig(false, null, "chart index failed: disk gone");
    r.tick();
    expect(r.monitor.last.state).toBe("off");
    expect(r.errors).toEqual(["chart index failed: disk gone"]);
    expect(r.statuses).toEqual([]);
  });

  test.each([
    ["no cells in /srv/signalk/charts", "no cells in <path>"],
    [
      "no chart index in C:\\srv\\sk\\index; set cellsDir",
      "no chart index in <path>; set cellsDir"
    ],
    [
      "chart index failed: ENOENT: no such file or directory, scandir '/srv/usb/ENC'",
      "chart index failed (see the server log)"
    ]
  ])(
    "any client reads the notification for %s without its server path; the plugin error keeps it",
    (reason, shown) => {
      const r = rig(false, null, reason);
      r.tick();
      const n = lastValue(r.deltas, NOTIFICATION) as { state: string; message: string };
      // Still raised: monitoring off is never silent (safety invariant 3).
      expect(n.state).toBe("alert");
      expect(n.message).toBe(`UKC monitoring off: ${shown}`);
      expect(n.message).not.toMatch(/srv/);
      expect(r.monitor.last.reason).toBe(reason);
      expect(r.errors).toEqual([reason]);
    }
  );

  test("notes about a loaded index go in the status beside the monitoring state", () => {
    const r = rig(false, fixtureIndex(), "skipped X.000 in cells: not a cell directory");
    r.tick(navDelta(22.003, 60.0125, 0, T0 + 1000));
    expect(r.statuses.at(-1)).toMatch(/^Monitoring: .* · skipped X\.000/);
    expect(r.errors).toEqual([]);
  });

  test("an index handed over after the build clears the building status", () => {
    const r = rig(false, null, BUILDING_REASON);
    r.tick();
    r.monitor.setIndex(fixtureIndex());
    r.tick(navDelta(22.003, 60.0125, 0, T0 + 2000));
    expect(r.statuses.at(-1)).toMatch(/^Monitoring: /);
    expect(r.errors).toEqual([]);
  });
});

describe("mooring zones", () => {
  /** At rest 30 m short of the rock, with no heading and a null COG, and `navigation.state`. */
  const berth = (at: number, state?: string): Delta => {
    const d = navDelta(ROCK[0] - 30 / M_PER_DEG_LON, ROCK[1], 0, at);
    d.updates[0]?.values.push({ path: "navigation.state" as never, value: state ?? null });
    for (const u of d.updates) {
      u.values = u.values
        .filter((v) => v.path !== "navigation.headingTrue")
        .map((v) => (v.path === "navigation.courseOverGroundTrue" ? { ...v, value: null } : v));
    }
    return d;
  };
  const zone = {
    name: "berth",
    polygon: [
      [ROCK[0] - 0.01, ROCK[1] - 0.01],
      [ROCK[0] + 0.01, ROCK[1] - 0.01],
      [ROCK[0] + 0.01, ROCK[1] + 0.01],
      [ROCK[0] - 0.01, ROCK[1] + 0.01]
    ] as [number, number][],
    holes: []
  };

  test("suppress a warning without a heading or COG", () => {
    const r = rig(false);
    r.tick(berth(T0 + 1000, "moored"));
    expect(r.monitor.fresh().heading).toBeUndefined();
    expect(["warn", "alarm"]).toContain(r.monitor.last.state);
    r.monitor.setZones([zone]);
    r.tick(berth(T0 + 2000, "moored"));
    expect(r.monitor.last.state).toBe("alert");
    expect(r.monitor.last.reason).toMatch(/^in silent area berth, depth not measured: /);
  });

  test("count from the first tick after a server start, until a state says the boat is not moored", () => {
    const r = rig(false);
    r.monitor.setZones([zone]);
    const states = [undefined, "moored", "motoring", "anchored", undefined].map((state, i) => {
      r.tick(berth(T0 + (i + 1) * 1000, state));
      return r.monitor.last.state === "alert" ? "silent" : "sounds";
    });
    expect(states).toEqual(["silent", "silent", "sounds", "sounds", "silent"]);
  });
});
