import fs from "fs";
import path from "path";
import { Worker } from "worker_threads";
import type { ApiReply } from "./api/routes";
import type { SessionParams, SessionResult } from "./planning-api";
import type {
  ApiSnapshot,
  Described,
  FromThread,
  HostedJob,
  Port,
  SessionDescribed,
  ToThread,
  Work
} from "./request-thread-protocol";
import { abortText, message } from "./request-thread-protocol";
import type { ChartIndex } from "./spatial/chart-index";
import { Mounts } from "./request-thread-mounts";

export { MAX_MOUNTS } from "./request-thread-mounts";

/**
 * The request thread, from the server's side (plan §6). The route services' long work (a route
 * check, a repair, a departure window, a planner's search) blocks the thread it runs on between
 * its pauses; run on the server's thread, that is every delta, every REST request and the
 * look-ahead tick. One worker thread, started at the first request that can use it and kept
 * until the plugin stops, takes that work. The server's thread keeps the request queue, the
 * admission of each job and everything that changes: the thread is handed the chart index
 * (`spatial/index-mount.ts`), the water levels as plans (`model/level-plan.ts`) and the living
 * chart's adjustments, each as it stood when the job's turn came.
 *
 * A request the thread cannot take runs on the server's thread as before: no worker file
 * (tests run from `src/`), a water-level function with no plan, an index the thread cannot
 * open. After MAX_FAILURES deaths in a row the thread is left off until the plugin restarts.
 */

/** Deaths in a row after which the thread is not started again. */
const MAX_FAILURES = 3;
/**
 * How long a job may run on after its abort or stop before the worker is taken as lost and
 * terminated (`start`): abort is cooperative, and a job that reads neither its flag nor its
 * signal would hold its sessions' queue turns until the plugin restarts. Well over the
 * longest step without a pause: a 25 km² box query or a 2^20-cell raster on a Raspberry Pi 4.
 */
export const STOP_GRACE_MS = 30_000;

/** The worker as this module uses it; a test gives a channel in the same thread. */
export interface ThreadHandle extends Port<ToThread, FromThread> {
  on(event: "message", listener: (message: FromThread) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  terminate(): unknown;
  /** Lets the process end while the thread idles; a channel in the same thread has none. */
  unref?(): unknown;
}

/** What a hosted job's planning API asks of the server's thread. */
export interface HostServe {
  snapshot(): ApiSnapshot;
  /**
   * Admits a session as `PlanningApiV1.session` does, and at its turn in the request queue
   * calls `run` with the index and the session as values; the turn lasts until `run` settles.
   */
  session(
    params: SessionParams,
    signal: AbortSignal,
    run: (index: ChartIndex, desc: SessionDescribed) => Promise<void>
  ): Promise<SessionResult<void>>;
  routeCheck(body: unknown, signal: AbortSignal): Promise<ApiReply>;
}

/** The answer to a hosted job whose request was aborted. */
export const abortedHost = (signal: AbortSignal) =>
  ({
    ok: false,
    status: 503,
    error: abortText(signal)
  }) as const;

/** The thread did the work, or died doing it. */
export type ThreadResult<T> = { ok: true; value: T } | { ok: false; error: string };

type Done = Extract<FromThread, { t: "done" }>;
type Outcome = Done | { lost: string };

interface Job {
  /**
   * Aborts when the request does and when the job ends, so a session of it still waiting for
   * its turn in the queue leaves the queue.
   */
  life: AbortController;
  serve: HostServe | undefined;
  /** Sessions the job holds a queue turn for, each with what ends the turn. */
  sessions: Map<number, () => void>;
  /** The job's sessions and route checks under way, each with what cancels it alone. */
  ops: Map<number, AbortController>;
  /** Sets the job's abort flag and tells the thread. */
  stop(): void;
  settle(o: Outcome): void;
}

const NOT_HERE = { ok: false, status: 501, error: "no request thread to run the job in" } as const;
const NOT_POSTED = { ...NOT_HERE, error: "the job cannot be copied to the thread" } as const;

/** Starts the worker; undefined where its compiled file is not beside this one. */
export function spawnRequestThread(): ThreadHandle | undefined {
  const file = path.join(__dirname, "request-thread-worker.js");
  if (!fs.existsSync(file)) {
    return undefined;
  }
  return new Worker(file);
}

export class RequestThread {
  private handle: ThreadHandle | undefined;
  private off = false;
  private failures = 0;
  private nextId = 1;
  private readonly mounts = new Mounts();
  /** The boat's own tracks the thread took last: the array itself, a changed list being a new one. */
  private tracks: SessionDescribed["tracks"];
  private readonly jobs = new Map<number, Job>();

