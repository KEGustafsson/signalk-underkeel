import { parseConfig } from "../src/config";
import type { LonLat } from "../src/foundation/geo";
import { project } from "../src/foundation/geo";
import type { FetchLike } from "../src/model/fmi";
import { levelOf } from "../src/model/level-plan";
import type { S104Client } from "../src/model/s104";
import { S104_LATTICE } from "../src/model/s104";
import {
  ASK_ABANDON_MS,
  clientOf,
  onS104Change,
  S104_PROPERTY,
  S104_REPLACED,
  S104Busy,
  s104Client,
  watchS104
} from "../src/s104-offer";
import type { CellInfo } from "../src/ingest/cells";
import type { ChartIndex } from "../src/spatial/chart-index";
import { S104_CHANGE_MIN_MS } from "../src/s104-change-due";
import { WaterLevelService } from "../src/water-level-service";

/**
 * The S-104 water-level source (plan §4.5, decision 2026-12-17) through another plugin's
 * `tidalCurrentsS100` offer: the vessel's level, a planned region's, and what happens with no
 * offer or no answer.
 */

const NOW = Date.parse("2026-12-17T12:00:00Z");
const HOUR = 3600 * 1000;
const BREST: LonLat = [-4.49, 48.38];
const LAT = 23;
const noFetch: FetchLike = () => Promise.reject(new Error("offline"));
const index = (sdat: number): ChartIndex =>
  ({
    catalogue: {
      cells: [{ name: "FR5BREST", edition: 1, update: 0, band: 5, soundingDatum: sdat }]
    }
  }) as unknown as ChartIndex;

/**
 * An offer answering each point with 2 m + 0.1 m an hour above `datum`, or none west of `noWest`;
 * with `takes`, it announces those `s104Levels` options.
 */
