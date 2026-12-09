import { AsyncLocalStorage } from "async_hooks";
import type { ApiReply } from "./api/routes";
import { departureWindow } from "./engine/departure-window";
import type { RouteCheckInput } from "./engine/route-check";
import { checkRouteYielding } from "./engine/route-check";
import { DEFAULT_REPAIR, repairRoute } from "./engine/route-repair";
import type { OwnTrack } from "./livechart/tracks";
import { levelOf } from "./model/level-plan";
import type { PlanningApiV1, SessionResult } from "./planning-api";
import type { SessionSources } from "./planning-session";
import { sessionFor } from "./planning-session";
import type {
  ApiSnapshot,
  Described,
  FromThread,
  MountRef,
  Port,
  SessionDescribed,
  ToThread
} from "./request-thread-protocol";
import { abortText, isA, message, monotonic } from "./request-thread-protocol";
import type { CacheOptions } from "./spatial/block-cache";
import { DEFAULT_CACHE } from "./spatial/block-cache";
import type { ChartIndex } from "./spatial/chart-index";
import { mountedIndex, mountLost } from "./spatial/index-mount";

/**
 * The request thread's side (plan §6): route checks, repairs, departure windows and hosted
 * planning jobs, run on indexes mounted from the server's thread and water levels made from
 * its plans. It runs the same engine functions the server's thread runs inline, and holds no
 * state of its own that an answer depends on.
 */

/**
 * A block is read where a query reaches it, whatever its size: this thread may wait for the
 * disk, and no query then reads a stand-in for a block that is on it.
 */
export const THREAD_CACHE: CacheOptions = { ...DEFAULT_CACHE, syncBytes: Infinity };

/** What a hosted function is called with. */
export interface Host {
  /** The planning API as this thread serves it: sessions run here, `prepare` is refused. */
  api: PlanningApiV1;
  /** Aborts when the request does. */
  signal: AbortSignal;
}

export interface RuntimeOptions {
  cache?: CacheOptions;
  /** Loads a hosted job's module; `require` by default. */
  load?: (module: string) => unknown;
}

type Admitted = Extract<ToThread, { t: "session" }>;
type Reply = Extract<ToThread, { t: "reply" }>;

class Unmounted extends Error {}

/** A session's job under way; `live` until it ends. */
interface Turn {
  live: boolean;
}

const NESTED =
  "asked from within a session's job: it would wait for the turn in the request queue the session holds";
const ENDED = "the job ended";

/** The features a hosted job's API serves: the main thread's less what only it can do. */
const MAIN_ONLY = new Set(["prepare", "corridor", "survey", "held", "offload"]);

interface Stop {
  signal: AbortSignal;
  /** Aborts `signal` now: the server's thread said the request was aborted. */
  abort(): void;
  pause(): Promise<void>;
}

/** One job's abort flag as a signal, and the pause that reads it. */
function stopOf(flagged: SharedArrayBuffer): Stop {
  const flag = new Int32Array(flagged);
  const stop = new AbortController();
  const abort = (): void => {
    if (!stop.signal.aborted) {
      stop.abort(new Error("request aborted"));
    }
  };
  const check = (): boolean => {
    if (Atomics.load(flag, 0) !== 0) {
      abort();
    }
    return stop.signal.aborted;
  };
  // Aborted while the job was on its way here: the signal says so from the start.
  check();
  return {
    signal: stop.signal,
    abort,
    // A real turn of the event loop: messages arrive and the block cache trims in it.
    pause: () =>
      new Promise((resolve, reject) =>
        setImmediate(() => (check() ? reject(stop.signal.reason) : resolve()))
      )
  };
}

type RunJob = Extract<ToThread, { t: "run" }>;
type HostJob = Extract<ToThread, { t: "host" }>;
type SessionArgs = Parameters<PlanningApiV1["session"]>;

/**
 * Why a request was not asked: posting it threw, as for a function among its values. Nothing
 * was posted, so nothing waits for an answer.
 */
const notCopied = (what: string, err: unknown): string =>
  `the ${what} cannot be copied to the server's thread: ${message(err)}`;

/** The input and the sources of a description, its clock running on from when it was made. */
function inputOf(d: Described): { input: RouteCheckInput; src: SessionSources; now: () => number } {
  const now = (): number => d.now + (monotonic() - d.made);
  const waterLevel = levelOf(d.low, now);
  const highWater = d.high && levelOf(d.high, now);
  return {
    input: { ...d.input, waterLevel, ...(highWater && { highWater }) },
    src: { waterLevel, ...(highWater && { highWater }) },
    now
  };
}