  constructor(
    private readonly spawn: () => ThreadHandle | undefined = spawnRequestThread,
    private readonly log: (message: string) => void = () => undefined,
    private readonly stopGraceMs: number = STOP_GRACE_MS
  ) {}

  /** "off" once it cannot run here, "running" while the worker lives, else "idle". */
  state(): "off" | "idle" | "running" {
    return this.off ? "off" : this.handle ? "running" : "idle";
  }

  /**
   * Runs `work` over `index` in the thread. Undefined when the thread cannot take it, and
   * nothing ran: the caller does the work itself. Rejects with the signal's reason once
   * `signal` is aborted, and with the work's own error when it throws.
   */
  async run<T>(
    work: Work,
    index: ChartIndex,
    desc: Described,
    signal: AbortSignal
  ): Promise<ThreadResult<T> | undefined> {
    const h = this.port();
    if (!h) {
      return undefined;
    }
    const { ref, sent } = this.mounts.ref(index);
    const started = this.start(h, signal, undefined, (id, abort) => ({
      t: "run",
      id,
      abort,
      work,
      index: ref,
      desc
    }));
    if (!started) {
      return undefined;
    }
    sent();
    const o = await started;
    if (signal.aborted) {
      throw signal.reason;
    }
    if ("lost" in o) {
      return { ok: false, error: `the request thread stopped (${o.lost}); try again` };
    }
    if (o.ok) {
      this.failures = 0;
      return { ok: true, value: o.value as T };
    }
    if (o.unmounted) {
      this.mounts.unmounted(ref.id);
      return undefined;
    }
    throw new Error(o.error);
  }

  /**
   * Runs a hosted job in the thread (`PlanningApiV1.offload`): 501 when there is no thread or
   * the job cannot be copied to it, and nothing ran, 503 when the request was aborted or the
   * thread died, 500 with the job's own error when it throws.
   */
  async host<T>(job: HostedJob, serve: HostServe, signal: AbortSignal): Promise<SessionResult<T>> {
    if (signal.aborted) {
      // Not posted: the thread would call the function before it heard of the abort.
      return abortedHost(signal);
    }
    const h = this.port();
    const started =
      h &&
      this.start(h, signal, serve, (id, abort) => ({
        t: "host",
        id,
        abort,
        job,
        api: serve.snapshot()
      }));
    if (!started) {
      // Nothing ran: there is no thread, or the job could not be posted to the one there is.
      // A request given up as its job was copied is answered as one given up, not "run it".
      return signal.aborted ? abortedHost(signal) : h ? NOT_POSTED : NOT_HERE;
    }
    const o = await started;
    if (signal.aborted) {
      return abortedHost(signal);
    }
    if ("lost" in o) {
      return { ok: false, status: 503, error: `the request thread stopped (${o.lost}); try again` };
    }
    if (o.ok) {
      this.failures = 0;
      return { ok: true, value: o.value as T };
    }
    return { ok: false, status: 500, error: o.error };
  }

  /**
   * The owner of `index` let it go (a chart box replaced, a planning box released and drained):
   * the thread drops its copy now, with its block cache and kept rasters, instead of when a
   * fourth index is offered. A job still running over it keeps it until the job ends.
   */
  forget(index: ChartIndex): void {
    const id = this.mounts.forget(index);
    if (id !== undefined && this.handle) {
      this.send(this.handle, { t: "drop", ids: [id] });
    }
  }

  /** Terminates the worker; work in it ends as lost, and nothing starts it again. */
  stop(): void {
    this.off = true;
    const h = this.handle;
    this.handle = undefined;
    this.mounts.clear();
    this.tracks = undefined;
    this.end("plugin stopped");
    void h?.terminate();
  }