function offer(
  opts: {
    datum?: number | null;
    noWest?: number;
    apiVersion?: number;
    takes?: string[];
    nodeEast?: number;
    fields?: string[];
    sourceIssued?: string;
  } = {}
) {
  const calls: {
    points: [number, number][];
    start: string;
    end: string;
    opts?: { verticalDatum?: number; signal?: AbortSignal };
    args: number;
  }[] = [];
  const value = {
    apiVersion: opts.apiVersion ?? 1,
    providerId: "signalk-tidal-currents",
    ...((opts.takes || opts.fields) && {
      capabilities: { s104Levels: { opts: opts.takes ?? [], fields: opts.fields ?? [] } }
    }),
    s104Levels(...args: [[number, number][], string, string, Record<string, unknown>?]) {
      const [points, start, end, o] = args;
      calls.push({ points, start, end, ...(o && { opts: o }), args: args.length });
      const times: string[] = [];
      const heights: number[] = [];
      for (let k = -1; k <= 48; k++) {
        times.push(new Date(NOW + k * HOUR).toISOString());
        heights.push(2 + 0.1 * k);
      }
      return Promise.resolve({
        etag: '"v1"',
        issued: new Date(NOW - 3 * HOUR).toISOString(),
        sources: [
          {
            id: "ibi",
            dataDynamicity: 5,
            s100VerticalDatum: opts.datum === undefined ? LAT : opts.datum,
            ...(opts.sourceIssued !== undefined && { issued: opts.sourceIssued })
          }
        ],
        points: points.map((p) =>
          opts.noWest !== undefined && p[0] < opts.noWest
            ? { at: p, source: null, times: [], heights: [] }
            : {
                at: p,
                ...(opts.nodeEast !== undefined && { node: project(p, 90, opts.nodeEast) }),
                source: "ibi",
                times,
                heights
              }
        )
      });
    }
  };
  return { value, calls };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

function service(o: unknown, sdat = LAT, s104Sigma = 0): WaterLevelService {
  const s = new WaterLevelService(
    parseConfig({ waterLevel: { source: "s104", s104Sigma } }),
    index(sdat),
    noFetch,
    () => 0
  );
  s.s104 = () => clientOf(o === undefined ? [] : [o], () => NOW);
  return s;
}

describe("the tidalCurrentsS100 offer", () => {
  test("is followed through PropertyValues, the latest value of each setter", async () => {
    let cb: ((h: ({ setter?: string; value: unknown } | undefined)[]) => void) | undefined;
    const stop = watchS104({
      onPropertyValues: (name, f) => {
        expect(name).toBe(S104_PROPERTY);
        cb = f;
        return () => undefined;
      }
    });
    expect(s104Client()).toMatch(/no plugin offers tidalCurrentsS100/);
    cb?.([
      { setter: "tc", value: { apiVersion: 1 } },
      { setter: "tc", value: offer().value }
    ]);
    const client = s104Client();
    expect(typeof client).toBe("function");
    stop();
    expect(s104Client()).toMatch(/no plugin offers/);
    expect(watchS104({})()).toBeUndefined();
  });

  test("without s104Levels serves no level, and says which offer it was", () => {
    expect(clientOf([{ apiVersion: 1, coverage: () => ({}) }])).toBe(
      "tidalCurrentsS100 (apiVersion 1) offers no s104Levels"
    );
  });

  test("is asked with the points and the window as ISO times; a bad answer rejects", async () => {
    const o = offer();
    const client = clientOf([o.value], () => NOW);
    if (typeof client === "string") {
      throw new Error(client);
    }
    const a = await client([BREST], NOW - HOUR, NOW + 2 * HOUR);
    expect(o.calls).toEqual([
      {
        points: [BREST],
        start: new Date(NOW - HOUR).toISOString(),
        end: new Date(NOW + 2 * HOUR).toISOString(),
        args: 3
      }
    ]);
    expect(a).toMatchObject({ fetchedAt: NOW, etag: '"v1"', issued: NOW - 3 * HOUR });
    const bad = clientOf([{ s104Levels: () => Promise.resolve({ points: [] }) }]);
    if (typeof bad === "string") {
      throw new Error(bad);
    }
    await expect(bad([BREST], NOW, NOW)).rejects.toThrow(/no points and sources/);
  });

  test("makes no call for an ask still waiting when the plugin stops", async () => {
    const settle: ((v: unknown) => void)[] = [];
    const hung = { s104Levels: () => new Promise((resolve) => settle.push(resolve)) };
    const client = clientOf(
      [hung],
      () => NOW,
      () => 0
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    const running = client([BREST], NOW, NOW);
    await new Promise((r) => setImmediate(r));
    const waiting = client([BREST], NOW, NOW);
    watchS104({ onPropertyValues: () => () => undefined })();
    settle[0]?.({ sources: [], points: [{ source: null }] });
    await expect(running).rejects.toThrow(/S-104 request was stopped/);
    await expect(waiting).rejects.toThrow(/S-104 request was stopped/);
    expect(settle).toHaveLength(1);
  });

  test("makes no call when stopped in the same turn as the ask, or its signal aborts", async () => {
    const calls: unknown[] = [];
    const answer = { sources: [], points: [{ source: null }] };
    const quick = { s104Levels: () => (calls.push(1), Promise.resolve(answer)) };
    const client = clientOf(
      [quick],
      () => NOW,
      () => 0
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    const asked = client([BREST], NOW, NOW);
    watchS104({ onPropertyValues: () => () => undefined })();
    await expect(asked).rejects.toThrow(/S-104 request was stopped/);
    expect(calls).toHaveLength(0);

    const again = clientOf(
      [quick],
      () => NOW,
      () => 0
    );
    if (typeof again === "string") {
      throw new Error(again);
    }
    const abort = new AbortController();
    const cancelled = again([BREST], NOW, NOW, { signal: abort.signal });
    abort.abort();
    await expect(cancelled).rejects.toThrow(/S-104 request was stopped/);
    expect(calls).toHaveLength(0);
    await expect(again([BREST], NOW, NOW)).resolves.toBeDefined();
    expect(calls).toHaveLength(1);
  });

  test("takes no call or answer from an offer replaced while it was asked", async () => {
    let cb: ((h: ({ setter?: string; value: unknown } | undefined)[]) => void) | undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    const settle: ((v: unknown) => void)[] = [];
    const hung = { s104Levels: () => new Promise((resolve) => settle.push(resolve)) };
    try {
      cb?.([{ setter: "tc", value: hung }]);
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      const asked = client([BREST], NOW, NOW);
      await new Promise((r) => setImmediate(r));
      const queued = client([BREST], NOW, NOW);
      cb?.([{ setter: "tc", value: offer().value }]);
      settle[0]?.({ sources: [], points: [{ source: null }] });
      await expect(asked).rejects.toThrow(/offer was replaced while it was asked/);
      await expect(queued).rejects.toThrow(/offer was replaced/);
      expect(settle).toHaveLength(1);
    } finally {
      stop();
    }
  });

  test("tells a call on an offer replaced to stop at once, not after its timeout", async () => {
    let cb: ((h: ({ setter?: string; value: unknown } | undefined)[]) => void) | undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    const signals: AbortSignal[] = [];
    const hung = {
      capabilities: { s104Levels: { opts: ["signal"] } },
      s104Levels: (_p: unknown, _s: string, _e: string, o: { signal: AbortSignal }) => {
        signals.push(o.signal);
        return new Promise(() => undefined);
      }
    };
    try {
      cb?.([{ setter: "tc", value: hung }]);
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      const asked = client([BREST], NOW, NOW);
      await new Promise((r) => setImmediate(r));
      expect(signals.map((x) => x.aborted)).toEqual([false]);
      cb?.([{ setter: "tc", value: offer().value }]);
      await expect(asked).rejects.toThrow(/offer was replaced while it was asked/);
      expect(signals.map((x) => x.aborted)).toEqual([true]);
    } finally {
      stop();
    }
  });

  test("ends the asks' waits and their timers at once when it stops", async () => {
    const hung = { s104Levels: () => new Promise(() => undefined) };
    let cb: ((h: ({ setter?: string; value: unknown } | undefined)[]) => void) | undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    cb?.([{ setter: "tc", value: hung }]);
    jest.useFakeTimers();
    try {
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      const running = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      const waiting = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      expect(jest.getTimerCount()).toBe(2);
      stop();
      await expect(running).rejects.toThrow(/S-104 request was stopped/);
      await expect(waiting).rejects.toThrow(/S-104 request was stopped/);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      stop();
      jest.useRealTimers();
    }
  });

  test("makes one call at a time on an offer: an ask waits for the running call", async () => {
    const answer = { sources: [], points: [{ source: null }] };
    const settle: ((v: unknown) => void)[] = [];
    const hung = {
      s104Levels: () => new Promise((resolve) => settle.push(resolve))
    };
    let mono = 0;
    const client = clientOf(
      [hung],
      () => NOW,
      () => mono
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    const none = { points: ["no S-104 source covers the point"] };
    jest.useFakeTimers();
    try {
      const vessel = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      const region = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(1000);
      expect(settle).toHaveLength(1);
      settle[0]?.(answer);
      await expect(vessel).resolves.toMatchObject(none);
      await jest.advanceTimersByTimeAsync(0);
      expect(settle).toHaveLength(2);
      settle[1]?.(answer);
      await expect(region).resolves.toMatchObject(none);

      const first = client([BREST], NOW, NOW);
      const timedOut = expect(first).rejects.toThrow(/no answer in 15 s/);
      await jest.advanceTimersByTimeAsync(15000);
      await timedOut;
      mono += 60000;
      const second = client([BREST], NOW, NOW);
      const refused = expect(second).rejects.toThrow(/60 s ago has not settled/);
      await jest.advanceTimersByTimeAsync(15000);
      await refused;
      expect(settle).toHaveLength(3);

      settle[2]?.(answer);
      await jest.advanceTimersByTimeAsync(0);
      const third = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      expect(settle).toHaveLength(4);

      const thirdOut = expect(third).rejects.toThrow(/no answer/);
      await jest.advanceTimersByTimeAsync(15000);
      await thirdOut;
      mono += ASK_ABANDON_MS;
      const fourth = client([BREST], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      expect(settle).toHaveLength(5);
      settle[4]?.(answer);
      await expect(fourth).resolves.toMatchObject(none);
      settle[3]?.(answer);
    } finally {
      jest.useRealTimers();
    }
  });

  test("passes only the options the offer announces, and a datum it can name", async () => {
    const asked = async (takes: string[] | undefined, datum: number) => {
      const o = offer(takes ? { takes } : {});
      const client = clientOf([o.value], () => NOW);
      if (typeof client === "string") {
        throw new Error(client);
      }
      await client([BREST], NOW, NOW, { datum });
      return o.calls[0];
    };
    const both = await asked(["verticalDatum", "signal"], LAT);
    expect(both?.opts?.verticalDatum).toBe(LAT);
    expect(both?.opts?.signal).toBeInstanceOf(AbortSignal);
    expect((await asked(["verticalDatum", "signal"], 13))?.opts).not.toHaveProperty(
      "verticalDatum"
    );
    expect((await asked(["signal"], LAT))?.opts).not.toHaveProperty("verticalDatum");
    expect(await asked(undefined, LAT)).toMatchObject({ args: 3 });
  });

  test("reads each source's model run only where the offer announces the field", async () => {
    const source = async (fields: string[] | undefined, sourceIssued?: string) => {
      const o = offer({ ...(fields && { fields }), ...(sourceIssued && { sourceIssued }) });
      const client = clientOf([o.value], () => NOW);
      if (typeof client === "string") {
        throw new Error(client);
      }
      const a = await client([BREST], NOW, NOW);
      expect(o.calls[0]?.args).toBe(3);
      return typeof a.points[0] === "string" ? a.points[0] : a.points[0]?.source;
    };
    const run = new Date(NOW - 30 * HOUR).toISOString();
    expect(await source(["issued"], run)).toMatchObject({ issued: NOW - 30 * HOUR });
    expect(await source(["issued"])).toMatchObject({ runUnknown: true });
    expect(await source(undefined, run)).not.toHaveProperty("issued");
    expect(await source([], run)).not.toHaveProperty("issued");
  });

  test("tells an offer that takes a signal to stop a call it has given up on", async () => {
    const signals: AbortSignal[] = [];
    const hung = {
      capabilities: { s104Levels: { opts: ["signal"] } },
      s104Levels: (_p: unknown, _s: string, _e: string, o: { signal: AbortSignal }) => {
        signals.push(o.signal);
        return new Promise(() => undefined);
      }
    };
    const client = clientOf(
      [hung],
      () => NOW,
      () => Date.now()
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    jest.useFakeTimers();
    try {
      const stop = new AbortController();
      const cancelled = client([BREST], NOW, NOW, { signal: stop.signal });
      await jest.advanceTimersByTimeAsync(0);
      expect(signals.map((x) => x.aborted)).toEqual([false]);
      stop.abort();
      const late = jest.advanceTimersByTimeAsync(15000);
      await expect(cancelled).rejects.toThrow(/./);
      await late;
      expect(signals.map((x) => x.aborted)).toEqual([true]);
      // Once the hung call is abandoned, the next ask is made and, timed out, told to stop too.
      await jest.advanceTimersByTimeAsync(ASK_ABANDON_MS);
      const timed = client([BREST], NOW, NOW);
      const out = jest.advanceTimersByTimeAsync(15000);
      await expect(timed).rejects.toThrow(/no answer in 15 s/);
      await out;
      expect(signals.map((x) => x.aborted)).toEqual([true, true]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("calls for the vessel before the planned regions waiting on the offer", async () => {
    const answer = { sources: [], points: [{ source: null }] };
    const asked: { at: [number, number][]; resolve: (v: unknown) => void }[] = [];
    const hung = {
      s104Levels: (at: [number, number][]) => new Promise((resolve) => asked.push({ at, resolve }))
    };
    const client = clientOf(
      [hung],
      () => NOW,
      () => 0
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    const REGION: [number, number] = [-4, 48];
    jest.useFakeTimers();
    try {
      const running = client([REGION], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      const waiting = client([REGION], NOW, NOW);
      await jest.advanceTimersByTimeAsync(0);
      const vessel = client([BREST], NOW, NOW, { first: true });
      await jest.advanceTimersByTimeAsync(0);
      expect(asked).toHaveLength(1);
      asked[0]?.resolve(answer);
      await expect(running).resolves.toBeDefined();
      await jest.advanceTimersByTimeAsync(0);
      expect(asked.map((a) => a.at)).toEqual([[REGION], [BREST]]);
      asked[1]?.resolve(answer);
      await expect(vessel).resolves.toBeDefined();
      await jest.advanceTimersByTimeAsync(0);
      expect(asked.map((a) => a.at)).toEqual([[REGION], [BREST], [REGION]]);
      asked[2]?.resolve(answer);
      await expect(waiting).resolves.toBeDefined();
    } finally {
      jest.useRealTimers();
    }
  });
  test("follows the change events of the offer the levels are asked of", () => {
    type Listener = (event: unknown) => void;
    const changing = () => {
      const o = offer();
      const sub = {
        listener: undefined as Listener | undefined,
        ready: () => undefined as unknown
      };
      let stopped = 0;
      const value = {
        ...o.value,
        onChange(listener: Listener, opts?: { onReady?: () => unknown }) {
          sub.listener = listener;
          sub.ready = opts?.onReady ?? sub.ready;
          return () => {
            stopped++;
          };
        }
      };
      return { value, sub, stopped: () => stopped };
    };
    const a = changing();
    const b = changing();
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    let told = 0;
    const off = onS104Change(() => told++);
    const seen: number[] = [];
    const after = (act: () => void): void => {
      const before = told;
      act();
      seen.push(told - before);
    };
    const level = { quantity: "waterLevel", change: "updated", bbox: {} };
    const current = { quantity: "current", change: "added", bbox: {} };
    try {
      after(() => cb([{ setter: "tc", value: a.value }]));
      after(() => a.sub.listener?.({ reasons: ["download"], changes: [current] }));
      after(() => a.sub.listener?.({ reasons: ["download"], changes: [current, level] }));
      after(() => a.sub.listener?.({ reasons: ["restart"], changes: [] }));
      after(() => a.sub.listener?.({ changes: [{ change: "removed" }] }));
      after(() => a.sub.listener?.(null));
      after(() => void a.sub.ready());
      after(() => cb([{ setter: "tc", value: a.value }]));
      after(() => cb([{ setter: "tc", value: b.value }]));
      after(() => a.sub.listener?.({ changes: [level] }));
      after(() => b.sub.listener?.({ changes: [level] }));
      after(() => stop());
      after(() => b.sub.listener?.({ changes: [level] }));
    } finally {
      off();
    }
    // Taken, currents only, a level, a restart, no quantity, unreadable, ready, the same offer,
    // replaced, the replaced one's event, the new one's, stopped, after the stop.
    expect(seen).toEqual([1, 0, 1, 1, 1, 1, 1, 0, 1, 0, 1, 1, 0]);
    expect([a.stopped(), b.stopped()]).toEqual([1, 1]);
    after(() => b.sub.listener?.({ changes: [level] }));
    expect(told).toBe(seen.reduce((x, y) => x + y, 0));
  });

  test("ignores a subscription the offer failed to end, also when it is followed again", () => {
    type Listener = (event: unknown) => void;
    const listeners: Listener[] = [];
    const a = {
      ...offer().value,
      onChange(listener: Listener) {
        listeners.push(listener);
        return () => {
          throw new Error("cannot unsubscribe");
        };
      }
    };
    const b = offer().value;
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    let told = 0;
    const off = onS104Change(() => told++);
    const level = { changes: [{ quantity: "waterLevel" }] };
    const seen: number[] = [];
    try {
      cb([{ setter: "tc", value: a }]);
      cb([{ setter: "tc", value: b }]);
      cb([{ setter: "tc", value: a }]);
      const before = told;
      listeners[0]?.(level);
      seen.push(told - before);
      listeners[1]?.(level);
      seen.push(told - before);
    } finally {
      off();
      stop();
    }
    // Followed twice; the first subscription's event does not count, the second's does.
    expect([listeners.length, ...seen]).toEqual([2, 0, 1]);
  });

  test("counts a change event whose fields throw when read", () => {
    let listener: (event: unknown) => void = () => undefined;
    const value = {
      ...offer().value,
      onChange(l: (event: unknown) => void) {
        listener = l;
        return () => undefined;
      }
    };
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    let told = 0;
    const off = onS104Change(() => told++);
    try {
      cb([{ setter: "tc", value }]);
      const before = told;
      listener({
        get changes(): unknown {
          throw new Error("unreadable");
        }
      });
      listener({ changes: [{ quantity: "current" }] });
      expect(told - before).toBe(1);
    } finally {
      off();
      stop();
    }
  });

  test("takes no answer from an offer another has taken the levels from, still listed", async () => {
    const a = offer();
    let release = (): void => undefined;
    const held = {
      ...a.value,
      s104Levels(...args: Parameters<typeof a.value.s104Levels>) {
        const answer = a.value.s104Levels(...args);
        return new Promise((r) => (release = () => r(answer)));
      }
    };
    const b = offer();
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    try {
      cb([
        { setter: "early", value: { apiVersion: 1 } },
        { setter: "late", value: held }
      ]);
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      const asked = client([BREST], NOW, NOW + HOUR).then(
        () => "answered",
        (e: unknown) => String(e)
      );
      await settle();
      cb([
        { setter: "early", value: b.value },
        { setter: "late", value: held }
      ]);
      release();
      expect(await asked).toMatch(/replaced/);
      expect(typeof s104Client()).toBe("function");
    } finally {
      stop();
    }
  });

  test("drops an answer whose offer was replaced after it came, also when taken back since", async () => {
    const a = offer();
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    try {
      const list = (early: unknown): void =>
        cb([
          { setter: "early", value: early },
          { setter: "late", value: a.value }
        ]);
      list({ apiVersion: 1 });
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      await client([BREST], NOW, NOW + HOUR).catch(() => undefined);
      const kept = client.dropped?.();
      list({ apiVersion: 2 });
      const unrelated = client.dropped?.();
      list(offer().value);
      list({ apiVersion: 1 });
      expect([kept, unrelated, client.dropped?.()]).toEqual([undefined, undefined, S104_REPLACED]);
    } finally {
      stop();
    }
  });

  test("still asks an offer whose change events throw when read", async () => {
    const o = offer();
    const value = Object.defineProperty({ ...o.value }, "onChange", {
      get() {
        throw new Error("no hook today");
      }
    });
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    try {
      expect(() => cb([{ setter: "tc", value }])).not.toThrow();
      const client = s104Client();
      if (typeof client === "string") {
        throw new Error(client);
      }
      await client([BREST], NOW, NOW + HOUR);
      expect(o.calls).toHaveLength(1);
    } finally {
      stop();
    }
  });

  test("still asks an offer whose change events cannot be followed, and counts none of them", async () => {
    type Listener = (event: unknown) => void;
    const kept: Listener[] = [];
    const o = offer();
    const throwing = {
      ...o.value,
      onChange(listener: Listener, opts?: { onReady?: () => unknown }) {
        kept.push(listener);
        // Called back while subscribing, then failing: none of it counts.
        listener({ changes: [{ quantity: "waterLevel" }] });
        opts?.onReady?.();
        throw new Error("no listeners today");
      }
    };
    const noStop = {
      ...offer().value,
      onChange(listener: Listener, opts?: { onReady?: () => unknown }) {
        kept.push(listener);
        opts?.onReady?.();
        return "subscribed";
      }
    };
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    let told = 0;
    const off = onS104Change(() => told++);
    const counted: number[] = [];
    try {
      for (const value of [throwing, noStop]) {
        const taking = told;
        cb([{ setter: "tc", value }]);
        // Only `follow`'s own: another offer serves the levels.
        counted.push(told - taking);
        const before = told;
        kept.at(-1)?.({ changes: [{ quantity: "waterLevel" }] });
        counted.push(told - before);
      }
      cb([{ setter: "tc", value: throwing }]);
      const client = s104Client();
      expect(typeof client).toBe("function");
      if (typeof client === "function") {
        await client([BREST], NOW, NOW + HOUR);
      }
      expect(o.calls).toHaveLength(1);
    } finally {
      off();
      stop();
    }
    expect([kept.length, ...counted]).toEqual([3, 1, 0, 1, 0]);
  });

  test("gives an idle call up for an ask that comes to wait, and tells the offer to stop it", async () => {
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    let toldBefore: boolean | undefined;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        if (o.calls.length === 2) {
          toldBefore = o.calls[0]?.opts?.signal?.aborted;
        }
        return o.calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    const client = clientOf([value], () => NOW);
    if (typeof client === "string") {
      throw new Error(client);
    }
    const idle = client([BREST], NOW, NOW + HOUR, { idle: true }).then(
      () => "answered",
      (e: unknown) => (e instanceof S104Busy ? "gave way" : String(e))
    );
    await settle();
    const region = client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR);
    const outcome = await idle;
    await region;
    const told = o.calls[0]?.opts?.signal?.aborted;
    release();
    // The region's call was made while the idle one had not settled, after it was told to stop.
    expect([outcome, told, toldBefore, o.calls.length, o.calls[1]?.points.length]).toEqual([
      "gave way",
      true,
      true,
      2,
      2
    ]);
  });

  test("makes no idle call while one that gave way has not settled", async () => {
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        return o.calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    const client = clientOf([value], () => NOW);
    if (typeof client === "string") {
      throw new Error(client);
    }
    const idleAsk = (): Promise<string> =>
      client([BREST], NOW, NOW + HOUR, { idle: true }).then(
        () => "answered",
        (e: unknown) => (e instanceof S104Busy ? "busy" : String(e))
      );
    const first = idleAsk();
    await settle();
    await client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR);
    const beside = await idleAsk();
    release();
    await settle();
    expect([await first, beside, await idleAsk(), o.calls.length]).toEqual([
      "busy",
      "busy",
      "answered",
      3
    ]);
  });

  test("makes no idle call that gave way in the same turn as it was asked", async () => {
    const o = offer({ takes: ["signal"] });
    const client = clientOf([o.value], () => NOW);
    if (typeof client === "string") {
      throw new Error(client);
    }
    const idle = client([BREST], NOW, NOW + HOUR, { idle: true }).then(
      () => "answered",
      (e: unknown) => (e instanceof S104Busy ? "gave way" : String(e))
    );
    const region = client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR);
    expect([await idle, (await region).points.length, o.calls.map((c) => c.points.length)]).toEqual(
      ["gave way", 2, [2]]
    );
  });

  test("lets an idle call given up on give way no more: it counts until it settles", async () => {
    const calls: AbortSignal[] = [];
    const hung = {
      capabilities: { s104Levels: { opts: ["signal"] } },
      s104Levels: (_p: unknown, _s: string, _e: string, o: { signal: AbortSignal }) => {
        calls.push(o.signal);
        return new Promise(() => undefined);
      }
    };
    const client = clientOf(
      [hung],
      () => NOW,
      () => Date.now()
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    jest.useFakeTimers();
    try {
      const idle = client([BREST], NOW, NOW, { idle: true });
      const out = jest.advanceTimersByTimeAsync(15000);
      await expect(idle).rejects.toThrow(/no answer in 15 s/);
      await out;
      // The region waits for the call given up on, not past it.
      const region = client([BREST, [-4.4, 48.4]], NOW, NOW);
      const waited = jest.advanceTimersByTimeAsync(15000);
      await expect(region).rejects.toThrow(/has not settled/);
      await waited;
      expect(calls.map((x) => x.aborted)).toEqual([true]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("takes the offer for a waiting ask once the call it waits on is abandoned", async () => {
    const calls: number[] = [];
    const answers = offer();
    const hung = {
      s104Levels: (...args: Parameters<typeof answers.value.s104Levels>) => {
        calls.push(args[0].length);
        return calls.length === 1
          ? new Promise(() => undefined)
          : answers.value.s104Levels(...args);
      }
    };
    const client = clientOf(
      [hung],
      () => NOW,
      () => Date.now()
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    jest.useFakeTimers();
    try {
      const first = client([BREST], NOW, NOW).catch((e: unknown) => String(e));
      await jest.advanceTimersByTimeAsync(ASK_ABANDON_MS - 5000);
      await first;
      const region = client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR).then(
        (a) => a.points.length,
        (e: unknown) => String(e)
      );
      await jest.advanceTimersByTimeAsync(6000);
      expect([await region, calls]).toEqual([2, [1, 2]]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("takes no abandoned offer past a waiting ask's deadline, and waits on a timer that ran early", async () => {
    let mono = 0;
    const calls: number[] = [];
    const answers = offer();
    const hung = {
      s104Levels: (...args: Parameters<typeof answers.value.s104Levels>) => {
        calls.push(args[0].length);
        return calls.length === 1
          ? new Promise(() => undefined)
          : answers.value.s104Levels(...args);
      }
    };
    const client = clientOf(
      [hung],
      () => NOW,
      () => mono
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    const ask = (): Promise<number | string> =>
      client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR).then(
        (a) => a.points.length,
        (e: unknown) => String(e)
      );
    jest.useFakeTimers();
    try {
      const first = client([BREST], NOW, NOW).catch((e: unknown) => String(e));
      await jest.advanceTimersByTimeAsync(15000);
      await first;
      // The deadline comes 5 s before abandonment; the timer runs after both.
      mono = ASK_ABANDON_MS - 20000;
      const late = ask();
      mono = ASK_ABANDON_MS + 1;
      await jest.advanceTimersByTimeAsync(15000);
      const lateOutcome = await late;
      // The hung call, abandoned 5 s into the wait; the timer runs 1 ms early.
      mono = ASK_ABANDON_MS - 5000;
      const early = ask();
      mono = ASK_ABANDON_MS - 1;
      await jest.advanceTimersByTimeAsync(5000);
      mono = ASK_ABANDON_MS;
      await jest.advanceTimersByTimeAsync(1);
      expect([lateOutcome, await early, calls]).toEqual([
        expect.stringMatching(/has not settled/),
        2,
        [1, 2]
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("makes no call for an ask woken past its deadline by a call that settled late", async () => {
    let mono = 0;
    const calls: number[] = [];
    const answers = offer();
    let release = (): void => undefined;
    const value = {
      s104Levels: (...args: Parameters<typeof answers.value.s104Levels>) => {
        calls.push(args[0].length);
        const answer = answers.value.s104Levels(...args);
        return calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    const client = clientOf(
      [value],
      () => NOW,
      () => mono
    );
    if (typeof client === "string") {
      throw new Error(client);
    }
    jest.useFakeTimers();
    try {
      const first = client([BREST], NOW, NOW).catch((e: unknown) => String(e));
      await jest.advanceTimersByTimeAsync(0);
      mono = 1000;
      const region = client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR).then(
        (a) => a.points.length,
        (e: unknown) => String(e)
      );
      // The call settles past the region's deadline, before its wait's timer has run.
      mono = 17000;
      release();
      await jest.advanceTimersByTimeAsync(0);
      await first;
      expect([await region, calls]).toEqual([
        expect.stringMatching(/no turn on the S-104 offer/),
        [1]
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("ends a waiting ask at once when it stops, though the clock moved on", async () => {
    let mono = 0;
    const hung = { s104Levels: () => new Promise(() => undefined) };
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    cb([{ setter: "tc", value: hung }]);
    const client = clientOf(
      [hung],
      () => NOW,
      () => mono
    );
    if (typeof client === "string") {
      stop();
      throw new Error(client);
    }
    jest.useFakeTimers();
    try {
      const first = client([BREST], NOW, NOW).catch((e: unknown) => String(e));
      await jest.advanceTimersByTimeAsync(0);
      mono = 1000;
      let outcome = "waiting";
      const region = client([BREST], NOW, NOW).catch((e: unknown) => {
        outcome = String(e);
      });
      mono = 2000;
      stop();
      await jest.advanceTimersByTimeAsync(0);
      expect(outcome).toMatch(/stopped/);
      await Promise.all([first, region]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("makes no idle call while an ask waits, or on an offer that takes no signal", async () => {
    let mono = 0;
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        return o.calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    const client = clientOf(
      [value],
      () => NOW,
      () => mono
    );
    const plain = clientOf([offer().value], () => NOW);
    if (typeof client === "string" || typeof plain === "string") {
      throw new Error("no client");
    }
    const why = (p: Promise<unknown>): Promise<string> =>
      p.then(
        () => "answered",
        (e: unknown) => (e instanceof S104Busy ? e.message : String(e))
      );
    // A call hung; a region waits for it just before it is abandoned; at the abandon time an idle
    // ask finds the offer free but the region waiting.
    const hung = why(client([BREST], NOW, NOW + HOUR));
    await settle();
    mono = ASK_ABANDON_MS - 1000;
    const region = why(client([BREST, [-4.4, 48.4]], NOW, NOW + HOUR));
    await settle();
    mono = ASK_ABANDON_MS;
    const idle = await why(client([BREST], NOW, NOW + HOUR, { idle: true }));
    const calls = o.calls.length;
    release();
    await Promise.all([hung, region]);
    const noSignal = await why(plain([BREST], NOW, NOW + HOUR, { idle: true }));
    expect([idle, calls, noSignal]).toEqual([
      "the S-104 offer is busy with another call",
      1,
      "the S-104 offer takes no signal, so it is asked only when due"
    ]);
  });

  test("makes an idle ask's call only on a free offer, and rejects it as busy otherwise", async () => {
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        return o.calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    const client = clientOf([value], () => NOW);
    if (typeof client === "string") {
      throw new Error(client);
    }
    const running = client([BREST], NOW, NOW + HOUR);
    await settle();
    const busy = await client([BREST], NOW, NOW + HOUR, { idle: true }).then(
      () => "answered",
      (e: unknown) => (e instanceof S104Busy ? "busy" : String(e))
    );
    const callsWhileBusy = o.calls.length;
    release();
    await running;
    await client([BREST], NOW, NOW + HOUR, { idle: true });
    expect([busy, callsWhileBusy, o.calls.length]).toEqual(["busy", 1, 2]);
  });
});

describe("the S-104 water-level source", () => {
  test("spaces a change's ask from when the last was answered, and puts it after the regions", async () => {
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    let held = false;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        return held ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    const firsts: (boolean | undefined)[] = [];
    s.s104 = () => {
      const client = clientOf([value], () => NOW);
      return typeof client === "string"
        ? client
        : (points, start, end, ask) => {
            firsts.push(ask?.first);
            return client(points, start, end, ask);
          };
    };
    let change = (): void => undefined;
    s.s104Changes = (listener) => {
      change = listener;
      return () => undefined;
    };
    const M = S104_CHANGE_MIN_MS;
    const asks: number[] = [];
    const at = async (t: number): Promise<void> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      asks.push(o.calls.length);
    };
    held = true;
    await at(0);
    change();
    mono = 1.5 * M;
    release();
    await settle();
    held = false;
    await at(2.5 * M - 1);
    await at(2.5 * M);
    // The first ask answered at 15 s: its change is asked 10 s after that, not after it began.
    expect(asks).toEqual([1, 1, 2]);
    expect(firsts).toEqual([true, false]);
    s.stop();
  });

  test("asks a change only when the offer is free, and a failed one puts off no move's ask", async () => {
    const o = offer({ takes: ["signal"] });
    let release = (): void => undefined;
    let held = false;
    let failing = false;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        if (failing) {
          o.calls.push({ points: args[0], start: args[1], end: args[2], args: args.length });
          return Promise.reject(new Error("down"));
        }
        const answer = o.value.s104Levels(...args);
        return held ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () =>
      clientOf(
        [value],
        () => NOW,
        () => mono
      );
    let change = (): void => undefined;
    s.s104Changes = (listener) => {
      change = listener;
      return () => undefined;
    };
    const M = S104_CHANGE_MIN_MS;
    const asks: number[] = [];
    const at = async (t: number, where: LonLat = BREST): Promise<void> => {
      mono = t;
      s.refresh(where, NOW);
      await settle();
      asks.push(o.calls.length);
    };
    await at(0);
    // A planned region's call holds the offer: the change's ask makes no call and stays due.
    held = true;
    const region = s.area([-4.6, 48.3, -4.4, 48.45], NOW);
    await settle();
    held = false;
    const regionCalls = o.calls.length;
    change();
    await at(M);
    const busyHealth = s.status(BREST, NOW).health?.message;
    // A region asked after the change takes the offer's next call, not the vessel's change.
    const later = s.area([-5, 48, -4, 49], NOW);
    await settle();
    release();
    await Promise.all([region, later]);
    const next = o.calls[regionCalls]?.points.length ?? 0;
    await at(2 * M);
    // A change whose ask fails does not put off the ask the vessel's move makes due.
    failing = true;
    change();
    await at(5 * M);
    failing = false;
    const away = project(BREST, 90, 6000);
    // 60 s after the due ask at 0: the change's asks, answered at 20 s or failed at 50 s, do not
    // count.
    await at(6 * M + 1, away);
    expect(asks).toEqual([1, regionCalls, regionCalls + 2, regionCalls + 3, regionCalls + 4]);
    expect(next).toBeGreaterThan(1);
    expect(busyHealth ?? "").not.toMatch(/failed|busy/);
    expect(o.calls.at(-1)?.points[0]?.[0]).toBeCloseTo(away[0], 6);
    s.stop();
  });

  test("asks a due level while a change's ask is under way, which gives way to it", async () => {
    const o = offer({ takes: ["signal"] });
    let held = false;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        const answer = o.value.s104Levels(...args);
        return held ? new Promise(() => undefined) : answer;
      }
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () =>
      clientOf(
        [value],
        () => NOW,
        () => mono
      );
    let change = (): void => undefined;
    s.s104Changes = (listener) => {
      change = listener;
      return () => undefined;
    };
    const M = S104_CHANGE_MIN_MS;
    const away = project(BREST, 90, 6000);
    const asks: number[] = [];
    const at = async (t: number, where: LonLat = BREST): Promise<void> => {
      mono = t;
      s.refresh(where, NOW);
      await settle();
      asks.push(o.calls.length);
    };
    await at(0);
    held = true;
    change();
    await at(M);
    held = false;
    await at(6 * M + 1, away);
    await at(8 * M, away);
    // Answered, the change's call hangs, the move's ask is made past it, and the change it covers
    // is not asked again.
    expect(asks).toEqual([1, 2, 3, 3]);
    expect(o.calls[1]?.opts?.signal?.aborted).toBe(true);
    expect(o.calls[2]?.points[0]?.[0]).toBeCloseTo(away[0], 6);
    expect(s.now(away, NOW)).toMatchObject({ h: 2, source: "s104:ibi" });
    s.stop();
  });

  test("keeps a change due while its ask fails, asked a minute apart", async () => {
    const o = offer({ takes: ["signal"] });
    let failing = false;
    let calls = 0;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        calls++;
        return failing ? Promise.reject(new Error("busy")) : o.value.s104Levels(...args);
      }
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => {
      change = listener;
      return () => undefined;
    };
    const asks: number[] = [];
    const at = async (t: number): Promise<void> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      asks.push(calls);
    };
    const M = S104_CHANGE_MIN_MS;
    const RETRY = 60000;
    await at(0);
    failing = true;
    change();
    await at(M);
    await at(2 * M);
    await at(M + RETRY - 1);
    await at(M + RETRY);
    failing = false;
    await at(M + 2 * RETRY);
    await at(M + 2 * RETRY + M);
    change();
    await at(M + 2 * RETRY + M);
    // Answered, the change's ask failed, not 10 s later, nor just under a minute, a minute later
    // (failed), a minute after that (answered), no more, and a new change 10 s after, not a minute.
    expect(asks).toEqual([1, 2, 2, 2, 3, 4, 4, 5]);
    expect(s.now(BREST, NOW)).toMatchObject({ h: 2, source: "s104:ibi" });
    s.stop();
  });

  test("puts off no age refresh for an answer to a change alone", async () => {
    const o = offer({ takes: ["signal"] });
    const M = 60000;
    let mono = 0;
    let wall = NOW;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104", updateInterval: 1800 } }),
      index(LAT),
      noFetch,
      () => mono
    );
    // Each answer is received 2 min after it is asked: the age counts from when it came.
    s.s104 = () => clientOf([o.value], () => wall + 2 * M);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      wall = NOW + t;
      s.refresh(BREST, wall);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    // The change's answer comes before the age refresh (25 min after the first came), the same
    // forecast again.
    asks.push(await at(24 * M), await at(26 * M), await at(27 * M));
    s.stop();
    expect(asks).toEqual([1, 2, 2, 3]);
  });

  test("asks a change again a minute on, where the vessel is then, when its answer leaves no level", async () => {
    const o = offer({ takes: ["signal"], noWest: -4.5 });
    // Lowest now, so the refused level's floor does not make the age refresh due.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => ({
          ...a,
          points: a.points.map((pt) => ({
            ...pt,
            heights: pt.heights.map((_, i) => 2 + 0.1 * Math.abs(i - 1))
          }))
        }))
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const west: LonLat = [-4.52, 48.38];
    const at = async (t: number, where: LonLat): Promise<number> => {
      mono = t;
      s.refresh(where, NOW);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0, BREST)];
    change();
    asks.push(await at(S104_CHANGE_MIN_MS, west), await at(30000, BREST), await at(71000, BREST));
    const level = s.now(BREST, NOW);
    s.stop();
    expect([asks, o.calls[1]?.points, o.calls[2]?.points, level.degraded]).toEqual([
      [1, 2, 2, 3],
      [west],
      [BREST],
      undefined
    ]);
  });

  test("asks a change again a minute on when its answer has no level now", async () => {
    const o = offer({ takes: ["signal"] });
    // The change's answer starts in two hours: it is taken, but has no level now.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) =>
          o.calls.length !== 2
            ? a
            : {
                ...a,
                points: a.points.map((pt) => ({
                  ...pt,
                  times: pt.times.map((t) => new Date(Date.parse(t) + 2 * HOUR).toISOString())
                }))
              }
        )
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(S104_CHANGE_MIN_MS));
    const gap = s.now(BREST, NOW).degraded;
    asks.push(await at(30000), await at(71000));
    const level = s.now(BREST, NOW);
    s.stop();
    expect([asks, gap !== undefined, level.degraded]).toEqual([[1, 2, 2, 3], true, undefined]);
  });

  test("asks a change again when its answer reaches a gap by the time it comes", async () => {
    const o = offer({ takes: ["signal"] });
    // The change's answer has a level when asked, none five minutes on, when it comes.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) =>
          o.calls.length !== 2
            ? a
            : {
                ...a,
                points: a.points.map((pt) => ({
                  ...pt,
                  heights: pt.heights.map((h, i) => (i === 2 ? null : h))
                }))
              }
        )
    };
    let mono = 0;
    let wall = NOW;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    const later = NOW + 5 * 60000;
    let receipt = NOW;
    s.s104 = () => clientOf([value], () => receipt);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, wall);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    receipt = later;
    asks.push(await at(S104_CHANGE_MIN_MS));
    wall = later;
    asks.push(await at(30000), await at(71000));
    s.stop();
    expect(asks).toEqual([1, 2, 2, 3]);
  });

  test("keeps a change a due ask took due when its answer leaves no level", async () => {
    const o = offer({ takes: ["signal"] });
    // Lowest now, so no age refresh comes; the due ask's answer has a gap when it comes.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => ({
          ...a,
          points: a.points.map((pt) => ({
            ...pt,
            heights: pt.heights.map((_, i) =>
              o.calls.length === 2 && i === 2 ? null : 2 + 0.1 * Math.abs(i - 1)
            )
          }))
        }))
    };
    let mono = 0;
    let wall = NOW;
    let receipt = NOW;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([value], () => receipt);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, wall);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    // The interval's ask takes the change; its answer comes five minutes on, in a gap.
    receipt = NOW + 5 * 60000;
    asks.push(await at(600000));
    wall = receipt;
    asks.push(await at(630000), await at(661000));
    s.stop();
    expect(asks).toEqual([1, 2, 2, 3]);
  });

  test("keeps the level held as the floor when a change's answer is on another datum", async () => {
    const o = offer({ takes: ["signal"] });
    // Below chart datum, lowest now; the change's answer is on MSL.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => ({
          ...a,
          sources: a.sources.map((src) => ({
            ...src,
            s100VerticalDatum: o.calls.length === 2 ? 3 : LAT
          })),
          points: a.points.map((pt) => ({
            ...pt,
            heights: pt.heights.map((_, i) => -0.5 + 0.1 * Math.abs(i - 1))
          }))
        }))
    };
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(S104_CHANGE_MIN_MS));
    const level = s.now(BREST, NOW);
    asks.push(await at(71000));
    s.stop();
    expect([asks, level.degraded, level.h]).toEqual([
      [1, 2, 3],
      expect.stringMatching(/on VERDAT 3, the charts on VERDAT 23/),
      expect.closeTo(-0.5, 10)
    ]);
  });

  test("judges a change's answer by the charts it comes to, not those it was asked for", async () => {
    const o = offer({ takes: ["signal"] });
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    // While the change's answer is on its way the charts move to MSL, the datum it comes on.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => {
          const moved = o.calls.length === 2;
          if (moved) {
            s.setIndex(index(3));
          }
          const datum = moved ? 3 : LAT;
          return { ...a, sources: a.sources.map((src) => ({ ...src, s100VerticalDatum: datum })) };
        })
    };
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(S104_CHANGE_MIN_MS));
    const level = s.now(BREST, NOW);
    // Taken, it leaves the change answered: no ask again a minute on.
    asks.push(await at(71000));
    s.stop();
    expect([asks, level.degraded, level.source]).toEqual([[1, 2, 2], undefined, "s104:ibi"]);
  });

  test("keeps a change due when its answer is on a datum the charts it comes to cannot use", async () => {
    const o = offer({ takes: ["signal"] });
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    // While the change's answer is on its way the charts move to MSL; it still comes on LAT.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => {
          if (o.calls.length === 2) {
            s.setIndex(index(3));
          }
          return { ...a, sources: a.sources.map((src) => ({ ...src, s100VerticalDatum: LAT })) };
        })
    };
    s.s104 = () => clientOf([value], () => NOW);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(S104_CHANGE_MIN_MS));
    const level = s.now(BREST, NOW);
    // The level it left the charts cannot use: the change is asked again a minute on.
    asks.push(await at(71000));
    s.stop();
    expect([asks, level.degraded]).toEqual([
      [1, 2, 3],
      expect.stringMatching(/above VERDAT 23, not usable/)
    ]);
  });

  test("keeps a change due when the first answer that took it has no level by the time it comes", async () => {
    const o = offer({ takes: ["signal"] });
    let clock = NOW;
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    // The first ask fails, so none is held; the next, which takes the change, is answered with
    // levels that end an hour after it was asked, and comes two hours after.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => {
          const n = o.calls.length;
          if (n === 1) {
            throw new Error("offline");
          }
          if (n === 2) {
            clock = NOW + 2 * HOUR;
            const cut = (pt: (typeof a.points)[number]) =>
              pt.source === null
                ? pt
                : { ...pt, times: pt.times.slice(0, 3), heights: pt.heights.slice(0, 3) };
            return { ...a, points: a.points.map(cut) };
          }
          return a;
        })
    };
    s.s104 = () => clientOf([value], () => clock);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, clock);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(71000));
    const level = s.now(BREST, clock);
    // Asked when it had a level, it came with none: the change is asked again a minute on.
    asks.push(await at(132000));
    s.stop();
    expect([asks, level.degraded]).toEqual([[1, 2, 3], expect.stringMatching(/./)]);
  });

  test("keeps a change due when the first answer that took it is too old to serve by the time it comes", async () => {
    const o = offer({ takes: ["signal"] });
    let clock = NOW;
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    // The first ask fails, so none is held; the next, which takes the change, is answered with a
    // forecast 35.5 h old when asked, which comes an hour after, past the 36 h it is served.
    const value = {
      ...o.value,
      s104Levels: (...args: Parameters<typeof o.value.s104Levels>) =>
        o.value.s104Levels(...args).then((a) => {
          const n = o.calls.length;
          if (n === 1) {
            throw new Error("offline");
          }
          if (n === 2) {
            clock = NOW + HOUR;
            return { ...a, issued: new Date(NOW - 35.5 * HOUR).toISOString() };
          }
          return a;
        })
    };
    s.s104 = () => clientOf([value], () => clock);
    let change = (): void => undefined;
    s.s104Changes = (listener) => ((change = listener), () => undefined);
    const at = async (t: number): Promise<number> => {
      mono = t;
      s.refresh(BREST, clock);
      await settle();
      return o.calls.length;
    };
    const asks = [await at(0)];
    change();
    asks.push(await at(71000));
    const level = s.now(BREST, clock);
    // Served when asked, it came too old: the change is asked again a minute on.
    asks.push(await at(132000));
    s.stop();
    expect([asks, level.degraded]).toEqual([[1, 2, 3], expect.stringMatching(/./)]);
  });

  test("asks the vessel's level again soon after the levels changed, and stops following", async () => {
    const o = offer({ takes: ["signal"] });
    let mono = 0;
    const s = new WaterLevelService(
      parseConfig({ waterLevel: { source: "s104" } }),
      index(LAT),
      noFetch,
      () => mono
    );
    s.s104 = () => clientOf([o.value], () => NOW);
    let change = (): void => undefined;
    let following = false;
    s.s104Changes = (listener) => {
      change = listener;
      following = true;
      return () => {
        following = false;
      };
    };
    const asks: number[] = [];
    const at = async (t: number): Promise<void> => {
      mono = t;
      s.refresh(BREST, NOW);
      await settle();
      asks.push(o.calls.length);
    };
    const M = S104_CHANGE_MIN_MS;
    await at(0);
    expect(following).toBe(true);
    await at(M / 2);
    change();
    await at(M - 1);
    await at(M);
    await at(2 * M);
    // A change while an ask is under way is asked again after it.
    change();
    mono = 3 * M;
    s.refresh(BREST, NOW);
    change();
    await settle();
    asks.push(o.calls.length);
    await at(4 * M - 1);
    await at(4 * M);
    // Unchanged, too soon after the ask, due, not again, the ask begun, too soon, its change.
    expect(asks).toEqual([1, 1, 1, 2, 2, 3, 3, 4]);
    s.stop();
    expect(following).toBe(false);
  });

  test("gives the vessel's level on charts on the level's datum", async () => {
    const o = offer();
    const s = service(o.value);
    expect(s.now(BREST, NOW).degraded).toMatch(/no S-104 level asked for yet/);
    s.refresh(BREST, NOW);
    await settle();
    expect(o.calls).toHaveLength(1);
    const wl = s.now(BREST, NOW);
    expect(wl).toMatchObject({ h: 2, source: "s104:ibi" });
    expect(s.over(NOW, NOW + HOUR, [BREST], NOW).h).toBe(2);
    expect(wl.degraded).toBeUndefined();
    expect(s.status(BREST, NOW).source).toBe("s104");
  });

  test("falls back, marked, on charts on another datum", async () => {
    const s = service(offer().value, 3);
    s.refresh(BREST, NOW);
    await settle();
    expect(s.now(BREST, NOW).degraded).toMatch(/above VERDAT 23.*on VERDAT 3/);
  });

  test("falls back, marked, with no offer or a source with no datum", async () => {
    const none = service(undefined);
    none.refresh(BREST, NOW);
    await settle();
    expect(none.now(BREST, NOW).degraded).toMatch(/no plugin offers tidalCurrentsS100/);
    const noDatum = service(offer({ datum: null }).value);
    noDatum.refresh(BREST, NOW);
    await settle();
    expect(noDatum.now(BREST, NOW).degraded).toMatch(/states no vertical datum/);
  });

  test("asks the level on the datum the charts are on, the vessel's and a planned region's", async () => {
    const o = offer({ takes: ["verticalDatum"] });
    const s = service(o.value);
    s.refresh(BREST, NOW);
    await settle();
    expect(o.calls[0]?.opts).toEqual({ verticalDatum: LAT });
    const cell = (name: string, soundingDatum: number) =>
      ({ name, edition: 1, update: 0, band: 5, soundingDatum }) as CellInfo;
    const region: [number, number, number, number] = [-4.7, 48.25, -4.4, 48.45];
    await s.area(region, NOW, undefined, [cell("FR5MSL01", 3)]);
    expect(o.calls[1]?.opts).toEqual({ verticalDatum: 3 });
    await s.area(region, NOW, undefined, [cell("FR5MSL01", 3), cell("FR5LAT01", LAT)]);
    expect(o.calls[2]).toMatchObject({ args: 3 });
  });

  test("takes a grid node up to half the reach for the vessel, less a cell for a region", async () => {
    const region: [number, number, number, number] = [-4.7, 48.25, -4.4, 48.45];
    const far = service(offer({ nodeEast: 3000 }).value);
    far.refresh(BREST, NOW);
    await settle();
    expect(far.now(BREST, NOW).degraded).toBeUndefined();
    const levels = await far.area(region, NOW);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(
      /read at a grid node \d+ m from it, over 2000 m/
    );
    const near = await service(offer({ nodeEast: 1500 }).value).area(region, NOW);
    expect(near?.over(NOW, NOW + HOUR, NOW).degraded).toBeUndefined();
  });

  test("takes the configured least σ", async () => {
    const s = service(offer().value, LAT, 0.4);
    s.refresh(BREST, NOW);
    await settle();
    expect(s.now(BREST, NOW).sigma).toBe(0.4);
  });

  test("asks a planned region's lattice in one request, and its plan answers the same", async () => {
    const o = offer();
    const s = service(o.value);
    const region: [number, number, number, number] = [-4.7, 48.25, -4.4, 48.45];
    const levels = await s.area(region, NOW);
    expect(o.calls).toHaveLength(1);
    const asked = o.calls[0]?.points.length ?? 0;
    expect(asked).toBeGreaterThan(4);
    expect(asked).toBeLessThanOrEqual(S104_LATTICE.maxPoints);
    const low = levels?.over(NOW, NOW + 2 * HOUR, NOW);
    expect(low).toMatchObject({ h: 2, source: "s104:ibi" });
    expect(low?.degraded).toBeUndefined();
    expect(levels?.highest(NOW, NOW + 2 * HOUR, NOW).h).toBeCloseTo(2.2, 10);
    const plan = levels?.plan("low");
    expect(plan && levelOf(plan, () => NOW)(NOW, NOW + 2 * HOUR, [BREST])).toEqual(low);
  });

  test("asks a region again of the offer that replaced the one its ask was ended on", async () => {
    const a = offer();
    let release = (): void => undefined;
    const held = {
      ...a.value,
      s104Levels(...args: Parameters<typeof a.value.s104Levels>) {
        const answer = a.value.s104Levels(...args);
        return new Promise((r) => (release = () => r(answer)));
      }
    };
    const b = offer();
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    // The answer is dated by the wall clock.
    const clock = jest.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      cb([
        { setter: "early", value: { apiVersion: 1 } },
        { setter: "late", value: held }
      ]);
      const s = new WaterLevelService(
        parseConfig({ waterLevel: { source: "s104" } }),
        index(LAT),
        noFetch,
        () => 0
      );
      const levels = s.area([-4.7, 48.25, -4.4, 48.45], NOW);
      await settle();
      cb([
        { setter: "early", value: b.value },
        { setter: "late", value: held }
      ]);
      release();
      const low = (await levels)?.over(NOW, NOW + 2 * HOUR, NOW);
      expect([a.calls.length, b.calls.length, low?.h, low?.degraded]).toEqual([1, 1, 2, undefined]);
    } finally {
      clock.mockRestore();
      stop();
    }
  });

  test("asks a region again when its offer was replaced and taken back while it waited", async () => {
    const a = offer();
    let release = (): void => undefined;
    const held = {
      ...a.value,
      s104Levels(...args: Parameters<typeof a.value.s104Levels>) {
        const answer = a.value.s104Levels(...args);
        return a.calls.length === 1 ? new Promise((r) => (release = () => r(answer))) : answer;
      }
    };
    let cb: (h: ({ setter?: string; value: unknown } | undefined)[]) => void = () => undefined;
    const stop = watchS104({ onPropertyValues: (_n, f) => ((cb = f), () => undefined) });
    const clock = jest.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      const list = (early: unknown): void =>
        cb([
          { setter: "early", value: early },
          { setter: "late", value: held }
        ]);
      list({ apiVersion: 1 });
      const vessel = s104Client();
      if (typeof vessel === "string") {
        throw new Error(vessel);
      }
      const running = vessel([BREST], NOW, NOW + HOUR).catch(() => undefined);
      const s = new WaterLevelService(
        parseConfig({ waterLevel: { source: "s104" } }),
        index(LAT),
        noFetch,
        () => 0
      );
      const levels = s.area([-4.7, 48.25, -4.4, 48.45], NOW);
      await settle();
      list(offer().value);
      list({ apiVersion: 1 });
      release();
      await running;
      const low = (await levels)?.over(NOW, NOW + 2 * HOUR, NOW);
      expect([a.calls.length, low?.h, low?.degraded]).toEqual([2, 2, undefined]);
    } finally {
      clock.mockRestore();
      stop();
    }
  });

  test("asks a region once of an offer whose own error reads as a replacement", async () => {
    let calls = 0;
    const s = service({
      s104Levels: () => {
        calls++;
        return Promise.reject(new Error(S104_REPLACED));
      }
    });
    const low = (await s.area([-4.7, 48.25, -4.4, 48.45], NOW))?.over(NOW, NOW + HOUR, NOW);
    expect([calls, low?.degraded]).toEqual([1, expect.stringMatching(/replaced/)]);
  });

  test("takes no answer whose offer was replaced after the client's last check", async () => {
    const o = offer();
    let gone = false;
    const value = {
      ...o.value,
      s104Levels(...args: Parameters<typeof o.value.s104Levels>) {
        gone = true;
        return o.value.s104Levels(...args);
      }
    };
    const s = service(value);
    const made = s.s104;
    s.s104 = () => {
      const c = made();
      return typeof c === "string"
        ? c
        : Object.assign((...args: Parameters<S104Client>) => c(...args), {
            dropped: () => (gone ? S104_REPLACED : undefined)
          });
    };
    s.refresh(BREST, NOW);
    await settle();
    expect([o.calls.length, s.now(BREST, NOW).degraded]).toEqual([
      1,
      expect.stringMatching(/replaced/)
    ]);
  });

  test("leaves a planned region on the fallback where a point has no level", async () => {
    const s = service(offer({ noWest: -4.6 }).value);
    const levels = await s.area([-4.7, 48.25, -4.4, 48.45], NOW);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(
      /a point of the planned region: no S-104 source covers the point/
    );
  });

  test("asks a region across 180° at longitudes within ±180°, so an echo of them is taken", async () => {
    const o = offer();
    const levels = await service(o.value).area([179.98, 48.38, 179.99, 48.39], NOW);
    const lons = o.calls[0]?.points.map((p) => p[0]) ?? [];
    expect(lons.length).toBeGreaterThan(0);
    expect(lons.every((lon) => lon >= -180 && lon < 180)).toBe(true);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toBeUndefined();
  });

  test("says so when a region's points are above two datums", async () => {
    const two = {
      s104Levels(points: [number, number][]) {
        const times = [new Date(NOW - HOUR).toISOString(), new Date(NOW + 2 * HOUR).toISOString()];
        return Promise.resolve({
          sources: [
            { id: "msl", dataDynamicity: 5, s100VerticalDatum: 3 },
            { id: "lat", dataDynamicity: 5, s100VerticalDatum: LAT }
          ],
          points: points.map((p) => ({
            source: p[0] < -4.6 ? "msl" : "lat",
            times,
            heights: [2, 2]
          }))
        });
      }
    };
    const levels = await service(two).area([-4.7, 48.25, -4.4, 48.45], NOW);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(
      /above more than one vertical datum \(VERDAT 3, 23\)/
    );
  });

  test("asks nothing for a region whose preparation was cancelled", async () => {
    const o = offer();
    const abort = new AbortController();
    abort.abort();
    const levels = await service(o.value).area([-4.7, 48.25, -4.4, 48.45], NOW, abort.signal);
    expect(o.calls).toHaveLength(0);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(/S-104 request was stopped/);
  });

  test("holds back a prepared region's levels once the service stops", async () => {
    const s = service(offer().value);
    const levels = await s.area([-4.7, 48.25, -4.4, 48.45], NOW);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toBeUndefined();
    s.stop();
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(
      /stopped or changed since the plan/
    );
    expect(levels?.highest(NOW, NOW + HOUR, NOW).degraded).toMatch(/prepare it again/);
  });

  test("refuses a region too large for its lattice", async () => {
    const o = offer();
    const levels = await service(o.value).area([-10, 40, 5, 55], NOW);
    expect(o.calls).toHaveLength(0);
    expect(levels?.over(NOW, NOW + HOUR, NOW).degraded).toMatch(/too large for the S-104/);
  });
});
