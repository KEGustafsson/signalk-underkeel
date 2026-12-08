import fs from "fs";
import os from "os";
import path from "path";
import v8 from "v8";
import vm from "vm";
import { parseConfig } from "../src/config";
import { OUTSIDE_BOX_REASON } from "../src/engine/chart-box";
import type { LonLat } from "../src/foundation/geo";
import { planned } from "../src/model/level-plan";
import type { ThreadHandle } from "../src/request-thread";
import { RequestThread } from "../src/request-thread";
import type { RouteServiceDeps } from "../src/route-service";
import { departureWindowReply, RequestQueue, routeCheck, routeRepair } from "../src/route-service";
import type { ChartIndex } from "../src/spatial/chart-index";
import { loadChartIndex, saveChartIndex } from "../src/spatial/chart-index";
import { WaterLevelService } from "../src/water-level-service";
import { fixtureIndex } from "./helpers/fixture-index";
import type { Loopback } from "./helpers/thread-loopback";
import { loopbackThread } from "./helpers/thread-loopback";

/**
 * The request thread (`request-thread.ts`): the route services' work done off the server's
 * thread answers as the same work done on it, and a request the thread cannot take, loses or
 * is aborted in never answers with anything else.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const noFetch = (): Promise<never> => Promise.reject(new Error("offline"));

interface World {
  deps: RouteServiceDeps;
  /** The same services with no thread. */
  inline: RouteServiceDeps;
  thread: RequestThread;
  loops: Loopback[];
  logged: string[];
}

function world(index: ChartIndex = fixtureIndex(), draft = 2.1): World {
  const levels = new WaterLevelService(
    parseConfig({ waterLevel: { source: "manual", height: 0.2, sigma: 0.05 } }),
    index,
    noFetch
  );
  const loops: Loopback[] = [];
  const logged: string[] = [];
  const thread = new RequestThread(
    () => {
      const l = loopbackThread();
      loops.push(l);
      return l;
    },
    (m) => logged.push(m)
  );
  const inline: RouteServiceDeps = {
    index,
    indexReason: undefined,
    config: parseConfig({}),
    vessel: () => ({ draft, length: 12, beam: 4, airHeight: 16 }),
    waterLevel: planned(
      (start, end, at, area) => levels.over(start, end, at, NOW, area),
      () => levels.plan("low")
    ),
    highWater: planned(
      (start, end, at, area) => levels.highest(start, end, at, NOW, area),
      () => levels.plan("high")
    ),
    getRoute: () => Promise.reject(new Error("no routes")),
    now: () => NOW,
    queue: new RequestQueue()
  };
  return { deps: { ...inline, thread: () => thread }, inline, thread, loops, logged };
}

const route = (coordinates: LonLat[], more: object = {}) => ({
  route: { type: "LineString", coordinates },
  departure: new Date(NOW).toISOString(),
  speed: 3,
  ...more
});

const FAIRWAY: LonLat[] = [
  [22.004, 60.01],
  [22.03, 60.01]
];
const DOGLEG: LonLat[] = [
  [22.004, 60.0105],
  [22.012, 59.9895],
  [22.03, 59.995]
];
/** Outside the fixture's charts: a check of it reads no block. */
const OFF_CHART: LonLat[] = [
  [21.9, 60.2],
  [22.0, 60.1]
];
const LONG: LonLat[] = Array.from({ length: 40 }, (_, i): LonLat => [22.004 + i * 0.0006, 60.0102]);

const errorsOf = (reply: { body: unknown }): string[] =>
  (reply.body as { errors: string[] }).errors;

let worlds: World[] = [];
function fresh(index?: ChartIndex, draft?: number): World {
  const w = world(index, draft);
  worlds.push(w);
  return w;
}
afterEach(() => {
  worlds.forEach((w) => w.thread.stop());
  worlds = [];
});