  private port(): ThreadHandle | undefined {
    if (this.handle || this.off) {
      return this.handle;
    }
    let h: ThreadHandle | undefined;
    try {
      h = this.spawn();
    } catch (err) {
      this.failed(`could not start: ${message(err)}`);
      return undefined;
    }
    if (!h) {
      this.off = true;
      return undefined;
    }
    const worker = h;
    worker.on("message", (m) => this.receive(worker, m));
    worker.on("error", (err) => this.lost(worker, message(err)));
    worker.on("exit", (code) => this.lost(worker, `exit code ${code}`));
    // The thread never keeps the server's process alive. After the listeners: the first
    // "message" listener refs a worker's port again.
    worker.unref?.();
    this.handle = worker;
    return worker;
  }

  private failed(why: string): void {
    this.failures++;
    if (this.failures >= MAX_FAILURES) {
      this.off = true;
    }
    this.log(
      `underkeel request thread: ${why}${this.off ? "; requests run on the server's thread until the plugin restarts" : ""}`
    );
  }

  /**
   * The worker `h` is gone, or given up. `counted` false for one terminated because a job did
   * not stop: that is the job's fault, and counted toward MAX_FAILURES it would move the job
   * that does not stop onto the server's thread, where it would never end.
   */
  private lost(h: ThreadHandle, why: string, counted = true): void {
    if (this.handle !== h) {
      return;
    }
    this.handle = undefined;
    this.mounts.clear();
    this.tracks = undefined;
    if (counted) {
      this.failed(why);
    } else {
      this.log(`underkeel request thread: ${why}; a new one starts at the next request`);
    }
    this.end(why);
    void h.terminate();
  }

  private end(why: string): void {
    for (const job of [...this.jobs.values()]) {
      // A thread that is slow to end stops its work at the next pause.
      job.stop();
      job.settle({ lost: why });
    }
  }

  /** Posts a job; undefined when it cannot be posted to a thread still there, else its outcome. */
  private start(
    h: ThreadHandle,
    signal: AbortSignal,
    serve: HostServe | undefined,
    make: (id: number, abort: SharedArrayBuffer) => ToThread
  ): Promise<Outcome> | undefined {
    const id = this.nextId++;
    const abort = new SharedArrayBuffer(4);
    const flag = new Int32Array(abort);
    const life = new AbortController();
    let grace: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      Atomics.store(flag, 0, 1);
      if (signal.aborted) {
        life.abort(signal.reason);
      }
      // The flag is read at a pause; the message reaches a job that waits without one.
      if (this.handle === h) {
        this.send(h, { t: "stop", id });
        // A job that still has not ended after the grace is given up with its worker.
        grace ??= setTimeout(() => {
          const s = Math.round(this.stopGraceMs / 1000);
          this.lost(h, `a job did not stop within ${s} s of its abort`, false);
        }, this.stopGraceMs);
        grace.unref?.();
      }
    };
    const sessions = new Map<number, () => void>();
    let resolve: (o: Outcome) => void = () => undefined;
    const outcome = new Promise<Outcome>((r) => (resolve = r));
    // Every end of the job, posted or not, comes here: nothing of it outlives the job, the
    // grace timer an abort armed included.
    const settle = (o: Outcome): void => {
      clearTimeout(grace);
      signal.removeEventListener("abort", stop);
      this.jobs.delete(id);
      // A session still waiting for its turn is refused; one holding a turn gives it back.
      life.abort(new Error("the job ended"));
      [...sessions.values()].forEach((release) => release());
      resolve(o);
    };
    this.jobs.set(id, { life, serve, sessions, ops: new Map(), stop, settle });
    // Known and heard before the job is posted, since copying it can run the caller's code: a
    // signal aborted there sets the flag the thread reads when it takes the job, and a stop
    // there ends the job as lost.
    signal.addEventListener("abort", stop, { once: true });
    if (!this.send(h, make(id, abort)) && this.jobs.has(id)) {
      settle({ lost: "the job was not posted" });
      return undefined;
    }
    if (signal.aborted) {
      stop();
    }
    return outcome;
  }