type Pause = () => Promise<void>;

/**
 * The session of a description over `index`, as `sessionFor` makes it on the server's thread,
 * charged to the hosted job's `scope`, which stays in this thread as the job's sessions do.
 */
function sessionOver(index: ChartIndex, desc: SessionDescribed, pause: Pause, scope?: object) {
  const { input, src } = inputOf(desc);
  const ownTracks = (): readonly OwnTrack[] => desc.tracks ?? [];
  return sessionFor({ ...src, ownTracks }, index, input, desc.params, pause, scope);
}

class Runtime {
  private readonly mounts = new Map<number, ChartIndex>();
  private readonly sessions = new Map<number, (m: Admitted) => void>();
  private readonly calls = new Map<number, (m: Reply) => void>();
  /** The jobs under way, each with what aborts it. */
  private readonly stops = new Map<number, () => void>();
  /** The session whose job the running code descends from, if any. */
  private readonly turn = new AsyncLocalStorage<Turn>();
  /** The boat's own tracks as the last admission to bring them had them. */
  private tracks: readonly OwnTrack[] = [];
  private nextId = 1;

  constructor(
    private readonly port: Port<FromThread, ToThread>,
    private readonly opts: RuntimeOptions
  ) {}

  receive(m: ToThread): void {
    switch (m.t) {
      case "run":
        // In a turn of its own, so a throw before the first pause is the job's, not the port's.
        this.finish(
          m.id,
          Promise.resolve().then(() => this.run(m))
        );
        break;
      case "host":
        this.finish(
          m.id,
          Promise.resolve().then(() => this.host(m))
        );
        break;
      case "session": {
        const got = this.withTracks(m);
        this.sessions.get(m.sid)?.(got);
        this.sessions.delete(m.sid);
        break;
      }
      case "reply":
        this.calls.get(m.cid)?.(m);
        this.calls.delete(m.cid);
        break;
      case "stop":
        this.stops.get(m.id)?.();
        break;
      case "drop":
        m.ids.forEach((id) => this.mounts.delete(id));
        break;
    }
  }

  /**
   * `m` with the boat's tracks: those it brings, else those the last admission brought. Taken
   * as each admission arrives, also one whose session was cancelled on the way: the server's
   * thread counts the tracks it posted as held here.
   */
  private withTracks(m: Admitted): Admitted {
    const a = m.admitted;
    if (!a.ok) {
      return m;
    }
    this.tracks = a.desc.tracks ?? this.tracks;
    return { ...m, admitted: { ...a, desc: { ...a.desc, tracks: this.tracks } } };
  }

  private finish(id: number, work: Promise<unknown>): void {
    const done = (m: FromThread): void => {
      // Over before its signal aborts: what a listener of the signal asks is refused (`unasked`).
      const abort = this.stops.get(id);
      this.stops.delete(id);
      try {
        this.port.postMessage(m);
      } catch (err) {
        // A value that cannot be copied: the job still ends, with that for its error.
        this.port.postMessage({ t: "done", id, ok: false, error: notCopied("job's value", err) });
      } finally {
        // A session the job left running ends at its next pause.
        abort?.();
      }
    };
    work.then(
      (value) => done({ t: "done", id, ok: true, value }),
      (err: unknown) =>
        done({
          t: "done",
          id,
          ok: false,
          error: message(err),
          ...(isA(err, Unmounted) && { unmounted: true })
        })
    );
  }

  private stopFor(m: RunJob | HostJob): Stop {
    const stop = stopOf(m.abort);
    this.stops.set(m.id, stop.abort);
    return stop;
  }

  private indexOf(ref: MountRef): ChartIndex {
    for (const id of ref.drop ?? []) {
      this.mounts.delete(id);
    }
    let index = this.mounts.get(ref.id);
    if (!index) {
      if (!ref.mount) {
        throw new Unmounted(`chart index ${ref.id} is not held by the request thread`);
      }
      try {
        index = mountedIndex(ref.mount, this.opts.cache ?? THREAD_CACHE);
      } catch (err) {
        throw new Unmounted(message(err));
      }
      this.mounts.set(ref.id, index);
    }
    if (ref.adjust) {
      // Only what changed: a raster kept for a store reads those that meet it.
      const to = index.pyramid.adjustments;
      if (ref.adjust.full) {
        to.clear();
      }
      for (const key of ref.adjust.drop ?? []) {
        to.delete(key);
      }
      for (const [key, values] of ref.adjust.set) {
        to.set(key, values);
      }
    }
    return index;
  }

