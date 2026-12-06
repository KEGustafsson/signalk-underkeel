import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { Worker } from "worker_threads";
import { parseConfig } from "../src/config";
import type { LonLat } from "../src/foundation/geo";
import { planned } from "../src/model/level-plan";
import { planningApi } from "../src/planning-api";
import { RequestThread, spawnRequestThread } from "../src/request-thread";
import type { RouteServiceDeps } from "../src/route-service";
import { RequestQueue, routeCheck } from "../src/route-service";
import type { ChartIndex } from "../src/spatial/chart-index";
import { loadChartIndex, saveChartIndex } from "../src/spatial/chart-index";
import { WaterLevelService } from "../src/water-level-service";
import underkeel = require("../src/index");
import { fixtureIndex } from "./helpers/fixture-index";
import { fakeApp, fakeClock, fakeRouter, T0 } from "./helpers/plugin-harness";

/**
 * The request thread as a real worker, from the compiled lib/ that `npm run build` makes: the
 * work leaves this thread, and answers as the same work done on it. Its parts run in-process
 * in `request-thread.test.ts` and `planning-offload.test.ts`.
 */

const LIB_WORKER = path.resolve(__dirname, "..", "lib", "request-thread-worker.js");
const built = fs.existsSync(LIB_WORKER);
const NOW = Date.parse("2026-10-18T07:00:00Z");
const NEVER = new AbortController().signal;

const FAIRWAY: LonLat[] = [
  [22.004, 60.01],
  [22.03, 60.01]
];
const body = (draft: number) => ({
  route: { type: "LineString", coordinates: FAIRWAY },
  departure: new Date(NOW).toISOString(),
  speed: 3,
  vessel: { draft }
});

/** A hosted function: one session's box and leg, and the thread it ran in. */
const JOB = `
const { threadId, isMainThread } = require("worker_threads");
exports.default = async (host, a) => {
  const session = await host.api.session(a.params, host.signal, async (s) => {
    await s.pause();
    return { box: s.box(a.sw, a.ne), leg: s.segment(a.sw, a.ne), work: s.work() };
  });
  const check = await host.api.routeCheck(a.body, host.signal);
  return { session, check, threadId, isMainThread };
};
exports.idles = async () => "idle";
exports.spins = async (host) => {
  const r = await host.api.session({ departure: 0, until: 1, speed: 3 }, host.signal, async (s) => {
    for (;;) await s.pause();
  });
  return r;
};
`;

function depsFor(index: ChartIndex, thread: RequestThread | undefined): RouteServiceDeps {
  const levels = new WaterLevelService(
    parseConfig({ waterLevel: { source: "manual", height: 0.2, sigma: 0.05 } }),
    index,
    () => Promise.reject(new Error("offline"))
  );
  return {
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
    getRoute: () => Promise.reject(new Error("no routes")),
    now: () => NOW,
    queue: new RequestQueue(),
    thread: () => thread
  };
}

test("run from src/ there is no compiled worker beside the module, and the thread is off", async () => {
  expect(spawnRequestThread()).toBeUndefined();
  const thread = new RequestThread();
  const deps = depsFor(fixtureIndex(), thread);
  expect((await routeCheck(body(2.1), deps)).status).toBe(200);
  expect(thread.state()).toBe("off");
});