  /** False when the message cannot be copied to the thread. */
  private send(h: ThreadHandle, m: ToThread): boolean {
    try {
      h.postMessage(m);
      return true;
    } catch (err) {
      this.log(`underkeel request thread: ${m.t} not sent: ${message(err)}`);
      return false;
    }
  }

  private receive(h: ThreadHandle, m: FromThread): void {
    if (this.handle !== h) {
      return;
    }
    if (m.t === "close" && m.unmounted !== undefined) {
      // That offer is not held after all: the next job over its index sends it again. Also
      // when the job is over, as when it ended while its session's admission was on the way.
      this.mounts.unmounted(m.unmounted);
    }
    const job = this.jobs.get(m.id);
    if (!job) {
      return;
    }
    switch (m.t) {
      case "done":
        job.settle(m);
        break;
      case "open":
        this.open(h, job, m);
        break;
      case "close":
        job.sessions.get(m.sid)?.();
        break;
      case "call":
        this.call(h, job, m);
        break;
      case "cancel":
        job.ops.get(m.op)?.abort(new Error(m.why));
        break;
    }
  }

  /**
   * The signal of one session or route check of `job`: the job's life, and the operation's own
   * cancellation, which the thread tells of. One aborted before it was asked never comes here:
   * the thread answers it.
   */
  private op(job: Job, op: number): AbortSignal {
    const own = new AbortController();
    job.ops.set(op, own);
    return AbortSignal.any([job.life.signal, own.signal]);
  }

  /** A hosted job asked for a session: it is admitted here, and run in the thread at its turn. */
  private open(h: ThreadHandle, job: Job, m: Extract<FromThread, { t: "open" }>): void {
    const serve = job.serve;
    if (!serve) {
      return;
    }
    const { sid } = m;
    const refuse = (status: number, error: string, retryAfter?: number): void => {
      const admitted = { ok: false, status, error } as const;
      this.send(h, {
        t: "session",
        sid,
        api: serve.snapshot(),
        admitted: retryAfter === undefined ? admitted : { ...admitted, retryAfter }
      });
    };
    let handed = false;
    const run = (index: ChartIndex, desc: SessionDescribed): Promise<void> =>
      new Promise((release) => {
        if (job.life.signal.aborted) {
          // The job ended while this waited: nothing is left to close the turn.
          release();
          return;
        }
        const { ref, sent } = this.mounts.ref(index);
        // The tracks go only when they are not the list the thread took last.
        const { tracks, ...rest } = desc;
        const held = tracks === this.tracks;
        const admitted = { ok: true, index: ref, desc: held ? rest : desc } as const;
        if (!this.send(h, { t: "session", sid, api: serve.snapshot(), admitted })) {
          release();
          return;
        }
        sent();
        this.tracks = tracks;
        handed = true;
        job.sessions.set(sid, () => {
          job.sessions.delete(sid);
          release();
        });
      });
    serve.session(m.params, this.op(job, sid), run).then(
      (r) => {
        job.ops.delete(sid);
        if (!handed) {
          if (r.ok) {
            refuse(503, "the session could not be handed over");
          } else {
            refuse(r.status, r.error, r.retryAfter);
          }
        }
      },
      (err: unknown) => {
        job.ops.delete(sid);
        if (!handed) {
          refuse(500, message(err));
        }
      }
    );
  }

  /** A hosted job's route check: the service on this thread answers it. */
  private call(h: ThreadHandle, job: Job, m: Extract<FromThread, { t: "call" }>): void {
    const serve = job.serve;
    if (!serve) {
      return;
    }
    const { cid } = m;
    const thrown = (err: unknown): void => {
      job.ops.delete(cid);
      this.send(h, { t: "reply", cid, api: serve.snapshot(), reply: { thrown: message(err) } });
    };
    serve.routeCheck(m.body, this.op(job, cid)).then((reply) => {
      if (!this.send(h, { t: "reply", cid, api: serve.snapshot(), reply })) {
        thrown("the reply could not be handed over");
      }
      job.ops.delete(cid);
    }, thrown);
  }
}
