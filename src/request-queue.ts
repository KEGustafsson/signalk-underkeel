import type { ApiReply } from "./api/routes";

/**
 * Who a job waits for: its share of the line and, within it, its client. Each share has its
 * own waiting places, so callers of one share cannot fill another's.
 */
export interface QueueShare {
  name: string;
  /** Jobs of the share that may wait beside the one running; more are refused. */
  waiting: number;
  /** Of those, the most one client may hold. */
  perClient?: number;
}

/** Requests the queue holds beside the one running for in-process callers; more are refused. */
export const MAX_WAITING = 4;

/** In-process callers: the planning API, signalk-route-planner's searches among them. */
export const IN_PROCESS: QueueShare = { name: "in-process", waiting: MAX_WAITING };

/**
 * REST callers, any readonly client among them: a client looping long route checks holds at
 * most two places, and REST callers together three, so the planner's places stay free.
 */
export const REST: QueueShare = { name: "rest", waiting: 3, perClient: 2 };

/**
 * A hosted job's session once one of its sessions had a turn (`offloadOver`): a plan half done
 * is not refused for the requests that queued meanwhile. Its places are bounded by the sessions
 * the job asks at once.
 */
export const RESUMED: QueueShare = { name: "resumed", waiting: Infinity };

interface Waiting {
  start: (beside: boolean) => void;
  share: QueueShare;
  client?: string;
  light: boolean;
}

/**
 * Marks `work` as done in the request thread while the job holding the turn awaits it: the
 * server's thread is free meanwhile (`RequestQueue.light`).
 */
export type Away = <T>(work: Promise<T>) => Promise<T>;

/** A job of the queue: its signal, and `away` to mark the work it awaits in the request thread. */
export type QueuedJob = (signal: AbortSignal, away: Away) => Promise<ApiReply>;

/** The request queue as the route services use it. */
export interface RouteQueue {
  readonly stopSignal: AbortSignal;
  /** `job` at its turn; `share` in place of the caller's own (`RESUMED`). */
  run(client: AbortSignal, job: QueuedJob, share?: QueueShare): Promise<ApiReply>;
}

/** The queue as a REST caller has it: with `light` for `POST /query`. */
export interface CallerQueue extends RouteQueue {
  light(client: AbortSignal, job: (signal: AbortSignal) => Promise<ApiReply>): Promise<ApiReply>;
}

const here: Away = (work) => work;

/**
 * One request's heavy work at a time (route check, repair, departure window, query, planning
 * searches), in the order asked; a job past its share's waiting places (`QueueShare`) is
 * refused with 503. Each job runs with a signal that aborts when its client goes away or the
 * plugin stops; it is checked at every pause, so an abandoned request stops within one slice
 * and never answers with a partial result.
 */
export class RequestQueue implements RouteQueue {
  private running = false;
  /** The job holding the turn: how many of its awaits are work in the request thread. */
  private holder: { away: number } | undefined;
  private readonly waiting: Waiting[] = [];
  private stopped = new AbortController();

  /**
   * Aborts on the next `abortAll`. A request takes it before any awaited work, so a stop
   * while it still prepares (a route fetched by reference) reaches it too.
   */
  get stopSignal(): AbortSignal {
    return this.stopped.signal;
  }

  /** Aborts the running and every waiting job; later jobs run as usual. */
  abortAll(reason: string): void {
    this.stopped.abort(new Error(reason));
    this.stopped = new AbortController();
  }

  /** The queue as `share`'s caller `client` (a remote address) uses it. */
  for(share: QueueShare, client?: string): CallerQueue {
    const stopSignal = (): AbortSignal => this.stopSignal;
    return {
      get stopSignal() {
        return stopSignal();
      },
      run: (signal, job, own) => this.run(signal, job, own ?? share, client),
      light: (signal, job) => this.light(signal, job, share, client)
    };
  }

  run(
    client: AbortSignal,
    job: QueuedJob,
    share: QueueShare = IN_PROCESS,
    from?: string
  ): Promise<ApiReply> {
    return this.queued(client, job, share, from, false);
  }

  /**
   * A job of a few milliseconds on the server's thread, done in one go (`POST /query`): while
   * the job holding the turn awaits its work in the request thread (`Away`), it runs beside
   * it, also when it was waiting; otherwise it waits its turn as any job does.
   */
  light(
    client: AbortSignal,
    job: (signal: AbortSignal) => Promise<ApiReply>,
    share: QueueShare = IN_PROCESS,
    from?: string
  ): Promise<ApiReply> {
    return this.queued(client, job, share, from, true);
  }

