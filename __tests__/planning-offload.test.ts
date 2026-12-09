import fc from "fast-check";
import fs from "fs";
import os from "os";
import path from "path";
import { parseConfig } from "../src/config";
import { QUERY_WORK } from "../src/engine/work";
import type { LonLat } from "../src/foundation/geo";
import { tileAt, tileKey, toMercator } from "../src/foundation/geo";
import { planned } from "../src/model/level-plan";
import type { OwnTrack } from "../src/livechart/tracks";
import type { Host, PlanningApiV1, Session, SessionParams } from "../src/planning-api";
import type { ToThread } from "../src/request-thread-protocol";
import { planningApi } from "../src/planning-api";
import type { PlanningBoxes } from "../src/planning-box";
import { RequestThread } from "../src/request-thread";
import type { RouteServiceDeps } from "../src/route-service";
import { MAX_WAITING, RequestQueue, routeCheck } from "../src/route-service";
import type { ApiReply } from "../src/api/routes";
import { loadChartIndex, saveChartIndex } from "../src/spatial/chart-index";
import { WaterLevelService } from "../src/water-level-service";
import { fixtureIndex } from "./helpers/fixture-index";
import type { Loopback } from "./helpers/thread-loopback";
import { loopbackThread } from "./helpers/thread-loopback";

/**
 * `PlanningApiV1.offload`: a planner's function run in the request thread. Its sessions answer
 * as sessions on the server's thread, and admission and the queue stay there.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const HOUR = 3_600_000;
const NEVER = new AbortController().signal;
const PARAMS: SessionParams = { departure: NOW, until: NOW + HOUR, speed: 3 };

interface Asked {
  params: SessionParams;
  boxes: [LonLat, LonLat][];
  legs: [LonLat, LonLat][];
}

/** The hosted functions: each also runs here against the API itself, for the answer to match. */
const JOBS = {
  /** One session: every box and leg asked, the objects, a raster and the work counted. */
  async verdicts(host: Host, a: Asked) {
    return host.api.session(a.params, host.signal, async (s) => {
      const boxes = a.boxes.map(([sw, ne]) => s.box(sw, ne));
      await s.pause();
      const legs = a.legs.map(([p, q]) => s.segment(p, q, { start: NOW, end: NOW + 600_000 }));
      const { x, y } = tileAt(s.rasterZoom, ...toMercator(22.004, 60.012));
      const raster = s.raster(x, y, 40, 30);
      const objects = s.objects([22.0, 59.98], [22.04, 60.02]);
      return { halfWidth: s.halfWidth, boxes, legs, raster, objects, work: s.work() };
    });
  },
  /**
   * Two sessions of one scope, made in the thread, reading the same raster block: the work each
   * is charged for it.
   */
  async scoped(host: Host, a: Asked) {
    const scope = {};
    const once = async (): Promise<unknown> => {
      const r = await host.api.session(
        a.params,
        host.signal,
        (s) => {
          const { x, y } = tileAt(s.rasterZoom, ...toMercator(22.004, 60.012));
          return Promise.resolve(s.raster(x, y, 40, 30).work);
        },
        scope
      );
      return r.ok ? r.value : r;
    };
    return [await once(), await once()];
  },
  /** What the API answers without work, a route check through it, and a refused prepare. */
  async about(host: Host, body: unknown) {
    const { api } = host;
    return {
      version: api.version,
      provider: api.provider,
      features: [...api.features],
      unavailable: api.unavailable(),
      coverage: api.coverage(),
      defaults: api.defaults(),
      check: await api.routeCheck(body, host.signal),
      prepare: await api.prepare([22, 60, 22.1, 60.1], host.signal)
    };
  },
  /** Two sessions and a check between them; a session job that throws rejects the session. */
  async twice(host: Host, body: unknown) {
    const first = await host.api.session(PARAMS, host.signal, (s) => Promise.resolve(s.halfWidth));
    const check = await host.api.routeCheck(body, host.signal);
    const thrown = await host.api
      .session(PARAMS, host.signal, () => Promise.reject(new RangeError("box over 25 km²")))
      .catch((err: Error) => err.message);
    const second = await host.api.session({ ...PARAMS, draft: 1 }, host.signal, (s) =>
      Promise.resolve(s.box([22.004, 60.0101], [22.005, 60.0103]).status)
    );
    return { first, status: check.status, thrown, second };
  },
  /** A session that pauses until it is aborted, then says how it ended. */
  async waits(host: Host) {
    const r = await host.api.session(PARAMS, host.signal, async (s) => {
      for (;;) {
        await s.pause();
      }
    });
    return { r, aborted: host.signal.aborted };
  },
  /** A session under a signal of its own that never aborts, pausing until the request does. */
  async apart(host: Host) {
    return host.api.session(PARAMS, new AbortController().signal, async (s) => {
      for (;;) {
        await s.pause();
      }
    });
  },
  /** A session given a signal of its own, aborted from inside. */
  async gives(host: Host) {
    const own = new AbortController();
    return host.api.session(PARAMS, own.signal, async (s) => {
      own.abort(new Error("the search gave up"));
      await s.pause();
      return "not reached";
    });
  },
  /** Waits for its signal, never pausing, and says when it listens and when it heard. */
  async listens(host: Host) {
    await new Promise<void>((resolve) => {
      const hear = (): void => {
        ears.heard = true;
        resolve();
      };
      host.signal.addEventListener("abort", hear, { once: true });
      ears.listen();
    });
    return "heard";
  },
  /** Returns while one session holds the queue's turn and another waits behind it. */
  async leaves(host: Host) {
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    void host.api.session(PARAMS, host.signal, async (s) => {
      started();
      for (;;) {
        await s.pause();
      }
    });
    await running;
    void host.api.session(PARAMS, host.signal, () => Promise.resolve("never run"));
    await turns();
    return "left";
  },
  /**
   * A session and a route check under a signal of their own: aborted before they are asked,
   * with the queue held and with it free, and aborted while they wait in it.
   */
  async cancels(host: Host, body: unknown) {
    const before = new AbortController();
    before.abort(new Error("given up before"));
    const own = new AbortController();
    const held: unknown[] = [];
    let entered = (): void => undefined;
    const running = new Promise<void>((resolve) => (entered = resolve));
    let leave = (): void => undefined;
    const left = new Promise<void>((resolve) => (leave = resolve));
    const first = host.api.session(PARAMS, host.signal, async (s) => {
      // Awaited by the session that holds the turn: they answer without one.
      held.push(
        await host.api.session(PARAMS, before.signal, () => Promise.resolve("ran")),
        await host.api.routeCheck(body, before.signal)
      );
      entered();
      await left;
      return s.halfWidth;
    });
    await running;
    // Asked beside the session that holds the turn: they wait for theirs.
    const queued = [
      host.api.session(PARAMS, own.signal, () => Promise.resolve("ran")),
      host.api.routeCheck(body, own.signal)
    ];
    await turns();
    own.abort(new Error("no longer wanted"));
    const waited = await Promise.all(queued);
    leave();
    return {
      first: await first,
      held,
      queued: waited,
      before: [
        await host.api.session(PARAMS, before.signal, () => Promise.resolve("ran")),
        await host.api.routeCheck(body, before.signal)
      ],
      // The job's own signal is whole: its other sessions go on.
      after: await host.api.session(PARAMS, host.signal, (s) => Promise.resolve(s.halfWidth))
    };
  },
  /** A session cancelled while its admission is on the way to the thread, then one that is not. */
  async overtaken(host: Host, [p, q]: [LonLat, LonLat]) {
    const own = new AbortController();
    const cancelled = host.api.session(PARAMS, own.signal, () => Promise.resolve("ran"));
    own.abort(new Error("given up on the way"));
    return {
      cancelled: await cancelled,
      next: await host.api.session(PARAMS, host.signal, (s) =>
        Promise.resolve(s.segment(p, q, { start: NOW, end: NOW + 600_000 }))
      )
    };
  },
  /** A session whose job asks a route check and a session of the queue whose turn it holds. */
  async nests(host: Host, body: unknown) {
    const within = await host.api.session(PARAMS, host.signal, async () => [
      await host.api.routeCheck(body, host.signal),
      await host.api.session(PARAMS, host.signal, () => Promise.resolve("ran"))
    ]);
    return { within, after: (await host.api.routeCheck(body, host.signal)).status };
  },
  /** Returns once its session's admission has left the server's thread, and before it arrives. */
  async departs(host: Host) {
    void host.api.session(PARAMS, host.signal, () => Promise.resolve("never run"));
    await onItsWay.sent;
    return "left";
  },
  /**
   * A route check and a session asked with a function among their values, under a signal whose
   * listeners are counted, then a route check without one.
   */
  async uncopied(host: Host, body: object) {
    const stray = (): number => 1;
    const { signal } = new AbortController();
    let listening = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...a: Parameters<typeof add>) => {
      listening++;
      add(...a);
    }) as typeof add;
    signal.removeEventListener = ((...a: Parameters<typeof remove>) => {
      listening--;
      remove(...a);
    }) as typeof remove;
    const check = await host.api.routeCheck({ ...body, stray }, signal);
    const session = await host.api.session({ ...PARAMS, stray } as SessionParams, signal, () =>
      Promise.resolve("ran")
    );
    const after = (await host.api.routeCheck(body, host.signal)).status;
    return { check, session, listening, after };
  },
  /**
   * Ends, leaving what asks a route check and a session of its API: when its signal aborts at
   * its end, and when called after.
   */
  lingers(host: Host, body: unknown): string {
    const ask = (signal: AbortSignal): Promise<unknown> =>
      Promise.all([
        host.api.routeCheck(body, signal),
        host.api.session(PARAMS, signal, () => Promise.resolve("ran"))
      ]);
    host.signal.addEventListener("abort", () => {
      afterwards.atItsEnd = ask(host.signal);
    });
    // The second pair under a signal the job's end did not abort.
    afterwards.ask = () => Promise.all([ask(host.signal), ask(NEVER)]);
    return "left";
  },
  /** The boat's own tracks a session lists over the fixture. */
  async tracked(host: Host) {
    return host.api.session(PARAMS, host.signal, (s) => Promise.resolve(tracksIn(s)));
  },
  /** A session cancelled while its admission is on the way, then one that lists the tracks. */
  async overtakes(host: Host) {
    const own = new AbortController();
    const cancelled = host.api.session(PARAMS, own.signal, () => Promise.resolve("ran"));
    own.abort(new Error("given up on the way"));
    await cancelled;
    return host.api.session(PARAMS, host.signal, (s) => Promise.resolve(tracksIn(s)));
  },
  /**
   * A session with bad parameters, one whose parameters cannot be copied and a route check with
   * no route, each under a signal aborted already: asked outside a session and within one.
   * Then the same route check under no signal.
   */
  async givenUp(host: Host) {
    const before = new AbortController();
    before.abort(new Error("given up before"));
    const ran = (): Promise<string> => Promise.resolve("ran");
    const ask = async (): Promise<unknown[]> => [
      await host.api.session({ ...PARAMS, speed: -1 }, before.signal, ran),
      await host.api.session({ ...PARAMS, stray: ran } as SessionParams, before.signal, ran),
      await host.api.routeCheck({}, before.signal)
    ];
    return {
      outside: await ask(),
      within: await host.api.session(PARAMS, host.signal, ask),
      // No signal given, as a planner in JavaScript may leave it out: there is none to watch.
      live: (await host.api.routeCheck({}, undefined as unknown as AbortSignal)).status
    };
  },
  /**
   * A route check and a session, each given up as its request is copied to the server's
   * thread: reading a property of what is asked aborts its signal.
   */
  async quitsInCopy(host: Host) {
    const quitting = <T extends { speed: number }>(asked: T): [T, AbortSignal] => {
      const c = new AbortController();
      const { speed } = asked;
      Object.defineProperty(asked, "speed", {
        enumerable: true,
        get(): number {
          c.abort(new Error("given up in the copy"));
          return speed;
        }
      });
      return [asked, c.signal];
    };
    return [
      await host.api.routeCheck(...quitting({ ...ROUTE })),
      await host.api.session(...quitting({ ...PARAMS }), () => Promise.resolve("ran"))
    ];
  },
  /** Returns while its session, admitted and under way, awaits what a test opens. */
  async stays(host: Host) {
    let started = (): void => undefined;
    const running = new Promise<void>((resolve) => (started = resolve));
    void host.api.session(PARAMS, host.signal, async () => {
      started();
      await gate.opened;
      return "stayed";
    });
    await running;
    return "left";
  },
  /** Counts the times it was called. */
  counted(): string {
    calls.n++;
    return "called";
  },
  /** One session that asks nothing of the index. */
  async mounts(host: Host) {
    return host.api.session(PARAMS, host.signal, (s) => Promise.resolve(s.halfWidth));
  },
  idles: (): string => "idle",
  /** A session whose job never settles and reads neither its signal nor a pause. */
  hangs: (host: Host) =>
    host.api.session(PARAMS, host.signal, () => new Promise<never>(() => undefined)),
  /** A value that cannot be copied between threads. */
  handsBack: (): (() => number) => () => 1,
  fails(): never {
    throw new Error("the plan broke");
  },
  /** Rejects with a value that has no text: `String` of it throws. */
  failsBare: (): Promise<never> => Promise.reject(Object.create(null) as Error),
  /** A session whose job rejects with a value that throws when asked what it is. */
  failsUnasked: (host: Host): Promise<unknown> =>
    host.api.session(PARAMS, host.signal, () => Promise.reject(UNASKABLE as Error)),
  /**
   * A session and a route check asked from within a session's job, under a signal aborted
   * already with an error that has no message.
   */
  async blank(host: Host, body: unknown) {
    const before = new AbortController();
    before.abort(Object.assign(new Error(), { message: undefined }));
    return host.api.session(PARAMS, host.signal, async () => [
      await host.api.session(PARAMS, before.signal, () => Promise.resolve("ran")),
      (await host.api.routeCheck(body, before.signal)).status
    ]);
  },
  /**
   * A session asked while the queue is full; then two sessions, the second asked while others
   * fill the queue's places again (`queueing`).
   */
  async resumes(host: Host) {
    const refused = await host.api.session(PARAMS, host.signal, () => Promise.resolve("ran"));
    await queueing.cleared();
    const first = await host.api.session(PARAMS, host.signal, async (s) => {
      await queueing.fill();
      return s.halfWidth;
    });
    await queueing.between();
    const second = host.api.session(PARAMS, host.signal, (s) => Promise.resolve(s.halfWidth));
    await queueing.asked();
    return { refused, first, second: await second };
  },
  notAFunction: 3
};

