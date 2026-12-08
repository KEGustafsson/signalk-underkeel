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

interface Waiting {
  start: () => void;
  share: QueueShare;
  client?: string;
}

/** The request queue as the route services use it. */
export interface RouteQueue {
  readonly stopSignal: AbortSignal;
  run(client: AbortSignal, job: (signal: AbortSignal) => Promise<ApiReply>): Promise<ApiReply>;
}

/**
 * One request's heavy work at a time (route check, repair, departure window, query, planning
 * searches), in the order asked; a job past its share's waiting places (`QueueShare`) is
 * refused with 503. Each job runs with a signal that aborts when its client goes away or the
 * plugin stops; it is checked at every pause, so an abandoned request stops within one slice
 * and never answers with a partial result.
 */
export class RequestQueue implements RouteQueue {
  private running = false;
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
  for(share: QueueShare, client?: string): RouteQueue {
    const stopSignal = (): AbortSignal => this.stopSignal;
    return {
      get stopSignal() {
        return stopSignal();
      },
      run: (signal, job) => this.run(signal, job, share, client)
    };
  }

  async run(
    client: AbortSignal,
    job: (signal: AbortSignal) => Promise<ApiReply>,
    share: QueueShare = IN_PROCESS,
    from?: string
  ): Promise<ApiReply> {
    const signal = AbortSignal.any([client, this.stopped.signal]);
    if (signal.aborted) {
      // No abort event is left to hear, so it would wait out the line for nothing: a job that
      // holds the turn and awaits this one would wait for itself.
      return aborted(signal);
    }
    const full = this.running ? this.full(share, from) : undefined;
    if (full !== undefined) {
      return {
        status: 503,
        body: { errors: [`busy: ${full}; try again shortly`] },
        headers: { "Retry-After": "2" }
      };
    }
    if (this.running && !(await this.turn(signal, share, from))) {
      return aborted(signal);
    }
    this.running = true;
    try {
      signal.throwIfAborted();
      return await job(signal);
    } catch (err) {
      if (signal.aborted) {
        return aborted(signal);
      }
      throw err;
    } finally {
      // The next job inherits `running`, so a request arriving now cannot run beside it.
      const next = this.waiting.shift();
      if (next) {
        next.start();
      } else {
        this.running = false;
      }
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

  /** True when this job's turn comes, false when its signal aborts first. */
  private turn(signal: AbortSignal, share: QueueShare, client?: string): Promise<boolean> {
    return new Promise((resolve) => {
      const place: Waiting = { start: () => resolve(true), share, client };
      this.waiting.push(place);
      signal.addEventListener(
        "abort",
        () => {
          const i = this.waiting.indexOf(place);
          if (i >= 0) {
            this.waiting.splice(i, 1);
            resolve(false);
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
