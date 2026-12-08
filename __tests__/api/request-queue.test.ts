import fs from "fs";
import os from "os";
import path from "path";
import type { ApiProvider, ApiReply } from "../../src/api/routes";
import { registerRoutes } from "../../src/api/routes";
import { parseConfig } from "../../src/config";
import * as routeCheckModule from "../../src/engine/route-check";
import type { RouteServiceDeps } from "../../src/route-service";
import { departureWindowReply, MAX_WAITING, RequestQueue } from "../../src/route-service";
import { REST } from "../../src/request-queue";
import underkeel = require("../../src/index");
import {
  CELLS,
  fixtureIndex,
  prepareFixtureIndex,
  seedFixtureIndex
} from "../helpers/fixture-index";
import { fakeApp, fakeClock, fakeRouter, T0 } from "../helpers/plugin-harness";

beforeAll(prepareFixtureIndex);

/** Admission control and cancellation of the heavy REST work. */

const OK: ApiReply = { status: 200, body: {} };

/** A job that runs until `release` is called, counting how many run at once. */
function gated(counter: { now: number; max: number }) {
  let release = () => undefined as void;
  const done = new Promise<void>((resolve) => (release = resolve));
  const job = async () => {
    counter.now += 1;
    counter.max = Math.max(counter.max, counter.now);
    await done;
    counter.now -= 1;
    return OK;
  };
  return { job, release: () => release() };
}

const never = () => new AbortController().signal;

describe("request queue", () => {
  test("one job runs at a time, four wait, and the next is refused with 503", async () => {
    const queue = new RequestQueue();
    const counter = { now: 0, max: 0 };
    const jobs = Array.from({ length: MAX_WAITING + 1 }, () => gated(counter));
    const replies = jobs.map((j) => queue.run(never(), j.job));
    const refused = await queue.run(never(), () => Promise.resolve(OK));
    expect(refused).toEqual({
      status: 503,
      body: { errors: ["busy: 4 requests are waiting; try again shortly"] },
      headers: { "Retry-After": "2" }
    });
    jobs.forEach((j) => j.release());
    expect(await Promise.all(replies)).toEqual(jobs.map(() => OK));
    expect(counter.max).toBe(1);
    // With the line empty again, a new job runs.
    expect(await queue.run(never(), () => Promise.resolve(OK))).toEqual(OK);
  });

  test("REST callers wait in a share of their own, two places a client: the planner's stay free", async () => {
    const queue = new RequestQueue();
    const counter = { now: 0, max: 0 };
    const busy = (why: string) => ({
      status: 503,
      body: { errors: [`busy: ${why}; try again shortly`] },
      headers: { "Retry-After": "2" }
    });
    const script = queue.for(REST, "10.0.0.9");
    const running = gated(counter);
    const first = queue.run(never(), running.job);
    // A client looping long checks holds two places and is refused the third.
    const looped = [gated(counter), gated(counter)];
    const waiting = looped.map((j) => script.run(never(), j.job));
    expect(await script.run(never(), running.job)).toEqual(
      busy("2 requests of this client are waiting")
    );
    // Another REST client takes the share's last place; then REST callers are refused.
    const plotter = gated(counter);
    const plotted = queue.for(REST, "10.0.0.2").run(never(), plotter.job);
    expect(await queue.for(REST, "10.0.0.3").run(never(), running.job)).toEqual(
      busy("3 requests are waiting")
    );
    // The planner's in-process jobs still have every place of their own.
    const planner = Array.from({ length: MAX_WAITING }, () => gated(counter));
    const planned = planner.map((j) => queue.run(never(), j.job));
    expect(await queue.run(never(), running.job)).toEqual(busy("4 requests are waiting"));
    for (const j of [running, ...looped, plotter, ...planner]) {
      j.release();
    }
    const all = await Promise.all([first, ...waiting, plotted, ...planned]);
    expect(all).toEqual(all.map(() => OK));
    expect(counter.max).toBe(1);
  });

  test("a waiting job whose client goes away never runs and frees its place", async () => {
    const queue = new RequestQueue();
    const counter = { now: 0, max: 0 };
    const first = gated(counter);
    const running = queue.run(never(), first.job);
    const client = new AbortController();
    const job = jest.fn(() => Promise.resolve(OK));
    const waiting = queue.run(client.signal, job);
    client.abort(new Error("client disconnected"));
    expect(await waiting).toEqual({ status: 503, body: { errors: ["client disconnected"] } });
    first.release();
    await running;
    expect(job).not.toHaveBeenCalled();
    expect(counter.max).toBe(1);
  });

  test("a query runs beside a job whose work is in the request thread, and waits behind one that is not", async () => {
    const queue = new RequestQueue();
    const order: string[] = [];
    const light = (name: string) =>
      queue.light(never(), () => {
        order.push(name);
        return Promise.resolve(OK);
      });
    let back = (): void => undefined;
    const inThread = new Promise<void>((resolve) => (back = resolve));
    let gone = (): void => undefined;
    const went = new Promise<void>((resolve) => (gone = resolve));
    let resume = (): void => undefined;
    const resumed = new Promise<void>((resolve) => (resume = resolve));
    const holder = queue.run(never(), async (_signal, away) => {
      // On the server's thread first: a query asked now waits.
      await went;
      order.push("away");
      await away(inThread);
      order.push("back");
      await resumed;
      order.push("done");
      return OK;
    });
    const early = light("waited");
    const after = queue.run(never(), () => {
      order.push("next");
      return Promise.resolve(OK);
    });
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual([]);
    gone();
    // The holder awaits the thread: the query that waited runs, and one asked now at once.
    expect(await early).toEqual(OK);
    expect(await light("beside")).toEqual(OK);
    back();
    await new Promise((r) => setImmediate(r));
    // Back on the server's thread: a query waits its turn again, behind the job asked before.
    const late = light("late");
    resume();
    expect(await Promise.all([holder, after, late])).toEqual([OK, OK, OK]);
    expect(order).toEqual(["away", "waited", "beside", "back", "done", "next", "late"]);
  });

  test("a job whose client is gone before it asks never waits for a turn", async () => {
    const queue = new RequestQueue();
    const gone = AbortSignal.abort(new Error("client disconnected"));
    const job = jest.fn(() => Promise.resolve(OK));
    // Asked by the job that holds the turn: a wait for the line would be a wait for itself.
    const held = await queue.run(never(), () => queue.run(gone, job));
    expect(held).toEqual({ status: 503, body: { errors: ["client disconnected"] } });
    expect(await queue.run(gone, job)).toEqual(held);
    expect(job).not.toHaveBeenCalled();
    expect(await queue.run(never(), () => Promise.resolve(OK))).toEqual(OK);
  });

  test("an aborted departure window stops checking legs and answers with the reason", async () => {
    const deps: RouteServiceDeps = {
      index: fixtureIndex(),
      indexReason: undefined,
      config: parseConfig({}),
      vessel: () => ({ draft: 1.2, length: 12, beam: 4 }),
      waterLevel: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
      getRoute: () => Promise.reject(new Error("unused")),
      now: () => Date.parse("2026-10-18T07:00:00Z"),
      queue: new RequestQueue()
    };
    const client = new AbortController();
    const checkLeg = routeCheckModule.checkLeg;
    const calls = jest.spyOn(routeCheckModule, "checkLeg").mockImplementation((...args) => {
      client.abort(new Error("client disconnected"));
      return checkLeg(...args);
    });
    const route = {
      type: "LineString",
      coordinates: [
        [22.004, 60.01],
        [22.03, 60.01],
        [22.004, 60.012]
      ]
    };
    const reply = await departureWindowReply({ route, horizon: 86_400 }, deps, client.signal);
    const checked = calls.mock.calls.length;
    calls.mockRestore();
    expect(reply).toEqual({ status: 503, body: { errors: ["client disconnected"] } });
    expect(checked).toBe(1);
  });
});