/** What `resumes` waits on between its sessions; a test sets them. */
const queueing: Record<"cleared" | "fill" | "between" | "asked", () => Promise<void>> = {
  cleared: () => Promise.resolve(),
  fill: () => Promise.resolve(),
  between: () => Promise.resolve(),
  asked: () => Promise.resolve()
};

/** `stays` keeps its session until a test opens this. */
const gate: { opened: Promise<void>; open: () => void } = {
  opened: Promise.resolve(),
  open: () => undefined
};

/** `listens` calls `listen` once it waits on its signal, and sets `heard` when that aborts. */
const ears: { listen: () => void; heard: boolean } = { listen: () => undefined, heard: false };

/** The times `counted` was called. */
const calls = { n: 0 };

/** A thrown value that cannot be asked what it is: `instanceof` of it throws. */
const UNASKABLE: unknown = new Proxy(
  {},
  {
    getPrototypeOf(): never {
      throw new Error("no prototype to be had");
    }
  }
);

/** The coordinates of the `TRACK` objects `s` lists over the fixture. */
const tracksIn = (s: Session): unknown[] =>
  s
    .objects([22.0, 59.98], [22.04, 60.02])
    .filter((o) => o.class === "TRACK")
    .map((o) => o.geometry.coordinates);

/** `lingers` leaves here what asks of its API: a test calls it once the job has ended. */
const afterwards: { ask?: () => Promise<unknown>; atItsEnd?: Promise<unknown> } = {};

