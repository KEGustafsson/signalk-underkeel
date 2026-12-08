import type { Bbox } from "./ingest/wfs";
import type { ChartIndex } from "./spatial/chart-index";

/** A built planning index and the region its queries are judged on the charts in. */
export interface HeldBox {
  /** The region asked for: every query whose corridor lies in it reads charted tiles. */
  readonly region: Bbox;
  /** The box the index was built in: the region grown by the chart position reach. */
  readonly bbox: Bbox;
  /**
   * A corridor's boxes, when one was asked for: the index judges queries on the charts in
   * them alone, and in `region` (their box) past them reads no coverage.
   */
  readonly parts: readonly Bbox[] | undefined;
  readonly index: ChartIndex;
  /** False once released: its index is no longer the one held. */
  readonly live: boolean;
  /**
   * Counts a job reading the index from its turn in the request queue to its end; false once
   * released. A new build waits for every counted job to end before it replaces the files.
   */
  begin(): boolean;
  end(): void;
  /** A prepared handle over the index (`Claim`). */
  claim(): Claim;
}

/** A planning index held, its readers counted, and the waits planning jobs make. */

/** One prepared handle over a held box: each `prepare` that returns the box takes its own. */
export interface Claim {
  /** False once this handle or the box is released: its sessions and route checks answer 503. */
  readonly live: boolean;
  /**
   * Lets this handle go, counted once however often it is called; true when it was the last
   * handle out, and only then is the box to be released.
   */
  release(): boolean;
}

export function realWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const t = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = (): void => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

export class Held implements HeldBox {
  live = true;
  usedAt: number;
  private active = 0;
  /** Prepared handles given out over this index and not yet released (`claim`). */
  private handles = 0;
  private waiters: (() => void)[] = [];
  constructor(
    readonly region: Bbox,
    readonly bbox: Bbox,
    readonly parts: readonly Bbox[] | undefined,
    readonly index: ChartIndex,
    now: number
  ) {
    this.usedAt = now;
  }

  begin(): boolean {
    if (!this.live) {
      return false;
    }
    this.active++;
    return true;
  }

  end(): void {
    this.active = Math.max(0, this.active - 1);
    if (this.active === 0) {
      this.waiters.splice(0).forEach((w) => w());
    }
  }

  /**
   * A handle of one `prepare` over this index. Its release counts once however often it is
   * called, and answers whether it was the last handle out: only then is the index released,
   * so one plan letting go never releases the box another still plans on. A handle let go is
   * not live, whatever other handles still hold the box.
   */
  claim(): Claim {
    this.handles++;
    let out = false;
    const live = (): boolean => !out && this.live;
    return {
      get live() {
        return live();
      },
      release: () => {
        if (out) {
          return false;
        }
        out = true;
        this.handles--;
        return this.handles === 0;
      }
    };
  }

  isIdle(): boolean {
    return this.active === 0;
  }

  /** Settles once no counted job reads the index. */
  idle(): Promise<void> {
    return this.active === 0 ? Promise.resolve() : new Promise((r) => this.waiters.push(r));
  }
}

/** `p`'s outcome, or a rejection once `signal` aborts first; its listener is removed either way. */
export function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const stop = (): void => reject(new Error("aborted"));
    signal.addEventListener("abort", stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