describe("REST cancellation", () => {
  test("a client that goes away aborts its request's signal", async () => {
    let seen: AbortSignal | undefined;
    const pending = (_body: unknown, signal: AbortSignal) => {
      seen = signal;
      return new Promise<ApiReply>((resolve) =>
        signal.addEventListener("abort", () => resolve({ status: 503, body: { errors: [] } }))
      );
    };
    const api = { routeCheck: pending } as unknown as ApiProvider;
    const { router, open } = fakeRouter();
    registerRoutes(router as never, api);
    const request = open("/v1/route-check", {});
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen?.aborted).toBe(false);
    request.close();
    expect(seen?.aborted).toBe(true);
    expect((await request.reply).code).toBe(503);
  });

  test("a refused request carries Retry-After", async () => {
    const api = {
      query: () =>
        Promise.resolve({
          status: 503,
          body: { errors: ["busy"] },
          headers: { "Retry-After": "2" }
        })
    } as unknown as ApiProvider;
    const { router, open } = fakeRouter();
    registerRoutes(router as never, api);
    const reply = await open("/v1/query", {}).reply;
    expect(reply).toEqual({
      code: 503,
      body: { errors: ["busy"] },
      headers: { "retry-after": "2" }
    });
  });

  test("stopping the plugin aborts a running departure window", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-queue-"));
    try {
      const f = fakeApp(dataDir, { "design.draft": { value: { maximum: 3.6 } } });
      const plugin = underkeel(f.app, fakeClock(T0));
      const { router, open } = fakeRouter();
      plugin.registerWithRouter?.(router as never);
      seedFixtureIndex(dataDir);
      plugin.start({ cellsDir: CELLS, boxRadiusKm: 0, leafZoom: 18 }, () => undefined);
      const started = new Promise<void>((resolve) => {
        const checkLeg = routeCheckModule.checkLeg;
        jest.spyOn(routeCheckModule, "checkLeg").mockImplementation((...args) => {
          resolve();
          return checkLeg(...args);
        });
      });
      const route = {
        type: "LineString",
        coordinates: [
          [22.004, 60.01],
          [22.03, 60.01]
        ]
      };
      const request = open("/v1/departure-window", { route, horizon: 86_400, step: 300 });
      await started;
      plugin.stop();
      expect((await request.reply).body).toEqual({ errors: ["plugin stopped"] });
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