  private async queued(
    client: AbortSignal,
    job: QueuedJob,
    share: QueueShare,
    from: string | undefined,
    light: boolean
  ): Promise<ApiReply> {
    const signal = AbortSignal.any([client, this.stopped.signal]);
    if (signal.aborted) {
      // No abort event is left to hear, so it would wait out the line for nothing: a job that
      // holds the turn and awaits this one would wait for itself.
      return aborted(signal);
    }
    if (light && this.isAway()) {
      return this.beside(signal, job);
    }
    const full = this.running ? this.full(share, from) : undefined;
    if (full !== undefined) {
      return {
        status: 503,
        body: { errors: [`busy: ${full}; try again shortly`] },
        headers: { "Retry-After": "2" }
      };
    }
    if (this.running) {
      const at = await this.turn(signal, share, from, light);
      if (at !== "turn") {
        return at === "beside" ? this.beside(signal, job) : aborted(signal);
      }
    }
    return this.holding(signal, job);
  }

  /** `job` holding the turn, handed on to the next waiting when it ends. */
  private async holding(signal: AbortSignal, job: QueuedJob): Promise<ApiReply> {
    this.running = true;
    const holder = { away: 0 };
    this.holder = holder;
    const away: Away = (work) => {
      holder.away++;
      this.startLight();
      return work.finally(() => holder.away--);
    };
    try {
      signal.throwIfAborted();
      return await job(signal, away);
    } catch (err) {
      if (signal.aborted) {
        return aborted(signal);
      }
      throw err;
    } finally {
      this.holder = undefined;
      // The next job inherits `running`, so a request arriving now cannot run beside it.
      const next = this.waiting.shift();
      if (next) {
        next.start(false);
      } else {
        this.running = false;
      }
    }
  }

  private isAway(): boolean {
    return this.running && this.holder !== undefined && this.holder.away > 0;
  }

  /** A light job run beside the one holding the turn, which it neither takes nor hands on. */
  private async beside(signal: AbortSignal, job: QueuedJob): Promise<ApiReply> {
    try {
      signal.throwIfAborted();
      return await job(signal, here);
    } catch (err) {
      if (signal.aborted) {
        return aborted(signal);
      }
      throw err;
    }
  }

  /** The job holding the turn went to the request thread: the light jobs waiting run now. */
  private startLight(): void {
    for (const w of this.waiting.filter((x) => x.light)) {
      this.waiting.splice(this.waiting.indexOf(w), 1);
      w.start(true);
    }
  }

  /** Why a job of `share` from `client` cannot wait now; undefined when it can. */
  private full(share: QueueShare, client: string | undefined): string | undefined {
    const ours = this.waiting.filter((w) => w.share === share);
    if (ours.length >= share.waiting) {
      return `${share.waiting} requests are waiting`;
    }
    const perClient = share.perClient;
    if (
      perClient !== undefined &&
      client !== undefined &&
      ours.filter((w) => w.client === client).length >= perClient
    ) {
      return `${perClient} requests of this client are waiting`;
    }
    return undefined;
  }

  /**
   * "turn" when this job's turn comes, "beside" when a light job is to run beside the one
   * holding it, undefined when its signal aborts first.
   */
  private turn(
    signal: AbortSignal,
    share: QueueShare,
    client: string | undefined,
    light: boolean
  ): Promise<"turn" | "beside" | undefined> {
    return new Promise((resolve) => {
      const place: Waiting = {
        start: (beside) => resolve(beside ? "beside" : "turn"),
        share,
        client,
        light
      };
      this.waiting.push(place);
      signal.addEventListener(
        "abort",
        () => {
          const i = this.waiting.indexOf(place);
          if (i >= 0) {
            this.waiting.splice(i, 1);
            resolve(undefined);
          }
        },
        { once: true }
      );
    });
  }
}

/** A 503 naming why `signal` aborted. */
export function aborted(signal: AbortSignal): ApiReply {
  return { status: 503, body: { errors: [abortReason(signal)] } };
}

function abortReason(signal: AbortSignal): string {
  return signal.reason instanceof Error ? signal.reason.message : "request aborted";
}
