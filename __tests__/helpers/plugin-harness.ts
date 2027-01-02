import type { Delta, ServerAPI, Update } from "@signalk/server-api";
import type { Clock } from "../../src/clock";

/** A fake Signal K app, router and clock for plugin-level tests. */

interface FakeRes {
  on?: (event: "close", listener: () => void) => void;
  json: (body: unknown) => void;
  send: (body: unknown) => void;
  type: (t: string) => FakeRes;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => FakeRes & { end: () => void };
}

type Handler = (
  req: {
    query?: Record<string, string>;
    params?: Record<string, string>;
    headers?: Record<string, string>;
    body?: unknown;
  },
  res: FakeRes
) => void;

export interface FakeClock extends Clock {
  advance(ms: number): void;
}

export function fakeClock(start: number): FakeClock {
  let now = start;
  const timers = new Map<number, () => void>();
  let next = 1;
  return {
    now: () => now,
    monotonic: () => now,
    setInterval: (f) => {
      timers.set(next, f);
      return next++;
    },
    clearInterval: (h) => {
      timers.delete(h as number);
    },
    advance(ms: number) {
      now += ms;
      [...timers.values()].forEach((f) => f());
    }
  };
}

/**
 * A clock whose intervals fire at their own periods: `advance` runs each timer as often as
 * its period fits, in time order. For tests where how soon something runs is the point.
 */
export function intervalClock(start: number): FakeClock {
  let now = start;
  const timers = new Map<number, { f: () => void; ms: number; due: number }>();
  let next = 1;
  return {
    now: () => now,
    monotonic: () => now,
    setInterval: (f, ms) => {
      timers.set(next, { f, ms, due: now + ms });
      return next++;
    },
    clearInterval: (h) => {
      timers.delete(h as number);
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const first = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
        if (!first || first[1].due > end) {
          break;
        }
        const [, t] = first;
        now = t.due;
        t.due += t.ms;
        t.f();
      }
      now = end;
    }
  };
}

/** A delta whose updates all carry values, as navDelta builds them. */
export type ValuesDelta = Delta & { updates: Extract<Update, { values: unknown }>[] };

/** Matches any of the Signal K paths, where `*` stands for any run of characters. */
function pathPattern(paths: string[]): RegExp {
  const one = (p: string) =>
    p
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
  return new RegExp(`^(?:${paths.map(one).join("|")})$`);
}

/** Delivers the delta's values that one subscription matches, as the server does per subscription. */
function deliver(d: Delta, match: RegExp, cb: (d: Delta) => void): void {
  const updates = d.updates.flatMap((u): Update[] => {
    if (!("values" in u)) {
      return [u];
    }
    const values = u.values.filter((v) => match.test(v.path));
    return values.length > 0 ? [{ ...u, values }] : [];
  });
  if (updates.length > 0) {
    cb({ ...d, updates } as Delta);
  }
}

export function fakeApp(dataDir: string, self: Record<string, unknown> = {}) {
  const deltas: Partial<Delta>[] = [];
  const errors: string[] = [];
  const statuses: string[] = [];
  const providers: unknown[] = [];
  const savedOptions: object[] = [];
  const subscriptions: { match: RegExp; cb: (d: Delta) => void }[] = [];
  let unsubscribed = 0;
  const subscribed: string[] = [];
  const app = {
    handleMessage: (_id: string, msg: Partial<Delta>) => deltas.push(msg),
    setPluginStatus: (msg: string) => statuses.push(msg),
    setPluginError: (msg: string) => errors.push(msg),
    error: (msg: string) => errors.push(msg),
    debug: () => undefined,
    getDataDirPath: () => dataDir,
    getSelfPath: (p: string) => self[p],
    registerResourceProvider: (p: unknown) => providers.push(p),
    savePluginOptions: (c: object, cb: (err: Error | null) => void) => {
      savedOptions.push(c);
      cb(null);
    },
    subscriptionmanager: {
      subscribe: (
        cmd: { subscribe: { path: string }[] },
        unsubscribes: (() => void)[],
        _err: unknown,
        cb: (d: Delta) => void
      ) => {
        const paths = cmd.subscribe.map((s) => s.path);
        subscribed.push(...paths);
        const sub = { match: pathPattern(paths), cb };
        subscriptions.push(sub);
        unsubscribes.push(() => {
          unsubscribed++;
          subscriptions.splice(subscriptions.indexOf(sub), 1);
        });
      }
    }
  } as unknown as ServerAPI;
  return {
    app,
    deltas,
    errors,
    statuses,
    providers,
    savedOptions,
    send: (d: Delta) => subscriptions.forEach((s) => deliver(d, s.match, s.cb)),
    subscribed,
    unsubscribed: () => unsubscribed
  };
}