describe("work in the request thread", () => {
  test("a route check, a repair and a departure window answer as on the server's thread", async () => {
    const w = fresh();
    const answers = new Map<number, string[]>();
    for (const draft of [1.2, 3.6]) {
      for (const coordinates of [FAIRWAY, DOGLEG, LONG]) {
        const body = route(coordinates, { vessel: { draft } });
        const check = await routeCheck(body, w.deps);
        expect(check.status).toBe(200);
        expect(check).toEqual(await routeCheck(body, w.inline));
        answers.set(draft, [...(answers.get(draft) ?? []), JSON.stringify(check.body)]);
        expect(await routeRepair(body, w.deps)).toEqual(await routeRepair(body, w.inline));
        const window = { ...body, horizon: 6 * 3600, step: 1800 };
        expect(await departureWindowReply(window, w.deps)).toEqual(
          await departureWindowReply(window, w.inline)
        );
      }
    }
    // The draft asked reached the checks: the two are answered differently.
    expect(answers.get(1.2)).not.toEqual(answers.get(3.6));
    // Every one of them ran there: 18 jobs over one worker.
    expect(w.loops).toHaveLength(1);
    expect(w.loops[0]?.sent.filter((m) => m.t === "run")).toHaveLength(18);
    expect(w.thread.state()).toBe("running");
  });

  test("a route service marks the wait for the thread as away, so a query need not wait for it", async () => {
    const w = fresh();
    const marked: string[] = [];
    const queue = w.deps.queue as RequestQueue;
    const run = queue.run.bind(queue);
    queue.run = (signal, job, share) =>
      run(
        signal,
        (s, away) =>
          job(s, (work) => {
            marked.push("away");
            return away(work);
          }),
        share
      );
    const body = route(FAIRWAY);
    expect((await routeCheck(body, w.deps)).status).toBe(200);
    expect((await routeRepair(body, w.deps)).status).toBe(200);
    const window = { ...body, horizon: 3600, step: 1800 };
    expect((await departureWindowReply(window, w.deps)).status).toBe(200);
    expect(marked).toEqual(["away", "away", "away"]);
    // Done on the server's thread, none is away.
    expect((await routeCheck(body, w.inline)).status).toBe(200);
    expect(marked).toHaveLength(3);
  });

  test("the index goes to the thread once, and the living chart's soundings when they change", async () => {
    const w = fresh(fixtureIndex(), 3.6);
    const body = route([
      [22.004, 60.0102],
      [22.012, 60.0102]
    ]);
    const first = await routeCheck(body, w.deps);
    await routeCheck(body, w.deps);
    const runs = () => (w.loops[0]?.sent ?? []).flatMap((m) => (m.t === "run" ? [m.index] : []));
    expect(runs().map((r) => [r.mount !== undefined, r.adjust])).toEqual([
      [true, { full: true, set: [] }],
      [false, undefined]
    ]);
    // An own sounding of 1 m on the leg: the thread's answer takes it, as the inline one does.
    const store = (w.deps.index as ChartIndex).pyramid;
    const z = store.adjustZoom;
    const n = 2 ** z;
    const x = Math.floor(((22.008 + 180) / 360) * n);
    const lat = (60.0102 * Math.PI) / 180;
    const y = Math.floor(((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * n);
    const { tileKey } = await import("../src/foundation/geo");
    const key = tileKey(z, x, y);
    const values = { dMin: 1, sigmaD: 0.2, sigmaP: 5, flags: 0, cellRef: 0 };
    try {
      store.adjustments.set(key, values as never);
      const sounded = await routeCheck(body, w.deps);
      // Only the key written goes, and the thread keeps the rest it holds.
      expect(runs()[2]?.adjust).toEqual({ set: [[key, values]] });
      expect(sounded).toEqual(await routeCheck(body, w.inline));
      expect(sounded).not.toEqual(first);
      store.adjustments.delete(key);
      expect(await routeCheck(body, w.deps)).toEqual(first);
      expect(runs()[3]?.adjust).toEqual({ set: [], drop: [key] });
      store.adjustments.set(key, values as never);
    } finally {
      store.adjustments.clear();
    }
    // Cleared, the map logs nothing from before: all of it goes, in place of what is held.
    expect(await routeCheck(body, w.deps)).toEqual(first);
    expect(runs()[4]?.adjust).toEqual({ full: true, set: [] });
  });

  test("holds at most three indexes, the least recently used let go", async () => {
    const w = fresh();
    const indexes = [0, 1, 2, 3].map(() => ({ ...fixtureIndex() }));
    for (const index of indexes) {
      expect((await routeCheck(route(FAIRWAY), { ...w.deps, index })).status).toBe(200);
    }
    const refs = (w.loops[0]?.sent ?? []).flatMap((m) => (m.t === "run" ? [m.index] : []));
    expect(refs.map((r) => r.drop)).toEqual([undefined, undefined, undefined, [refs[0]?.id]]);
    // The one let go is mounted again when it is next used.
    await routeCheck(route(FAIRWAY), { ...w.deps, index: indexes[0] });
    const again = w.loops[0]?.sent.at(-1);
    expect(again?.t === "run" && again.index.mount !== undefined).toBe(true);
  });

  test("an index its owner let go is dropped there at once, and one collected at the next offer", async () => {
    const w = fresh();
    const [a, b, c] = [0, 1, 2].map(() => ({ ...fixtureIndex() }));
    expect((await routeCheck(route(FAIRWAY), { ...w.deps, index: a })).status).toBe(200);
    const loop = w.loops[0] as Loopback;
    const first = loop.sent.at(-1);
    w.thread.forget(a as ChartIndex);
    expect(loop.sent.at(-1)).toEqual({ t: "drop", ids: [first?.t === "run" && first.index.id] });
    // Offered again under a new number, with its copy.
    await routeCheck(route(FAIRWAY), { ...w.deps, index: a });
    const again = loop.sent.at(-1);
    expect(again?.t === "run" && again.index.mount !== undefined).toBe(true);
    // An index no owner holds any more is let go with the next offer, though no one said so.
    const goneRef = await (async () => {
      await routeCheck(route(FAIRWAY), { ...w.deps, index: { ...fixtureIndex() } });
      return loop.sent.at(-1);
    })();
    v8.setFlagsFromString("--expose-gc");
    const collect = vm.runInNewContext("gc") as () => void;
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setImmediate(r));
      collect();
    }
    await routeCheck(route(FAIRWAY), { ...w.deps, index: b });
    const next = loop.sent.at(-1);
    expect(next?.t === "run" && next.index.drop).toEqual([
      goneRef?.t === "run" && goneRef.index.id
    ]);
    await routeCheck(route(FAIRWAY), { ...w.deps, index: c });
    expect((await routeCheck(route(FAIRWAY), { ...w.deps, index: a })).status).toBe(200);
  });

  test("a job that cannot be posted leaves the record of what the thread holds as it was", async () => {
    const w = fresh();
    const indexes = [0, 1, 2, 3].map(() => ({ ...fixtureIndex() }));
    for (const index of indexes.slice(0, 3)) {
      expect((await routeCheck(route(FAIRWAY), { ...w.deps, index })).status).toBe(200);
    }
    const loop = w.loops[0] as Loopback;
    const post = loop.postMessage.bind(loop);
    let refused = false;
    loop.postMessage = (m) => {
      if (refused) {
        throw new Error("could not be cloned");
      }
      post(m);
    };
    // A fourth index, then one the thread holds: neither job leaves, and each is checked here.
    for (const index of [indexes[3], indexes[1]]) {
      refused = true;
      const here = await routeCheck(route(FAIRWAY), { ...w.deps, index });
      refused = false;
      expect(here).toEqual(await routeCheck(route(FAIRWAY), { ...w.inline, index }));
    }
    expect(w.logged).toEqual(
      Array(2).fill("underkeel request thread: run not sent: could not be cloned")
    );
    // The thread holds the first three still. The second is not sent again, and the fourth
    // has the least recently used let go.
    await routeCheck(route(FAIRWAY), { ...w.deps, index: indexes[1] });
    await routeCheck(route(FAIRWAY), { ...w.deps, index: indexes[3] });
    const refs = loop.sent.flatMap((m) => (m.t === "run" ? [m.index] : []));
    expect(refs.slice(3).map((r) => [r.mount !== undefined, r.drop])).toEqual([
      [false, undefined],
      [true, [refs[0]?.id]]
    ]);
  });

  test("a level function with no plan, or no worker, leaves the work on the server's thread", async () => {
    const w = fresh();
    const bare = { ...w.deps, waterLevel: () => ({ h: 0.2, sigma: 0.05, source: "manual" }) };
    expect((await routeCheck(route(FAIRWAY), bare)).status).toBe(200);
    expect(w.loops).toHaveLength(0);
    const none = new RequestThread(() => undefined);
    const reply = await routeCheck(route(FAIRWAY), { ...w.deps, thread: () => none });
    expect(reply).toEqual(await routeCheck(route(FAIRWAY), w.inline));
    expect(none.state()).toBe("off");
  });

  test("an index whose file was replaced cannot be opened there, and is checked here", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-thread-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const index = loadChartIndex(dir);
      const w = fresh(index);
      const file = path.join(dir, "pyramid.bin");
      const want = await routeCheck(route(FAIRWAY), w.inline);
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
      const reply = await routeCheck(route(FAIRWAY), w.deps);
      expect(reply).toEqual(want);
      // It is offered again at the next request, not taken as held.
      await routeCheck(route(FAIRWAY), w.deps);
      const offers = (w.loops[0]?.sent ?? []).map(
        (m) => m.t === "run" && m.index.mount !== undefined
      );
      expect(offers).toEqual([true, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an index whose file is replaced under the thread's work is checked here, and let go there", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-thread-"));
    try {
      saveChartIndex(dir, fixtureIndex());
      const index = loadChartIndex(dir);
      const w = fresh(index);
      // This thread has read the fairway's blocks; the request thread mounts the index on a
      // route that reaches none of them.
      const want = await routeCheck(route(FAIRWAY), w.inline);
      expect((want.body as { legs: { status: string }[] }).legs[0]?.status).toBe("ok");
      expect((await routeCheck(route(OFF_CHART), w.deps)).status).toBe(200);
      const file = path.join(dir, "pyramid.bin");
      fs.writeFileSync(file, Buffer.concat([fs.readFileSync(file), Buffer.alloc(8)]));
      // There the fairway's blocks read as stand-ins; the answer is the one from here.
      expect(await routeCheck(route(FAIRWAY), w.deps)).toEqual(want);
      await routeCheck(route(FAIRWAY), w.deps);
      const offers = (w.loops[0]?.sent ?? []).map(
        (m) => m.t === "run" && m.index.mount !== undefined
      );
      // Mounted, used while replaced, then offered again and refused the mount.
      expect(offers).toEqual([true, false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the worker is unreferenced after its listeners are on, so it never holds the process", () => {
    const calls: string[] = [];
    const handle: ThreadHandle = {
      postMessage: () => undefined,
      on: (event: string) => calls.push(`on ${event}`),
      terminate: () => calls.push("terminate"),
      unref: () => calls.push("unref")
    };
    const thread = new RequestThread(() => handle);
    void thread.host(
      { module: "/none.js", args: null },
      {
        snapshot: () => ({
          provider: "test",
          features: [],
          unavailable: undefined,
          coverage: undefined,
          defaults: { speed: 3, xteLimit: 30, probability: 0.01, planningBuffer: 2, airMargin: 0.5 }
        }),
        session: () => Promise.reject(new Error("not asked")),
        routeCheck: () => Promise.reject(new Error("not asked"))
      },
      new AbortController().signal
    );
    // A "message" listener refs a worker's port: an unref before it would be undone.
    expect(calls).toEqual(["on message", "on error", "on exit", "unref"]);
    thread.stop();
    expect(calls.at(-1)).toBe("terminate");
  });

  test("the wait for the thread to take a job counts toward a water level's age", async () => {
    const w = fresh();
    const tide = new WaterLevelService(
      parseConfig({ waterLevel: { source: "signalk-tide", sigma: 0.1 } }),
      w.inline.index,
      noFetch
    );
    tide.record("environment.tide.heightNow", 1.4, NOW - 60_000);
    tide.record("environment.tide.heightLow", 0.3, NOW - 60_000);
    let waited = 0;
    const thread = new RequestThread(() => {
      const l = loopbackThread();
      const post = l.postMessage.bind(l);
      // As if each job had waited this long for the thread to take it.
      l.postMessage = (m) =>
        post(m.t === "run" ? { ...m, desc: { ...m.desc, made: m.desc.made - waited } } : m);
      return l;
    });
    const deps: RouteServiceDeps = {
      ...w.inline,
      waterLevel: planned(
        (start, end, at, area) => tide.over(start, end, at, NOW, area),
        () => tide.plan("low")
      ),
      highWater: undefined,
      thread: () => thread
    };
    const degraded = async (): Promise<unknown> =>
      ((await routeCheck(route(FAIRWAY), deps)).body as { waterLevelDegraded?: string })
        .waterLevelDegraded;
    try {
      expect(await degraded()).toBeUndefined();
      waited = 31 * 60_000;
      expect(await degraded()).toMatch(/signalk-tide is 3\d min old/);
    } finally {
      thread.stop();
    }
  });

  test("a leg outside the chart box is explained by the box its index was taken with", async () => {
    const w = fresh();
    const queue = w.deps.queue;
    const run = queue.run.bind(queue);
    for (const from of [w.deps, w.inline]) {
      // The box the index was built in, then the one a rebuild around the vessel gives as the
      // check's turn in the queue comes.
      let box: [number, number, number, number] = [22.0, 59.98, 22.04, 60.02];
      queue.run = (signal, work) => {
        box = [21, 59, 23, 61];
        return run(signal, work);
      };
      const reply = await routeCheck(route(OFF_CHART), { ...from, chartBox: () => box });
      const legs = (reply.body as { legs: { status: string; reason?: string }[] }).legs;
      expect(legs.map((l) => [l.status, l.reason])).toEqual([["unverified", OUTSIDE_BOX_REASON]]);
    }
    expect(w.loops[0]?.sent.filter((m) => m.t === "run")).toHaveLength(1);
  });

  test("a leg of a route fetched by reference is explained by the box before the fetch", async () => {
    const w = fresh();
    for (const from of [w.deps, w.inline]) {
      let box: [number, number, number, number] = [22.0, 59.98, 22.04, 60.02];
      const deps = {
        ...from,
        chartBox: () => box,
        // A rebuild around the vessel ends while the route is fetched: `from.index` is the old one.
        getRoute: () => {
          box = [21, 59, 23, 61];
          return Promise.resolve({
            feature: { geometry: { type: "LineString", coordinates: OFF_CHART } }
          });
        }
      };
      const { route: _, ...asked } = route(OFF_CHART, { routeRef: "/resources/routes/r1" });
      const reply = await routeCheck(asked, deps);
      const legs = (reply.body as { legs: { status: string; reason?: string }[] }).legs;
      expect(legs.map((l) => [l.status, l.reason])).toEqual([["unverified", OUTSIDE_BOX_REASON]]);
    }
  });

  test("an aborted request answers 503 with its reason and frees the queue", async () => {
    const w = fresh();
    const client = new AbortController();
    const pending = routeCheck(route(LONG), w.deps, client.signal);
    await new Promise((r) => setImmediate(r));
    client.abort(new Error("client went away"));
    const reply = await pending;
    expect(reply.status).toBe(503);
    expect(errorsOf(reply)).toEqual(["client went away"]);
    expect((await routeCheck(route(FAIRWAY), w.deps)).status).toBe(200);
    // A request aborted before its turn never reaches the thread.
    const gone = new AbortController();
    gone.abort(new Error("never asked"));
    expect((await routeCheck(route(FAIRWAY), w.deps, gone.signal)).status).toBe(503);
    expect(w.loops[0]?.sent.filter((m) => m.t === "run")).toHaveLength(2);
  });

  test("a thread that dies answers 503, is started again, and after three deaths is left off", async () => {
    const w = fresh();
    for (let death = 1; death <= 3; death++) {
      const pending = routeCheck(route(LONG), w.deps);
      await new Promise((r) => setImmediate(r));
      w.loops.at(-1)?.die(134);
      const reply = await pending;
      expect(reply.status).toBe(503);
      expect(errorsOf(reply)[0]).toMatch(/request thread stopped \(exit code 134\); try again/);
      expect(reply.headers).toEqual({ "Retry-After": "2" });
      expect(w.loops).toHaveLength(death);
    }
    expect(w.thread.state()).toBe("off");
    expect(w.logged.at(-1)).toMatch(/exit code 134; requests run on the server's thread until/);
    expect(await routeCheck(route(FAIRWAY), w.deps)).toEqual(
      await routeCheck(route(FAIRWAY), w.inline)
    );
    expect(w.loops).toHaveLength(3);
  });

  test("a death is forgiven by a job that ends well, and a worker that cannot start is counted", async () => {
    const w = fresh();
    for (let i = 0; i < 4; i++) {
      const pending = routeCheck(route(LONG), w.deps);
      await new Promise((r) => setImmediate(r));
      w.loops.at(-1)?.die();
      await pending;
      expect((await routeCheck(route(FAIRWAY), w.deps)).status).toBe(200);
    }
    expect(w.thread.state()).toBe("running");
    const logged: string[] = [];
    const broken = new RequestThread(
      () => {
        throw new Error("no threads here");
      },
      (m) => logged.push(m)
    );
    for (let i = 0; i < 4; i++) {
      const reply = await routeCheck(route(FAIRWAY), { ...w.deps, thread: () => broken });
      expect(reply.status).toBe(200);
    }
    expect(logged).toHaveLength(3);
    expect(logged[0]).toBe("underkeel request thread: could not start: no threads here");
    expect(broken.state()).toBe("off");
  });

  test("stopping ends the work in it as lost, and nothing starts it again", async () => {
    const w = fresh();
    const pending = routeCheck(route(LONG), w.deps);
    await new Promise((r) => setImmediate(r));
    w.thread.stop();
    const reply = await pending;
    expect(reply.status).toBe(503);
    expect(errorsOf(reply)[0]).toMatch(/plugin stopped/);
    expect(w.thread.state()).toBe("off");
    expect((await routeCheck(route(FAIRWAY), w.deps)).status).toBe(200);
    expect(w.loops).toHaveLength(1);
  });

  test("work that throws there throws here with its message", async () => {
    const w = fresh();
    const bad = { ...w.deps, config: { ...w.deps.config, dynamics: undefined as never } };
    const inline = routeCheck(route(FAIRWAY), { ...bad, thread: undefined });
    const threaded = routeCheck(route(FAIRWAY), bad);
    const [a, b] = await Promise.allSettled([inline, threaded]);
    expect(a.status).toBe("rejected");
    expect(b.status).toBe("rejected");
    expect((b as PromiseRejectedResult).reason.message).toBe(
      (a as PromiseRejectedResult).reason.message
    );
  });
});
