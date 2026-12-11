/**
 * The HTTP side of the Traficom WFS download: page requests with a byte cap and an idle
 * timeout, a shared limit on requests in flight, and tries again. The paging of one layer is
 * `wfs-pages.ts`.
 */

export const WFS_LIMITS = {
  /** Half-width of the box around the vessel, km. */
  minRadiusKm: 2,
  maxRadiusKm: 25,
  /** Box size in degrees, which a 25 km radius stays inside up to 70° latitude. */
  maxLatSpan: 0.5,
  maxLonSpan: 1.5,
  pageSize: 5000,
  /**
   * A page asks for at least this many features: the WFS sends nothing at all for a small
   * `count` (60 or fewer soundings, 6 depth areas) while it answers 80 or more at once.
   */
  minPageCount: 100,
  /**
   * A layer's page requests stay within `pageSlack` plus one for every this many new features
   * read (`PageBudget` in `wfs-pages.ts`). A read from a server that sends 10 or fewer features a
   * page is then refused by its 10th request, unless the layer ends before, instead of taking
   * about one request a feature (two features a page, 50 000 features would take 50 000
   * requests), while a server that sends more than this to a page is read whole.
   */
  minNewPerPage: 50,
  /** The page requests of one layer allowed besides one for every minNewPerPage features. */
  pageSlack: 8,
  /**
   * Page requests in flight at once over the whole download. The server sends one response
   * at about 1 MB/s: the 461 depth areas of a 10 km box off Helsinki (5.5 MB) took 7.5 s as
   * one page and 3.5 s as four concurrent pages.
   */
  concurrency: 4,
  /** A box that returns more features than this is refused. */
  maxFeatures: 50_000,
  /** A page body larger than this fails the download: the 10 km box is one 22 MB page. */
  maxPageBytes: 64 * 2 ** 20,
  /**
   * A response or body that sends nothing for this long fails the download, so a stalled
   * server ends it while a slow link that keeps sending is read to the end.
   */
  idleTimeoutMs: 30_000,
  /**
   * Before a tile's nth try again (`retried`) the download waits n times this long, ms: the WFS
   * that stalled recovers in a while.
   */
  retryPauseMs: 5000
} as const;

/** What a page body is read through; a fetch Response's `body`. */
export interface ByteStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
  };
}

/** A response without `body` is read with text() and checked against the cap afterwards. */
export type WfsFetch = (
  url: string,
  init?: { signal?: AbortSignal }
) => Promise<{ ok: boolean; status: number; body?: ByteStream | null; text(): Promise<string> }>;

/** [west, south, east, north], degrees. */
export type Bbox = [number, number, number, number];

export interface WfsFeature {
  type: "Feature";
  id?: unknown;
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown> | null;
}

/** Runs at most `n` of the tasks given to it at once, the others in the order given. */
export type Limit = <T>(task: () => Promise<T>) => Promise<T>;

export function limiter(n: number): Limit {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (active < n) {
      active++;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) {
        next();
      } else {
        active--;
      }
    }
  };
}

/**
 * A refusal no try again changes: a box too large, a page too large, a client error, a server
 * that pages wrongly. `retried` gives it back at once.
 */
export class WfsRefusal extends Error {}

export async function fetchPage(
  fetch: WfsFetch,
  url: string,
  typeName: string,
  signal?: AbortSignal
): Promise<unknown> {
  return JSON.parse(await fetchText(fetch, url, typeName, signal));
}

export async function fetchText(
  fetch: WfsFetch,
  url: string,
  typeName: string,
  signal?: AbortSignal
): Promise<string> {
  const idle = new AbortController();
  let stalled: Error | undefined;
  let timer: NodeJS.Timeout | undefined;
  const alive = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = new Error(`${typeName}: no data for ${WFS_LIMITS.idleTimeoutMs / 1000} s`);
      idle.abort(stalled);
    }, WFS_LIMITS.idleTimeoutMs);
  };
  const ended = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  alive();
  try {
    const res = await unlessAborted(fetch(url, { signal: ended }), ended);
    if (!res.ok) {
      // A client error other than a timeout or a rate limit is the request's own.
      const permanent =
        res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
      throw new (permanent ? WfsRefusal : Error)(`${typeName}: HTTP ${res.status}`);
    }
    if (res.body) {
      return await readBody(res.body, typeName, ended, alive);
    }
    const text = await unlessAborted(res.text(), ended);
    if (Buffer.byteLength(text) > WFS_LIMITS.maxPageBytes) {
      throw tooLarge(typeName);
    }
    return text;
  } catch (err) {
    if (stalled && !signal?.aborted) {
      throw stalled;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const tooLarge = (typeName: string): Error =>
  new WfsRefusal(
    `${typeName}: page larger than ${WFS_LIMITS.maxPageBytes / 2 ** 20} MB; use a smaller box`
  );

/** The body as text, read chunk by chunk; `alive` is called for every chunk. */
async function readBody(
  body: ByteStream,
  typeName: string,
  signal: AbortSignal,
  alive: () => void
): Promise<string> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await unlessAborted(reader.read(), signal);
      if (done || !value) {
        return Buffer.concat(chunks).toString("utf8");
      }
      size += value.byteLength;
      if (size > WFS_LIMITS.maxPageBytes) {
        throw tooLarge(typeName);
      }
      chunks.push(value);
      alive();
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

/** `p`, or a rejection with the signal's reason once it aborts: a fake or hung read may ignore it. */
function unlessAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(signal.reason as Error);
    if (signal.aborted) {
      // Its own rejection, once the abort reaches it, would otherwise go unhandled and end the
      // process: a request queued behind a sibling layer whose failure aborted the download.
      p.catch(() => undefined);
      abort();
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", abort);
        resolve(v);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(err as Error);
      }
    );
  });
}

export function num(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** A download of one of many tiles is tried this many times: the WFS stalls at times. */
export const TILE_TRIES = 4;

/**
 * `task` until it succeeds, at most TILE_TRIES times with a growing pause between, for one
 * tile of a download of many, so one stalled response does not lose the others; never again
 * once `signal` aborts, nor after a refusal (`WfsRefusal`) no try again changes.
 */
export async function retried<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await task();
    } catch (err) {
      if (tries >= TILE_TRIES || signal?.aborted || err instanceof WfsRefusal) {
        throw err;
      }
      await pause(WFS_LIMITS.retryPauseMs * tries, signal);
      if (signal?.aborted) {
        throw err;
      }
    }
  }
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** A LineString of at least two positions, each two finite numbers. */
export function readableLine(f: {
  geometry?: { type?: string; coordinates?: unknown } | null;
}): boolean {
  const c = f.geometry?.coordinates;
  return (
    f.geometry?.type === "LineString" &&
    Array.isArray(c) &&
    c.length >= 2 &&
    c.every(
      (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])
    )
  );
}