const JSON_TYPE = { "content-type": "application/json" };

export function fakeRouter(withAccess = true) {
  const routes = new Map<string, Handler>();
  const levels = new Map<string, string>();
  const add = (method: string) => (p: string, h: Handler) => routes.set(`${method} ${p}`, h);
  const plain = { get: add("GET"), post: add("POST"), delete: add("DELETE") };
  const scoped = (level: string) => {
    const reg = (method: string) => (p: string, h: Handler) => {
      levels.set(`${method} ${p}`, level);
      return add(method)(p, h);
    };
    return { get: reg("GET"), post: reg("POST"), delete: reg("DELETE") };
  };
  const router = withAccess ? { ...plain, access: scoped } : plain;
  const call = (
    p: string,
    query: Record<string, string> = {},
    params: Record<string, string> = {},
    reqHeaders: Record<string, string> = {}
  ) => {
    let body: unknown;
    let code = 200;
    let type: string | undefined;
    const headers: Record<string, string> = {};
    const res: FakeRes = {
      json: (b) => (body = b),
      send: (b) => (body = b),
      type: (t) => {
        type = t;
        return res;
      },
      setHeader: (name, value) => (headers[name.toLowerCase()] = value),
      status: (c) => {
        code = c;
        return { ...res, end: () => undefined };
      }
    };
    routes.get(`GET ${p}`)?.({ query, params, headers: reqHeaders }, res);
    return { code, body, type, headers };
  };
  /** A POST whose client can go away before the reply, as `close` does. JSON unless told. */
  const open = (p: string, reqBody: unknown, reqHeaders: Record<string, string> = JSON_TYPE) => {
    const closed: (() => void)[] = [];
    const headers: Record<string, string> = {};
    const reply = new Promise<{ code: number; body: unknown; headers: Record<string, string> }>(
      (resolve) => {
        let code = 200;
        const res: FakeRes = {
          on: (_event, listener) => closed.push(listener),
          json: (b) => resolve({ code, body: b, headers }),
          send: (b) => resolve({ code, body: b, headers }),
          type: () => res,
          setHeader: (name, value) => (headers[name.toLowerCase()] = value),
          status: (c) => {
            code = c;
            return { ...res, end: () => resolve({ code, body: undefined, headers }) };
          }
        };
        routes.get(`POST ${p}`)?.({ body: reqBody, headers: reqHeaders }, res);
      }
    );
    return { reply, close: () => closed.forEach((f) => f()) };
  };
  const del = (p: string) =>
    new Promise<{ code: number; body: unknown }>((resolve) => {
      let code = 200;
      const res = {
        setHeader: () => undefined,
        json: (body: unknown) => resolve({ code, body }),
        status: (c: number) => ((code = c), res)
      };
      routes.get(`DELETE ${p}`)?.({ params: {} }, res as unknown as FakeRes);
    });
  const post = (p: string, reqBody: unknown, reqHeaders?: Record<string, string>) =>
    open(p, reqBody, reqHeaders).reply.then(({ code, body }) => ({ code, body }));
  return { router, call, post, del, open, levels };
}

export function values(deltas: Partial<Delta>[]) {
  return deltas.flatMap((d) => (d.updates ?? []).flatMap((u) => ("values" in u ? u.values : [])));
}

export function lastValue(deltas: Partial<Delta>[], p: string): unknown {
  return values(deltas)
    .filter((v) => v.path === p)
    .pop()?.value;
}

export function notificationCount(deltas: Partial<Delta>[]): number {
  return values(deltas).filter((v) => v.path === "notifications.navigation.underKeel").length;
}

/** Waits for real I/O: until `done`, or 10 s, after which the test's own check says what is missing. */
export async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const T0 = Date.parse("2026-10-17T12:00:00Z");

export function navDelta(lon: number, lat: number, sog: number, at: number): ValuesDelta {
  return {
    updates: [
      {
        timestamp: new Date(at).toISOString() as never,
        values: [
          { path: "navigation.position" as never, value: { latitude: lat, longitude: lon } },
          { path: "navigation.courseOverGroundTrue" as never, value: Math.PI / 2 },
          { path: "navigation.speedOverGround" as never, value: sog },
          { path: "navigation.headingTrue" as never, value: Math.PI / 2 }
        ]
      }
    ]
  };
}