test("the plugin makes a thread at start unless the setting turns it off, and stops it", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-thread-plugin-"));
  try {
    const plugin = underkeel(fakeApp(dataDir).app, fakeClock(T0), () =>
      Promise.reject(new Error("offline"))
    );
    const { router, call } = fakeRouter();
    plugin.registerWithRouter?.(router as never);
    const state = (): unknown =>
      (call("/v1/status").body as { requestThread: unknown }).requestThread;
    plugin.start({}, () => undefined);
    expect(state()).toBe("idle");
    plugin.stop();
    expect(state()).toBe("off");
    plugin.start({ routeCheck: { ownThread: false } }, () => undefined);
    expect(state()).toBe("off");
    plugin.stop();
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

describe("the request thread as a worker (compiled lib/)", () => {
  if (!built) {
    throw new Error("lib/ is not built: run `npm run build` before the tests");
  }

  let dir: string;
  let thread: RequestThread;
  let workers: Worker[];
  let logged: string[];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-request-thread-"));
    workers = [];
    logged = [];
    thread = new RequestThread(
      () => {
        const w = new Worker(LIB_WORKER);
        workers.push(w);
        return w;
      },
      (m) => logged.push(m)
    );
  });
  afterEach(async () => {
    thread.stop();
    await Promise.all(workers.map((w) => w.terminate()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("checks routes over an index read from its files and one held in memory", async () => {
    saveChartIndex(path.join(dir, "index"), fixtureIndex());
    for (const index of [loadChartIndex(path.join(dir, "index")), fixtureIndex()]) {
      const answers: string[] = [];
      for (const draft of [1.2, 3.6]) {
        const there = await routeCheck(body(draft), depsFor(index, thread));
        expect(there.status).toBe(200);
        expect(there).toEqual(await routeCheck(body(draft), depsFor(index, undefined)));
        answers.push(JSON.stringify(there.body));
      }
      // The draft asked reached the checks: the two are answered differently.
      expect(answers[0]).not.toEqual(answers[1]);
    }
    expect(workers).toHaveLength(1);
    expect(logged).toEqual([]);
    expect(thread.state()).toBe("running");
  });

  test("hosts a module's function: its session runs in the worker, and answers as one here", async () => {
    const file = path.join(dir, "job.js");
    fs.writeFileSync(file, JOB);
    saveChartIndex(path.join(dir, "index"), fixtureIndex());
    const index = loadChartIndex(path.join(dir, "index"));
    const api = planningApi(() => depsFor(index, thread), "test");
    const inline = planningApi(() => depsFor(index, undefined), "test");
    const args = {
      params: { departure: NOW, until: NOW + 3_600_000, speed: 3, draft: 3.6 },
      sw: [22.018, 60.0095],
      ne: [22.022, 60.0105],
      body: body(3.6)
    };
    const r = await api.offload?.({ module: file, args }, NEVER);
    const here = await (
      require(file) as { default: (h: unknown, a: unknown) => Promise<object> }
    ).default({ api: inline, signal: NEVER }, args);
    expect(r).toEqual({
      ok: true,
      value: { ...here, threadId: workers[0]?.threadId, isMainThread: false }
    });
    expect(here).toMatchObject({
      isMainThread: true,
      session: { ok: true, value: { box: { status: "fail" } } }
    });
  });

  test("a worker that dies in a job answers 503, and the next request starts another", async () => {
    const file = path.join(dir, "job.js");
    fs.writeFileSync(file, JOB);
    const deps = depsFor(fixtureIndex(), thread);
    const api = planningApi(() => deps, "test");
    const pending = api.offload?.({ module: file, name: "spins", args: null }, NEVER);
    // Started as the job was asked: nothing is waited for that a failed start would not bring.
    expect(workers).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 50));
    await workers[0]?.terminate();
    expect(await pending).toMatchObject({ ok: false, status: 503 });
    expect(logged[0]).toMatch(/^underkeel request thread: exit code/);
    expect((await routeCheck(body(2.1), deps)).status).toBe(200);
    expect(workers).toHaveLength(2);
  });

  test("a thread left idle does not keep the server's process alive", () => {
    const file = path.join(dir, "job.js");
    fs.writeFileSync(file, JOB);
    // A process of its own: a timer holds it until the job's answer, then only the thread is left.
    const script = path.join(dir, "alone.js");
    fs.writeFileSync(
      script,
      `const { RequestThread } = require(${JSON.stringify(path.join(path.dirname(LIB_WORKER), "request-thread.js"))});
const thread = new RequestThread();
const none = () => Promise.reject(new Error("not asked"));
const api = { provider: "test", features: [], defaults: {} };
const answered = setInterval(() => undefined, 1000);
thread
  .host({ module: ${JSON.stringify(file)}, name: "idles", args: null }, { snapshot: () => api, session: none, routeCheck: none }, new AbortController().signal)
  .then((r) => {
    console.log(JSON.stringify([r, thread.state()]));
    clearInterval(answered);
  });
`
    );
    const ran = spawnSync(process.execPath, [script], { encoding: "utf8", timeout: 20_000 });
    expect(ran.stdout.trim()).toBe('[{"ok":true,"value":"idle"},"running"]');
    // It ended by itself, the worker still running: no timeout's signal, no error.
    expect([ran.status, ran.signal]).toEqual([0, null]);
  });

  test("stopping terminates the worker", async () => {
    const deps = depsFor(fixtureIndex(), thread);
    await routeCheck(body(2.1), deps);
    const exited = new Promise((r) => workers[0]?.once("exit", r));
    thread.stop();
    await exited;
    expect(thread.state()).toBe("off");
  });
});