  /**
   * Whether the file of mounted index `id` was replaced and blocks of it read as stand-ins
   * (`mountLost`). The index is let go then: the next job over it mounts it again, or is
   * refused the mount.
   */
  private lost(id: number, index: ChartIndex): boolean {
    if (!mountLost(index)) {
      return false;
    }
    this.mounts.delete(id);
    return true;
  }

  private async run(m: RunJob): Promise<unknown> {
    const index = this.indexOf(m.index);
    const { input } = inputOf(m.desc);
    const { pause } = this.stopFor(m);
    const value = await this.work(m, index, input, pause);
    if (this.lost(m.index.id, index)) {
      // The server's thread may hold the blocks this one could not read: it does the work.
      throw new Unmounted("the chart index file was replaced while the request ran");
    }
    return value;
  }

  private work(
    m: RunJob,
    index: ChartIndex,
    input: RouteCheckInput,
    pause: () => Promise<void>
  ): Promise<unknown> {
    switch (m.work.kind) {
      case "check":
        // Checked at the instant its inputs were taken, as on the server's thread.
        return checkRouteYielding(index, input, m.desc.now, pause);
      case "repair":
        return repairRoute(index, input, DEFAULT_REPAIR, pause);
      case "window":
        return departureWindow(index, input, m.work.from, m.work.to, m.work.step, pause);
    }
  }

  private host(m: HostJob): unknown {
    const stop = this.stopFor(m);
    // Aborted on its way here: the function is not called, as when it was aborted before.
    stop.signal.throwIfAborted();
    const load = this.opts.load ?? ((file: string): unknown => require(file));
    const fn = (load(m.job.module) as Record<string, unknown>)[m.job.name ?? "default"];
    if (typeof fn !== "function") {
      throw new Error(`${m.job.module} has no function ${m.job.name ?? "default"}`);
    }
    const hosted: Host = { api: this.apiFor(m, stop), signal: stop.signal };
    return (fn as (host: Host, args: unknown) => unknown)(hosted, m.job.args);
  }

  /** The planning API a hosted job gets: what the server's thread answered last, and sessions here. */
  private apiFor(m: HostJob, stop: Stop): PlanningApiV1 {
    let snap: ApiSnapshot = m.api;
    const taken = (api: ApiSnapshot): void => {
      snap = api;
    };
    return {
      version: 1,
      get provider() {
        return snap.provider;
      },
      get features() {
        return snap.features.filter((f) => !MAIN_ONLY.has(f));
      },
      unavailable: () => snap.unavailable,
      coverage: () => snap.coverage,
      defaults: () => snap.defaults,
      session: <T>(...args: SessionArgs) => this.session<T>(m.id, stop, taken, args),
      routeCheck: (body: unknown, signal?: AbortSignal) => this.call(m.id, taken, body, signal),
      prepare: () =>
        Promise.resolve({
          ok: false,
          status: 501,
          error: "an index is prepared on the server's thread, before the job is handed over"
        })
    };
  }

  /**
   * Tells the server's thread when the signal of operation `op` of job `id` aborts, so the
   * operation ends there as it does here and the job's others go on. Returns what stops the
   * telling. Called once the operation is posted: the server's thread drops what is told of
   * one it has not heard of, and a signal aborted as the request was copied is told of here.
   */
  private watch(id: number, op: number, signal: AbortSignal | undefined): () => void {
    if (!signal) {
      return () => undefined;
    }
    const cancel = (): void =>
      this.port.postMessage({ t: "cancel", id, op, why: message(signal.reason) });
    if (signal.aborted) {
      cancel();
    }
    signal.addEventListener("abort", cancel, { once: true });
    return () => signal.removeEventListener("abort", cancel);
  }

  /**
   * Why a session or route check of job `id` is not asked of the server's thread, if it is not.
   * Once the job's `done` is posted the server's thread answers nothing asked for it, so what
   * a continuation the job left behind asks would wait for ever: 503. Within a session's job
   * the session holds the queue's turn until that job ends, so a job that awaited the request
   * would wait for itself: 409. One whose signal is aborted already answers 503 here, before
   * its parameters or body are looked at, and is not posted.
   */
  private unasked(
    id: number,
    signal: AbortSignal | undefined
  ): { status: number; error: string } | undefined {
    if (!this.stops.has(id)) {
      return { status: 503, error: ENDED };
    }
    if (signal?.aborted) {
      return { status: 503, error: abortText(signal) };
    }
    return this.turn.getStore()?.live === true ? { status: 409, error: NESTED } : undefined;
  }