/** `departs` waits on `sent`: a test resolves it when it has caught the admission. */
const onItsWay: { sent: Promise<void>; caught: () => void } = {
  sent: Promise.resolve(),
  caught: () => undefined
};

/** A few turns of the event loop: messages posted before them have arrived. */
async function turns(n = 5): Promise<void> {
  for (let i = 0; i < n; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

/** How long `sessionHeld` waits: far over what an admission takes, well under Jest's timeout. */
const ADMISSION_WAIT_MS = 3000;

/**
 * Resolves once thread `at` of `w` (the first by default) was sent a session admitted: its turn
 * is held. Throws when `job` settles first or the wait runs out, so a session never admitted
 * fails the test and leaves no loop behind.
 */
async function sessionHeld(w: World, job: Promise<unknown> | undefined, at = 0): Promise<void> {
  let settled = false;
  const mark = (): void => {
    settled = true;
  };
  void job?.then(mark, mark);
  const deadline = Date.now() + ADMISSION_WAIT_MS;
  while (!w.loops[at]?.sent.some((m) => m.t === "session" && m.admitted.ok)) {
    if (settled) {
      throw new Error("the job ended before a session of it was admitted");
    }
    if (Date.now() > deadline) {
      throw new Error(`no session was admitted within ${ADMISSION_WAIT_MS} ms`);
    }
    await turns(1);
  }
}

interface World {
  deps: RouteServiceDeps;
  api: PlanningApiV1;
  /** The same API with no thread. */
  inline: PlanningApiV1;
  thread: RequestThread;
  loops: Loopback[];
}

let worlds: World[] = [];
afterEach(() => {
  worlds.forEach((w) => w.thread.stop());
  worlds = [];
});

function world(over: Partial<RouteServiceDeps> = {}, stopGraceMs?: number): World {
  const index = fixtureIndex();
  const levels = new WaterLevelService(
    parseConfig({ waterLevel: { source: "manual", height: 0.2, sigma: 0.05 } }),
    index,
    () => Promise.reject(new Error("offline"))
  );
  const loops: Loopback[] = [];
  const thread = new RequestThread(
    () => {
      const l = loopbackThread({ load: () => JOBS });
      loops.push(l);
      return l;
    },
    undefined,
    stopGraceMs
  );
  const base: RouteServiceDeps = {
    index,
    indexReason: undefined,
    config: parseConfig({}),
    vessel: () => ({ draft: 2.1, length: 12, beam: 4, airHeight: 16 }),
    waterLevel: planned(
      (start, end, at, area) => levels.over(start, end, at, NOW, area),
      () => levels.plan("low")
    ),
    highWater: planned(
      (start, end, at, area) => levels.highest(start, end, at, NOW, area),
      () => levels.plan("high")
    ),
    ownTracks: () => [
      {
        coordinates: [
          [22.005, 60.0102],
          [22.02, 60.0102]
        ],
        level: 0.1
      }
    ],
    getRoute: () => Promise.reject(new Error("no routes")),
    now: () => NOW,
    queue: new RequestQueue(),
    ...over
  };
  const deps = { ...base, thread: () => thread };
  const w: World = {
    deps,
    api: planningApi(() => deps, "signalk-underkeel test"),
    inline: planningApi(() => base, "signalk-underkeel test"),
    thread,
    loops
  };
  worlds.push(w);
  return w;
}

type Verdicts = Awaited<ReturnType<typeof JOBS.verdicts>>;

const job = (name: keyof typeof JOBS, args?: unknown) => ({ module: "/jobs.js", name, args });

const ROUTE = {
  route: {
    type: "LineString",
    coordinates: [
      [22.004, 60.01],
      [22.03, 60.01]
    ]
  },
  departure: new Date(NOW).toISOString(),
  speed: 3
};

const RANK = { ok: 0, marginal: 1, unverified: 2, fail: 3 } as const;

const point = fc.tuple(
  fc.double({ min: 22.0, max: 22.04, noNaN: true }),
  fc.double({ min: 59.985, max: 60.015, noNaN: true })
);
const small = fc
  .tuple(point, fc.double({ min: 0.0002, max: 0.004, noNaN: true }))
  .map(([p, d]): [LonLat, LonLat] => [p, [p[0] + 2 * d, p[1] + d]]);

describe("a hosted job's session", () => {
  test("answers every box, leg, raster and object as a session on the server's thread", async () => {
    const w = world();
    for (const draft of [undefined, 1.2, 3.6]) {
      const asked: Asked = {
        params: { ...PARAMS, ...(draft !== undefined && { draft }), airHeight: 20 },
        boxes: fc.sample(small, { numRuns: 150, seed: 7 }),
        legs: fc.sample(small, { numRuns: 150, seed: 11 })
      };
      const here = await JOBS.verdicts({ api: w.inline, signal: NEVER }, asked);
      const there = await w.api.offload?.(job("verdicts", asked), NEVER);
      expect(there).toEqual({ ok: true, value: here });
      expect(here.ok && here.value.work).toBeGreaterThan(0);
      const statuses = new Set(here.ok ? here.value.boxes.map((b) => b.status) : []);
      expect(statuses.size).toBeGreaterThan(1);
    }
    expect(w.loops).toHaveLength(1);
  });

  test("charges a raster block to its scope as a session on the server's thread does", async () => {
    const w = world();
    const asked: Asked = { params: PARAMS, boxes: [], legs: [] };
    // Twice each: the second job's first read finds the block kept, and is charged as the first.
    for (let k = 0; k < 2; k++) {
      const here = await JOBS.scoped({ api: w.inline, signal: NEVER }, asked);
      expect(here).toEqual([expect.any(Number), QUERY_WORK]);
      expect(here[0]).toBeGreaterThan(QUERY_WORK);
      expect(await w.api.offload?.(job("scoped", asked), NEVER)).toEqual({ ok: true, value: here });
    }
  });

  test("is refused as on the server's thread: bad parameters, no draft, no index", async () => {
    const w = world();
    for (const params of [
      { ...PARAMS, speed: -1 },
      { ...PARAMS, until: NOW - 1 }
    ]) {
      const asked = { params, boxes: [], legs: [] };
      const here = await JOBS.verdicts({ api: w.inline, signal: NEVER }, asked);
      expect(here).toMatchObject({ ok: false, status: 400 });
      expect(await w.api.offload?.(job("verdicts", asked), NEVER)).toEqual({
        ok: true,
        value: here
      });
    }
    const asked = { params: PARAMS, boxes: [], legs: [] };
    const draftless = world({ vessel: () => undefined });
    expect(await draftless.api.offload?.(job("verdicts", asked), NEVER)).toEqual({
      ok: true,
      value: { ok: false, status: 422, error: "vessel draft not configured" }
    });
    const empty = world({ index: undefined, indexReason: "building the index" });
    expect(await empty.api.offload?.(job("verdicts", asked), NEVER)).toEqual({
      ok: true,
      value: { ok: false, status: 503, error: "building the index" }
    });
  });

  test("holds its turn in the request queue until it ends, and each in turn", async () => {
    const w = world();
    const order: string[] = [];
    const run = w.deps.queue.run.bind(w.deps.queue);
    w.deps.queue.run = (signal, work, share) =>
      run(
        signal,
        async (s, away) => {
          order.push("in");
          try {
            return await work(s, (job) => {
              order.push("away");
              return away(job);
            });
          } finally {
            order.push("out");
          }
        },
        share
      );
    const r = await w.api.offload?.(job("twice", ROUTE), NEVER);
    expect(r).toEqual({
      ok: true,
      value: {
        first: { ok: true, value: 32 },
        status: 200,
        thrown: "box over 25 km²",
        second: { ok: true, value: "ok" }
      }
    });
    // Two sessions and the check between them, then the session that threw: each turn's work
    // is in the request thread, so a query asked meanwhile need not wait for it.
    expect(order).toEqual(Array.from({ length: 4 }, () => ["in", "away", "out"]).flat());
  });
});

describe("the wait for a session's admission", () => {
  test("ends with an error when the job ends without one, and when none comes in time", async () => {
    const w = world();
    const idle = w.api.offload?.(job("idles"), NEVER);
    await expect(sessionHeld(w, idle)).rejects.toThrow(/ended before a session/);
    const now = jest.spyOn(Date, "now");
    try {
      let at = NOW;
      now.mockImplementation(() => (at += 1000));
      await expect(sessionHeld(world(), undefined)).rejects.toThrow(/within 3000 ms/);
    } finally {
      now.mockRestore();
    }
  });
});

describe("a hosted job", () => {
  test("has the API's answers, the route check service's reply, and no prepare", async () => {
    const box: [number, number, number, number] = [21.9, 59.9, 22.2, 60.1];
    const w = world({ chartBox: () => box });
    const r = await w.api.offload?.(job("about", ROUTE), NEVER);
    expect(r).toEqual({
      ok: true,
      value: {
        version: 1,
        provider: "signalk-underkeel test",
        features: ["objects", "raster"],
        unavailable: undefined,
        coverage: box,
        defaults: w.api.defaults(),
        check: await routeCheck(ROUTE, w.deps),
        prepare: { ok: false, status: 501, error: expect.stringMatching(/server's thread/) }
      }
    });
  });

  test("on an index saved with a box has that box for its coverage before the box service reports one", async () => {
    const box: [number, number, number, number] = [21.9, 59.9, 22.2, 60.1];
    const w = world({ indexBox: () => box });
    // As `prepare` takes it: not a whole index, on either thread.
    expect(w.api.coverage()).toEqual(box);
    const r = await w.api.offload?.(job("about", ROUTE), NEVER);
    expect(r).toMatchObject({ ok: true, value: { coverage: box } });
  });

  test("over a prepared index has that index's coverage and services", async () => {
    const box: [number, number, number, number] = [21.9, 59.9, 22.2, 60.1];
    const w = world({ chartBox: () => box });
    const prepared = await w.api.prepare([22.0, 59.98, 22.04, 60.02], NEVER);
    if (!prepared.ok) {
      throw new Error(prepared.error);
    }
    const r = await prepared.value.offload?.(job("about", ROUTE), NEVER);
    expect(r).toMatchObject({ ok: true, value: { coverage: box, check: { status: 200 } } });
    const asked: Asked = {
      params: { ...PARAMS, draft: 1.7 },
      boxes: fc.sample(small, { numRuns: 20, seed: 3 }),
      legs: []
    };
    expect(await prepared.value.offload?.(job("verdicts", asked), NEVER)).toEqual({
      ok: true,
      value: await JOBS.verdicts({ api: w.inline, signal: NEVER }, asked)
    });
  });

  test("answers 501, and nothing runs, with no thread or a water level it cannot be given", async () => {
    const w = world();
    expect(await w.inline.offload?.(job("fails"), NEVER)).toMatchObject({ ok: false, status: 501 });
    const bare = world({ waterLevel: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }) });
    expect(await bare.api.offload?.(job("fails"), NEVER)).toMatchObject({
      ok: false,
      status: 501,
      error: expect.stringMatching(/water-level source/)
    });
    const high = world({ highWater: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }) });
    expect(await high.api.offload?.(job("fails"), NEVER)).toMatchObject({ ok: false, status: 501 });
    const off = new RequestThread(() => undefined);
    const none = planningApi(() => ({ ...w.deps, thread: () => off }), "test");
    expect(await none.offload?.(job("fails"), NEVER)).toMatchObject({ ok: false, status: 501 });
    expect([...w.loops, ...bare.loops, ...high.loops]).toHaveLength(0);
    expect(w.api.features).toContain("offload");
  });

  test("that throws, or names no function, answers 500 with the reason", async () => {
    const w = world();
    expect(await w.api.offload?.(job("fails"), NEVER)).toEqual({
      ok: false,
      status: 500,
      error: "the plan broke"
    });
    expect(await w.api.offload?.(job("notAFunction"), NEVER)).toEqual({
      ok: false,
      status: 500,
      error: "/jobs.js has no function notAFunction"
    });
    const unnamed = await w.api.offload?.({ module: "/jobs.js", args: 1 }, NEVER);
    expect(unnamed).toMatchObject({ status: 500, error: "/jobs.js has no function default" });
    const uncloned = await w.api.offload?.(
      job("fails", () => 1),
      NEVER
    );
    expect(uncloned).toEqual({
      ok: false,
      status: 501,
      error: "the job cannot be copied to the thread"
    });
  });

  test("that throws a value with no text answers 500, and the thread goes on", async () => {
    const w = world();
    expect(await w.api.offload?.(job("failsBare"), NEVER)).toEqual({
      ok: false,
      status: 500,
      error: "a thrown value that has no text"
    });
    expect(await w.api.offload?.(job("idles"), NEVER)).toEqual({ ok: true, value: "idle" });
    expect(w.loops).toHaveLength(1);
  });

  test("whose session's job throws a value that cannot be asked what it is answers 500, and the thread goes on", async () => {
    const w = world();
    expect(await w.api.offload?.(job("failsUnasked"), NEVER)).toEqual({
      ok: false,
      status: 500,
      error: "a thrown value that has no text"
    });
    // The session gave its turn back: the queue is free.
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    expect(await w.api.offload?.(job("idles"), NEVER)).toEqual({ ok: true, value: "idle" });
    expect(w.loops).toHaveLength(1);
  });

  test("whose signal was aborted with an error that has no message is answered 503 from within a session", async () => {
    const w = world();
    const r = await Promise.race([
      w.api.offload?.(job("blank", ROUTE), NEVER),
      new Promise((resolve) => setTimeout(() => resolve("unanswered"), 1000))
    ]);
    expect(r).toEqual({
      ok: true,
      value: { ok: true, value: [{ ok: false, status: 503, error: "undefined" }, 503] }
    });
  });

  test("aborted on its way to the thread answers 503, and its function is not called", async () => {
    const w = world();
    // The thread is up, so the next job is posted before `offload` returns.
    expect(await w.api.offload?.(job("counted"), NEVER)).toEqual({ ok: true, value: "called" });
    const before = calls.n;
    const ctl = new AbortController();
    const asked = w.api.offload?.(job("counted"), ctl.signal);
    ctl.abort(new Error("changed my mind"));
    expect(await asked).toEqual({ ok: false, status: 503, error: "changed my mind" });
    await turns();
    expect(calls.n).toBe(before);
    expect(w.loops[0]?.sent.filter((m) => m.t === "host")).toHaveLength(2);
  });

  test("aborted as its job is copied to the thread answers 503, its flag set before it is posted", async () => {
    const w = world();
    expect(await w.api.offload?.(job("counted"), NEVER)).toEqual({ ok: true, value: "called" });
    const before = calls.n;
    const loop = w.loops[0];
    const post = loop?.postMessage.bind(loop);
    const flags: number[] = [];
    if (loop && post) {
      // The job's flag as it stands once the job is posted: the thread may take it from then.
      loop.postMessage = (m) => {
        post(m);
        if (m.t === "host") {
          flags.push(Atomics.load(new Int32Array(m.abort), 0));
        }
      };
    }
    /** Arguments that abort their request's signal when read, as a copy of them reads them. */
    const quitting = (read: unknown): [unknown, AbortSignal] => {
      const c = new AbortController();
      const args = {
        get read(): unknown {
          c.abort(new Error("given up in the copy"));
          return read;
        }
      };
      return [args, c.signal];
    };
    const gone = { ok: false, status: 503, error: "given up in the copy" };
    const [copied, first] = quitting(1);
    expect(await w.api.offload?.(job("counted", copied), first)).toEqual(gone);
    expect(flags).toEqual([1]);
    // Not copied at all, with a function among them: 503 all the same, never "run it yourself".
    const [uncopied, second] = quitting(() => 1);
    expect(await w.api.offload?.(job("counted", uncopied), second)).toEqual(gone);
    await turns();
    expect(calls.n).toBe(before);
  });

  test("aborted as its job fails to be copied leaves no grace timer to give up the worker after", async () => {
    const grace = 100;
    const w = world({}, grace);
    expect(await w.api.offload?.(job("counted"), NEVER)).toEqual({ ok: true, value: "called" });
    const c = new AbortController();
    const args = {
      get read(): unknown {
        c.abort(new Error("given up in the copy"));
        return () => 1;
      }
    };
    expect(await w.api.offload?.(job("counted", args), c.signal)).toMatchObject({ status: 503 });
    // A job posted after it, still pausing when that job's grace would have run out.
    const client = new AbortController();
    const pending = w.api.offload?.(job("waits"), client.signal);
    await sessionHeld(w, pending);
    const wait = new Promise((resolve) => setTimeout(() => resolve("still running"), 3 * grace));
    expect(await Promise.race([pending, wait])).toBe("still running");
    expect(w.loops).toHaveLength(1);
    client.abort(new Error("client went away"));
    expect(await pending).toEqual({ ok: false, status: 503, error: "client went away" });
  });

  test.each([
    ["copied", 1],
    ["not copied, a function among them", () => 1]
  ])(
    "whose arguments stop the plugin as they are read ends with the thread (%s)",
    async (_, read) => {
      const w = world();
      expect(await w.api.offload?.(job("counted"), NEVER)).toEqual({ ok: true, value: "called" });
      const before = calls.n;
      const args = {
        get read(): unknown {
          w.thread.stop();
          return read;
        }
      };
      const pending = w.api.offload?.(job("counted", args), NEVER);
      // Known to the thread's keeper before it is posted, so the stop ends it: never left waiting.
      expect(await Promise.race([pending, turns().then(() => "left waiting")])).toEqual({
        ok: false,
        status: 503,
        error: "the request thread stopped (plugin stopped); try again"
      });
      await turns();
      expect(calls.n).toBe(before);
    }
  );

  test("whose session or route check is asked under a signal aborted already answers 503 before it is looked at", async () => {
    const w = world();
    const gone = { ok: false, status: 503, error: "given up before" };
    const each = [gone, gone, { status: 503, body: { errors: ["given up before"] } }];
    expect(await w.api.offload?.(job("givenUp"), NEVER)).toEqual({
      ok: true,
      value: { outside: each, within: { ok: true, value: each }, live: 400 }
    });
    // None of the six was posted: the one session that ran, and the live route check.
    const answered = w.loops[0]?.sent.filter((m) => m.t === "session" || m.t === "reply");
    expect(answered?.map((m) => m.t)).toEqual(["session", "reply"]);
  });

  test("whose route check or session is given up as its request is copied does not wait out the queue", async () => {
    const w = world();
    let leave = (): void => undefined;
    const left = new Promise<void>((resolve) => (leave = resolve));
    const holder = w.deps.queue.run(NEVER, async () => {
      await left;
      return { status: 200, body: null };
    });
    const pending = w.api.offload?.(job("quitsInCopy"), NEVER);
    // Both are answered while another request holds the queue's turn.
    const first = await Promise.race([pending, turns(200).then(() => "waited for the turn")]);
    leave();
    await holder;
    await pending;
    expect(first).toEqual({
      ok: true,
      value: [
        { status: 503, body: { errors: ["given up in the copy"] } },
        { ok: false, status: 503, error: "given up in the copy" }
      ]
    });
  });

  test("whose value cannot be copied to the server's thread answers 500, and the thread goes on", async () => {
    const w = world();
    expect(await w.api.offload?.(job("handsBack"), NEVER)).toEqual({
      ok: false,
      status: 500,
      error: expect.stringMatching(/^the job's value cannot be copied to the server's thread: /)
    });
    expect(await w.api.offload?.(job("idles"), NEVER)).toEqual({ ok: true, value: "idle" });
    expect(w.loops).toHaveLength(1);
  });

  test("aborted in a session answers 503 with the reason, and the queue is free again", async () => {
    const w = world();
    const client = new AbortController();
    const pending = w.api.offload?.(job("waits"), client.signal);
    await sessionHeld(w, pending);
    client.abort(new Error("client went away"));
    expect(await pending).toEqual({ ok: false, status: 503, error: "client went away" });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("aborted before it is asked answers 503, thread or none, and is never sent to one", async () => {
    const w = world();
    const early = new AbortController();
    early.abort(new Error("gone at once"));
    const gone = { ok: false, status: 503, error: "gone at once" };
    expect(await w.api.offload?.(job("idles"), early.signal)).toEqual(gone);
    // 501 would have the caller run it itself.
    expect(await w.inline.offload?.(job("idles"), early.signal)).toEqual(gone);
    // The thread posts nothing for one either: its function would be called before the abort
    // was heard there.
    const unasked = (): never => {
      throw new Error("not asked");
    };
    const serve = { snapshot: unasked, session: unasked, routeCheck: unasked };
    expect(await w.thread.host(job("idles"), serve, early.signal)).toEqual(gone);
    expect(w.loops).toHaveLength(0);
    const unnamed = new AbortController();
    unnamed.abort("no reason given");
    expect(await w.api.offload?.(job("idles"), unnamed.signal)).toEqual({
      ok: false,
      status: 503,
      error: "request aborted"
    });
  });

  test("aborted ends a session given a signal of its own too, and the queue is free again", async () => {
    const w = world();
    const client = new AbortController();
    const pending = w.api.offload?.(job("apart"), client.signal);
    await sessionHeld(w, pending);
    client.abort(new Error("client went away"));
    expect(await pending).toEqual({ ok: false, status: 503, error: "client went away" });
    // The session ended and gave up its turn: the next request is answered.
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("whose session's own signal aborts gets 503 for the session, as on the server's thread", async () => {
    const w = world();
    const here = await JOBS.gives({ api: w.inline, signal: NEVER });
    expect(here).toEqual({ ok: false, status: 503, error: "the search gave up" });
    expect(await w.api.offload?.(job("gives"), NEVER)).toEqual({ ok: true, value: here });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("that waits on its signal without a pause hears the abort", async () => {
    const w = world();
    const client = new AbortController();
    ears.heard = false;
    const listening = new Promise<void>((resolve) => (ears.listen = resolve));
    const pending = w.api.offload?.(job("listens"), client.signal);
    // The job is called and waits: an abort before that would be answered without it. A job
    // never called leaves this to Jest's timeout.
    await listening;
    client.abort(new Error("client went away"));
    expect(await pending).toEqual({ ok: false, status: 503, error: "client went away" });
    await turns();
    expect(ears.heard).toBe(true);
    expect(w.loops[0]?.sent.filter((m) => m.t === "stop")).toHaveLength(1);
  });

  test("that does not stop after its abort is given up with its worker, and the queue is free", async () => {
    const w = world({}, 200);
    // Three in a row, as many as the deaths that leave the thread off, and nothing between
    // them that ends well and would forgive a death.
    for (let at = 0; at < 3; at++) {
      const client = new AbortController();
      const pending = w.api.offload?.(job("hangs"), client.signal);
      await sessionHeld(w, pending, at);
      client.abort(new Error("client went away"));
      expect(await pending).toEqual({ ok: false, status: 503, error: "client went away" });
      const deadline = Date.now() + ADMISSION_WAIT_MS;
      while (w.thread.state() === "running" && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(w.thread.state()).toBe("idle");
    }
    // None was counted as a death: the next hosted job starts a fourth worker, not the server's
    // thread, and the queue is free.
    expect(await w.api.offload?.(job("idles"), NEVER)).toEqual({ ok: true, value: "idle" });
    expect(w.loops).toHaveLength(4);
    expect(w.loops[3]?.sent.filter((m) => m.t === "host")).toHaveLength(1);
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    expect(w.thread.state()).toBe("running");
  });

  test("whose session is refused for a full queue is told when to ask again; once one had a turn, the next waits", async () => {
    const w = world();
    const gates: (() => void)[] = [];
    const held: Promise<unknown>[] = [];
    // A job of another caller that holds its place until released.
    const hold = (): void => {
      const opened = new Promise<void>((resolve) => gates.push(resolve));
      held.push(w.deps.queue.run(NEVER, () => opened.then(() => ({ status: 200, body: null }))));
    };
    const release = async (): Promise<void> => {
      gates.splice(0).forEach((open) => open());
      await turns(20);
    };
    for (let i = 0; i <= MAX_WAITING; i++) {
      hold();
    }
    queueing.cleared = release;
    queueing.fill = () => {
      for (let i = 0; i < MAX_WAITING; i++) {
        hold();
      }
      return Promise.resolve();
    };
    // The first session ended: one of those runs and three wait; a fourth fills the places.
    queueing.between = async () => {
      await turns(20);
      hold();
    };
    queueing.asked = async () => {
      await turns(20);
      await release();
    };
    const r = await w.api.offload?.(job("resumes"), NEVER);
    expect(r).toEqual({
      ok: true,
      value: {
        refused: {
          ok: false,
          status: 503,
          error: `busy: ${MAX_WAITING} requests are waiting; try again shortly`,
          retryAfter: 2
        },
        first: { ok: true, value: expect.any(Number) },
        second: { ok: true, value: expect.any(Number) }
      }
    });
    expect((await Promise.all(held)).map((h) => (h as ApiReply).status)).toEqual(
      Array.from({ length: 2 * MAX_WAITING + 2 }, () => 200)
    );
  });

  test("that ends with a session queued leaves the queue free, and the session never runs", async () => {
    const w = world();
    let turnsTaken = 0;
    const run = w.deps.queue.run.bind(w.deps.queue);
    w.deps.queue.run = (signal, work, share) =>
      run(
        signal,
        (s, away) => {
          turnsTaken++;
          return work(s, away);
        },
        share
      );
    expect(await w.api.offload?.(job("leaves"), NEVER)).toEqual({ ok: true, value: "left" });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    // The session that held the turn and the check: the one that waited was refused.
    expect(turnsTaken).toBe(2);
    const refused = w.loops[0]?.sent.flatMap((m) =>
      m.t === "session" && !m.admitted.ok ? [m.admitted.error] : []
    );
    expect(refused).toEqual(["the job ended"]);
  });

  test("that has ended answers 503 to what is asked of its API after, and nothing waits", async () => {
    const w = world();
    expect(await w.api.offload?.(job("lingers", ROUTE), NEVER)).toEqual({
      ok: true,
      value: "left"
    });
    const sent = w.loops[0]?.sent.length;
    // The server's thread answers nothing asked for a job that is over: the thread must.
    const answered = (asked: Promise<unknown> | undefined): Promise<unknown> =>
      Promise.race([asked, turns(20).then(() => "unanswered")]);
    const ended = [
      { status: 503, body: { errors: ["the job ended"] } },
      { ok: false, status: 503, error: "the job ended" }
    ];
    // Asked by a listener of the job's signal, which aborts as the job ends.
    expect(await answered(afterwards.atItsEnd)).toEqual(ended);
    expect(await answered(afterwards.ask?.())).toEqual([ended, ended]);
    await turns();
    expect(w.loops[0]?.sent.length).toBe(sent);
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("whose session or route check is cancelled by its own signal goes on, as on the server's thread", async () => {
    const w = world();
    const here = await JOBS.cancels({ api: w.inline, signal: NEVER }, ROUTE);
    expect(here).toMatchObject({
      first: { ok: true },
      held: [
        { ok: false, status: 503, error: "given up before" },
        { status: 503, body: { errors: ["given up before"] } }
      ],
      queued: [
        { ok: false, status: 503, error: "no longer wanted" },
        { status: 503, body: { errors: ["no longer wanted"] } }
      ],
      before: [
        { ok: false, status: 503, error: "given up before" },
        { status: 503, body: { errors: ["given up before"] } }
      ],
      after: { ok: true }
    });
    expect(await w.api.offload?.(job("cancels", ROUTE), NEVER)).toEqual({ ok: true, value: here });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("whose session's job asks the queue for more is refused at once, and the queue is free again", async () => {
    const w = world();
    let turnsTaken = 0;
    const run = w.deps.queue.run.bind(w.deps.queue);
    w.deps.queue.run = (signal, work, share) =>
      run(
        signal,
        (s, away) => {
          turnsTaken++;
          return work(s, away);
        },
        share
      );
    const nested = expect.stringMatching(/^asked from within a session's job: it would wait/);
    // Awaited by the job that holds the turn, either would wait for itself: here they would
    // not end, which is why this job is not run against the API on this thread.
    expect(await w.api.offload?.(job("nests", ROUTE), NEVER)).toEqual({
      ok: true,
      value: {
        within: {
          ok: true,
          value: [
            { status: 409, body: { errors: [nested] } },
            { ok: false, status: 409, error: nested }
          ]
        },
        after: 200
      }
    });
    // The session and the check after it: the two asked within it never reached the queue.
    expect(turnsTaken).toBe(2);
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });

  test("whose session is cancelled on its admission's way still takes the index and soundings sent with it", async () => {
    const w = world();
    const leg: [LonLat, LonLat] = [
      [22.004, 60.0102],
      [22.012, 60.0102]
    ];
    const overtaken = async (): Promise<unknown> => {
      const here = await JOBS.overtaken({ api: w.inline, signal: NEVER }, leg);
      expect(here.next.ok).toBe(true);
      // The cancelled admission carried what the thread lacked: the next one finds it there.
      expect(await w.api.offload?.(job("overtaken", leg), NEVER)).toEqual({
        ok: true,
        value: {
          cancelled: { ok: false, status: 503, error: "given up on the way" },
          next: here.next
        }
      });
      return here.next;
    };
    const charted = await overtaken();
    // An own sounding of 1 m on the leg, sent with the next cancelled admission.
    const store = w.deps.index?.pyramid;
    if (!store) {
      throw new Error("the world has no index");
    }
    const { x, y } = tileAt(store.adjustZoom, ...toMercator(22.008, 60.0102));
    const key = tileKey(store.adjustZoom, x, y);
    const before = store.adjustments.get(key);
    try {
      store.adjustments.set(key, {
        dMin: 1,
        sigmaD: 0.2,
        sigmaP: 5,
        flags: 0,
        cellRef: 0
      } as never);
      expect(await overtaken()).not.toEqual(charted);
    } finally {
      // The index is the file's one fixture: the sounding leaves it as it was found.
      if (before) {
        store.adjustments.set(key, before);
      } else {
        store.adjustments.delete(key);
      }
    }
    const sent = w.loops[0]?.sent.flatMap((m) =>
      m.t === "session" && m.admitted.ok
        ? [[m.admitted.index.mount !== undefined, m.admitted.index.adjust?.set.length]]
        : []
    );
    expect(sent).toEqual([
      [true, 0],
      [false, undefined],
      [false, 1],
      [false, undefined]
    ]);
    expect(store.adjustments.size).toBe(0);
  });

  test("is sent the boat's own tracks only when the list changed, and lists them each time", async () => {
    const a: OwnTrack = {
      coordinates: [
        [22.005, 60.0102],
        [22.02, 60.0102]
      ],
      level: 0.1
    };
    const b: OwnTrack = {
      coordinates: [
        [22.01, 60.0],
        [22.02, 60.0]
      ],
      level: 0.1
    };
    let tracks: OwnTrack[] = [a];
    const w = world({ ownTracks: () => tracks });
    const listed = async (name: "tracked" | "overtakes" = "tracked"): Promise<unknown> => {
      const here = await JOBS.tracked({ api: w.inline, signal: NEVER });
      expect(await w.api.offload?.(job(name), NEVER)).toEqual({ ok: true, value: here });
      return here;
    };
    expect(await listed()).toEqual({ ok: true, value: [a.coordinates] });
    // The same list: the second admission brings none, and the session lists it still.
    expect(await listed()).toEqual({ ok: true, value: [a.coordinates] });
    // A sounding makes a new list.
    tracks = [b];
    expect(await listed()).toEqual({ ok: true, value: [b.coordinates] });
    expect(await listed()).toEqual({ ok: true, value: [b.coordinates] });
    // One brought by an admission whose session was cancelled on the way is held all the same.
    tracks = [a, b];
    expect(await listed("overtakes")).toEqual({ ok: true, value: [a.coordinates, b.coordinates] });
    const brought = (l: Loopback | undefined): unknown =>
      l?.sent.flatMap((m) => (m.t === "session" && m.admitted.ok ? [m.admitted.desc.tracks] : []));
    expect(brought(w.loops[0])).toEqual([[a], undefined, [b], undefined, [a, b], undefined]);
    // A thread started anew holds none.
    w.loops[0]?.die();
    expect(await listed()).toEqual({ ok: true, value: [a.coordinates, b.coordinates] });
    expect(brought(w.loops[1])).toEqual([[a, b]]);
  });

  test("whose session's index cannot be opened answers 503, and the index is sent again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const w = world({ index: loadChartIndex(dir) });
      const file = path.join(dir, "pyramid.bin");
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
      const asked = { params: PARAMS, boxes: [], legs: [] };
      for (let i = 0; i < 2; i++) {
        expect(await w.api.offload?.(job("verdicts", asked), NEVER)).toEqual({
          ok: true,
          value: { ok: false, status: 503, error: expect.stringMatching(/pyramid/) }
        });
      }
      const offers = w.loops[0]?.sent.flatMap((m) =>
        m.t === "session" && m.admitted.ok ? [m.admitted.index.mount !== undefined] : []
      );
      expect(offers).toEqual([true, true]);
      expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("that ends on its session's admission's way: an index the thread then cannot open is sent again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const w = world({ index: loadChartIndex(dir) });
      const file = path.join(dir, "pyramid.bin");
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
      expect(await w.api.offload?.(job("idles"), NEVER)).toEqual({ ok: true, value: "idle" });
      // The admission is kept back until the job has ended on the server's thread.
      const loop = w.loops[0] as Loopback;
      const post = loop.postMessage.bind(loop);
      let late: ToThread | undefined;
      onItsWay.sent = new Promise((resolve) => (onItsWay.caught = resolve));
      loop.postMessage = (m) => {
        if (m.t === "session" && m.admitted.ok && !late) {
          late = m;
          onItsWay.caught();
        } else {
          post(m);
        }
      };
      expect(await w.api.offload?.(job("departs"), NEVER)).toEqual({ ok: true, value: "left" });
      post(late as ToThread);
      // The thread could not open it and said so after its job was over: it is offered again,
      // not asked for as held.
      expect(await w.api.offload?.(job("mounts"), NEVER)).toEqual({
        ok: true,
        value: { ok: false, status: 503, error: expect.stringMatching(/replaced/) }
      });
      const offers = loop.sent.flatMap((m) =>
        m.t === "session" && m.admitted.ok ? [m.admitted.index.mount !== undefined] : []
      );
      expect(offers).toEqual([true, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("whose session's index file is replaced under it reads nothing safer, and the index is sent again", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const w = world({ index: loadChartIndex(dir) });
      // Mounted in the thread, none of its blocks read yet.
      expect(await w.api.offload?.(job("mounts"), NEVER)).toMatchObject({ value: { ok: true } });
      const file = path.join(dir, "pyramid.bin");
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
      const asked: Asked = {
        params: PARAMS,
        boxes: fc.sample(small, { numRuns: 40, seed: 5 }),
        legs: []
      };
      const under = await w.api.offload?.<Awaited<ReturnType<typeof JOBS.verdicts>>>(
        job("verdicts", asked),
        NEVER
      );
      const boxes = under?.ok && under.value.ok ? under.value.value.boxes : [];
      expect(boxes).toHaveLength(40);
      // Its blocks are not to be had: every box reads their stand-ins, none safer than charted.
      const whole = await JOBS.verdicts({ api: world().inline, signal: NEVER }, asked);
      const charted = whole.ok ? whole.value.boxes : [];
      const ranks = boxes.map((b, i) => [RANK[b.status], RANK[(charted[i] as typeof b).status]]);
      expect(ranks.filter(([now, was]) => (now as number) < (was as number))).toEqual([]);
      expect(ranks.some(([now, was]) => (now as number) > (was as number))).toBe(true);
      // The thread let the index go: the next session offers it, and is refused the mount.
      expect(await w.api.offload?.(job("mounts"), NEVER)).toEqual({
        ok: true,
        value: { ok: false, status: 503, error: expect.stringMatching(/replaced/) }
      });
      const offers = w.loops[0]?.sent.flatMap((m) =>
        m.t === "session" && m.admitted.ok ? [m.admitted.index.mount !== undefined] : []
      );
      expect(offers).toEqual([true, false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["once the thread has taken the index mounted since", false],
    ["while the index mounted since is on its way to the thread", true]
  ])(
    "whose session outlives the mount it ran on, and ends %s, leaves that index as held",
    async (_, early) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
      try {
        saveChartIndex(dir, fixtureIndex());
        const file = path.join(dir, "pyramid.bin");
        // A time the file can be given again: a mount knows its file by inode, size and mtime.
        const at = new Date("2026-10-18T06:00:00Z");
        fs.utimesSync(file, at, at);
        const whole = fs.readFileSync(file);
        const w = world({ index: loadChartIndex(dir) });
        gate.opened = new Promise((resolve) => (gate.open = resolve));
        expect(await w.api.offload?.(job("stays"), NEVER)).toEqual({ ok: true, value: "left" });
        // The file is replaced, and a session that reads its blocks loses the mount.
        fs.writeFileSync(file, Buffer.concat([whole, Buffer.alloc(8)]));
        const asked: Asked = {
          params: PARAMS,
          boxes: fc.sample(small, { numRuns: 40, seed: 5 }),
          legs: []
        };
        expect(await w.api.offload?.(job("verdicts", asked), NEVER)).toMatchObject({ ok: true });
        // The file is as it was again, as after a commit undone: the index is mounted anew.
        fs.writeFileSync(file, whole);
        fs.utimesSync(file, at, at);
        const loop = w.loops[0];
        const post = loop?.postMessage.bind(loop);
        if (loop && post && early) {
          // The first session ends as the index is posted again, before the thread takes it.
          loop.postMessage = (m) => {
            post(m);
            if (m.t === "session" && m.admitted.ok && m.admitted.index.mount) {
              gate.open();
            }
          };
        }
        expect(await w.api.offload?.(job("mounts"), NEVER)).toMatchObject({ value: { ok: true } });
        // The first session ends, on the mount that was lost. The one made since stays held.
        gate.open();
        await turns();
        expect(await w.api.offload?.(job("mounts"), NEVER)).toMatchObject({ value: { ok: true } });
        const offers = w.loops[0]?.sent.flatMap((m) =>
          m.t === "session" && m.admitted.ok ? [m.admitted.index.mount !== undefined] : []
        );
        expect(offers).toEqual([true, false, true, false]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );

  test("whose session waited in the queue runs on the index in use when its turn came", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const w = world();
      let index: RouteServiceDeps["index"] = loadChartIndex(dir);
      let indexReason: string | undefined;
      const api = planningApi(() => ({ ...w.deps, index, indexReason }), "test");
      const asked: Asked = {
        params: PARAMS,
        boxes: fc.sample(small, { numRuns: 20, seed: 3 }),
        legs: fc.sample(small, { numRuns: 20, seed: 4 })
      };
      let offload = api.offload;
      /** Asks the job while another request holds the turn, and changes the index meanwhile. */
      const across = async (change: () => void) => {
        const queue = w.deps.queue;
        let leave = (): void => undefined;
        const left = new Promise<void>((resolve) => (leave = resolve));
        const holder = queue.run(NEVER, async () => {
          await left;
          return { status: 200, body: null };
        });
        const run = queue.run.bind(queue);
        const waiting = new Promise<void>((resolve) => {
          queue.run = (signal, work) => {
            queue.run = run;
            resolve();
            return run(signal, work);
          };
        });
        const pending = offload?.<Verdicts>(job("verdicts", asked), NEVER);
        await waiting;
        change();
        leave();
        await holder;
        return pending;
      };
      const here = await JOBS.verdicts({ api: w.inline, signal: NEVER }, asked);
      expect(here.ok).toBe(true);
      // A new build replaced the file of the index the session was admitted on.
      const swapped = await across(() => {
        const file = path.join(dir, "pyramid.bin");
        fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
        index = w.deps.index;
      });
      expect(swapped?.ok && swapped.value).toEqual(here);
      // None in use when the turn comes: refused with the reason, and nothing sent to run.
      const none = await across(() => {
        index = undefined;
        indexReason = "the chart box is being rebuilt";
      });
      expect(none).toEqual({
        ok: true,
        value: { ok: false, status: 503, error: "the chart box is being rebuilt" }
      });
      // A whole index prepared for a region, and a chart box off the region named at the turn
      // while that index is still the one in use: served.
      index = w.deps.index;
      indexReason = undefined;
      let chartBox: [number, number, number, number] | undefined;
      const boxed = planningApi(() => ({ ...w.deps, index, chartBox: () => chartBox }), "test");
      const prepared = await boxed.prepare([22.0, 59.98, 22.04, 60.02], NEVER);
      if (!prepared.ok) {
        throw new Error(prepared.error);
      }
      offload = prepared.value.offload;
      const named = await across(() => {
        chartBox = [10, 50, 10.2, 50.1];
      });
      expect(named?.ok && named.value).toEqual(here);
      // The index built in that box in use at the turn: refused, and nothing sent to run.
      const moved = await across(() => {
        index = { ...fixtureIndex() };
      });
      expect(moved).toEqual({
        ok: true,
        value: { ok: false, status: 503, error: expect.stringMatching(/no longer covers/) }
      });
      const sessions = w.loops[0]?.sent.filter((m) => m.t === "session" && m.admitted.ok);
      expect(sessions).toHaveLength(2);
      expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("over a planning box runs on that box, and is refused once the box is released, also as it waits", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-offload-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      // The chart box in use is off the region, so `prepare` asks for a planning box.
      const w = world({ chartBox: () => [10, 50, 10.2, 50.1] });
      const bbox: [number, number, number, number] = [21.9, 59.9, 22.2, 60.1];
      const box = { live: true, read: 0, refused: 0 };
      const held = {
        region: [22.0, 59.98, 22.04, 60.02],
        bbox,
        parts: undefined,
        index: loadChartIndex(dir),
        get live() {
          return box.live;
        },
        begin: () => (box.live ? ++box.read > 0 : ++box.refused < 0),
        end: () => undefined,
        // One handle, the last out at its release: live while the box is.
        claim: () => ({
          get live() {
            return box.live;
          },
          release: () => true
        })
      };
      const boxes = {
        prepare: () => Promise.resolve({ ok: true, held }),
        current: () => (box.live ? held : undefined),
        release: () => void (box.live = false),
        touch: () => undefined
      } as unknown as PlanningBoxes;
      const api = planningApi(
        () => w.deps,
        "test",
        () => boxes
      );
      const prepared = await api.prepare([22.0, 59.98, 22.04, 60.02], NEVER);
      if (!prepared.ok) {
        throw new Error(prepared.error);
      }
      const { offload } = prepared.value;
      const asked: Asked = { params: PARAMS, boxes: [], legs: [] };
      // The box's index, counted as read on the box: the one read from a file, where the one in
      // use is not. And the box's coverage.
      expect(await offload?.(job("verdicts", asked), NEVER)).toMatchObject({
        ok: true,
        value: { ok: true }
      });
      expect(box.read).toBe(1);
      const admitted = w.loops[0]?.sent.flatMap((m) =>
        m.t === "session" && m.admitted.ok ? [m.admitted.index] : []
      );
      expect(admitted?.map((i) => i.mount && "file" in i.mount.pyramid)).toEqual([true]);
      const about = await offload?.(job("about", ROUTE), NEVER);
      expect(about).toMatchObject({ ok: true, value: { coverage: bbox, check: { status: 200 } } });
      // Released while the job's session waits for its turn: refused, and no other index serves.
      const released = {
        ok: true,
        value: { ok: false, status: 503, error: "the planning box was released; prepare it again" }
      };
      const queue = w.deps.queue;
      let leave = (): void => undefined;
      const left = new Promise<void>((resolve) => (leave = resolve));
      const holder = queue.run(NEVER, async () => {
        await left;
        return { status: 200, body: null };
      });
      // Admitted on the live box and in the queue behind the holder before the box is released.
      const run = queue.run.bind(queue);
      const queued = new Promise<void>((resolve) => {
        queue.run = (signal, work) => {
          queue.run = run;
          resolve();
          return run(signal, work);
        };
      });
      const waiting = offload?.(job("verdicts", asked), NEVER);
      await queued;
      boxes.release();
      leave();
      expect(await waiting).toEqual(released);
      await holder;
      // Refused at its turn by its handle, before the box counts it as a reader: the session and
      // the route check before it were counted, this one never.
      expect(box).toEqual({ live: false, read: 2, refused: 0 });
      // Released before the job is asked: the same, refused at admission.
      expect(await offload?.(job("verdicts", asked), NEVER)).toEqual(released);
      expect(box).toEqual({ live: false, read: 2, refused: 0 });
      expect(w.loops[0]?.sent.filter((m) => m.t === "session" && m.admitted.ok)).toHaveLength(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("whose route check or session cannot be copied to the server's thread gets 400, and goes on", async () => {
    const w = world();
    const r = await w.api.offload?.(job("uncopied", ROUTE), NEVER);
    expect(r).toEqual({
      ok: true,
      value: {
        check: {
          status: 400,
          body: { errors: [expect.stringMatching(/^the route check body cannot be copied/)] }
        },
        session: {
          ok: false,
          status: 400,
          error: expect.stringMatching(/^the session parameters cannot be copied/)
        },
        // Nothing is left listening on the signal they were asked under.
        listening: 0,
        after: 200
      }
    });
    // Neither was posted: the server's thread answered one request of the job, the last.
    expect(w.loops[0]?.sent.filter((m) => m.t === "reply" || m.t === "session")).toHaveLength(1);
  });

  test("whose session's admission cannot be posted is refused, and the index stays held", async () => {
    const w = world();
    expect(await w.api.offload?.(job("mounts"), NEVER)).toMatchObject({ value: { ok: true } });
    const loop = w.loops[0] as Loopback;
    const post = loop.postMessage.bind(loop);
    let refused = true;
    loop.postMessage = (m) => {
      if (refused && m.t === "session" && m.admitted.ok) {
        refused = false;
        throw new Error("could not be cloned");
      }
      post(m);
    };
    expect(await w.api.offload?.(job("mounts"), NEVER)).toEqual({
      ok: true,
      value: { ok: false, status: 503, error: "the session could not be handed over" }
    });
    expect(await w.api.offload?.(job("mounts"), NEVER)).toMatchObject({ value: { ok: true } });
    // The thread has the index from the first session: it is not sent a second time.
    const offers = loop.sent.flatMap((m) =>
      m.t === "session" && m.admitted.ok ? [m.admitted.index.mount !== undefined] : []
    );
    expect(offers).toEqual([true, false]);
  });

  test("lost with its thread answers 503, and its session's turn in the queue ends", async () => {
    const w = world();
    const pending = w.api.offload?.(job("waits"), NEVER);
    // Not before its session holds the turn: a job lost earlier would answer the same.
    await sessionHeld(w, pending);
    w.loops[0]?.die(1);
    expect(await pending).toEqual({
      ok: false,
      status: 503,
      error: "the request thread stopped (exit code 1); try again"
    });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
    expect(w.loops).toHaveLength(2);
  });

  test("whose session cannot be described is refused with the reason, and the job goes on", async () => {
    const w = world();
    let asked = 0;
    // A plan at admission, none once a session is to be described.
    const fickle = planned(
      (...q: Parameters<RouteServiceDeps["waterLevel"]>) => w.deps.waterLevel(...q),
      () => (asked++ === 0 ? { fixed: { h: 0, sigma: 0.3, source: "chart-datum" } } : undefined)
    );
    const api = planningApi(
      () => ({ ...w.deps, waterLevel: fickle, highWater: undefined }),
      "test"
    );
    const r = await api.offload?.(job("verdicts", { params: PARAMS, boxes: [], legs: [] }), NEVER);
    expect(r).toEqual({
      ok: true,
      value: { ok: false, status: 500, error: expect.stringMatching(/water-level source/) }
    });
    expect((await routeCheck(ROUTE, w.deps)).status).toBe(200);
  });
});