  /** A hosted job's route check: the service on the server's thread answers it. */
  private async call(
    id: number,
    taken: (api: ApiSnapshot) => void,
    body: unknown,
    signal: AbortSignal | undefined
  ): Promise<ApiReply> {
    const no = this.unasked(id, signal);
    if (no) {
      return { status: no.status, body: { errors: [no.error] } };
    }
    const cid = this.nextId++;
    let unwatch = (): void => undefined;
    let got: Reply;
    try {
      got = await new Promise<Reply>((resolve) => {
        this.calls.set(cid, resolve);
        this.port.postMessage({ t: "call", id, cid, body });
        unwatch = this.watch(id, cid, signal);
      });
    } catch (err) {
      this.calls.delete(cid);
      return { status: 400, body: { errors: [notCopied("route check body", err)] } };
    } finally {
      unwatch();
    }
    taken(got.api);
    if ("thrown" in got.reply) {
      throw new Error(got.reply.thrown);
    }
    return got.reply;
  }

  /** What the server's thread answers a session asked of it: admitted at its turn, or refused. */
  private async admission(
    id: number,
    sid: number,
    taken: (api: ApiSnapshot) => void,
    params: SessionArgs[0]
  ): Promise<Admitted["admitted"]> {
    let got: Admitted;
    try {
      got = await new Promise<Admitted>((resolve) => {
        this.sessions.set(sid, resolve);
        this.port.postMessage({ t: "open", id, sid, params });
      });
    } catch (err) {
      this.sessions.delete(sid);
      return { ok: false, status: 400, error: notCopied("session parameters", err) };
    }
    taken(got.api);
    return got.admitted;
  }

  /** A session: admitted and queued by the server's thread, its job run here at its turn. */
  private async session<T>(
    id: number,
    stop: Stop,
    taken: (api: ApiSnapshot) => void,
    [params, signal, job, scope]: SessionArgs
  ): Promise<SessionResult<T>> {
    const no = this.unasked(id, signal);
    if (no) {
      return { ok: false, ...no };
    }
    const sid = this.nextId++;
    // Posted before this returns, and watched from then on.
    const asked = this.admission(id, sid, taken, params);
    const unwatch = this.watch(id, sid, signal);
    const admitted = await asked;
    if (!admitted.ok) {
      unwatch();
      return admitted;
    }
    const pause = async (): Promise<void> => {
      await stop.pause();
      signal.throwIfAborted();
    };
    const { index: ref, desc } = admitted;
    const held: Turn = { live: true };
    let index: ChartIndex | undefined;
    let unmounted = false;
    try {
      // Before anything can refuse the session: the server's thread counts the index and the
      // soundings sent with this admission as held here.
      index = this.indexOf(ref);
      // Aborted, or its job ended, while the admission was on its way: the job is not started.
      stop.signal.throwIfAborted();
      signal.throwIfAborted();
      const s = sessionOver(index, desc, pause, scope);
      return { ok: true, value: (await this.turn.run(held, () => job(s))) as T };
    } catch (err) {
      const gone = signal.aborted ? signal : stop.signal.aborted ? stop.signal : undefined;
      unmounted = isA(err, Unmounted);
      if (gone || unmounted) {
        return { ok: false, status: 503, error: message(gone ? gone.reason : err) };
      }
      throw err;
    } finally {
      held.live = false;
      unwatch();
      // A file replaced under the session: its blocks not yet read were stand-ins, as on the
      // server's thread, and the index is not held for the next job. The number told is of
      // the offer the session ran on: the index mounted since has another, and stays.
      unmounted ||= index !== undefined && this.lost(ref.id, index);
      this.port.postMessage({ t: "close", id, sid, ...(unmounted && { unmounted: ref.id }) });
    }
  }
}

/** Serves the thread's side of `port` until the port closes. */
export function serveThread(port: Port<FromThread, ToThread>, opts: RuntimeOptions = {}): void {
  const runtime = new Runtime(port, opts);
  port.on("message", (m) => runtime.receive(m));
}
