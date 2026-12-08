import type { AdjustSend, MountRef } from "./request-thread-protocol";
import type { ChartIndex } from "./spatial/chart-index";
import { mountOf } from "./spatial/index-mount";
import type { AdjustmentMap } from "./spatial/node-store";

/** Indexes the thread holds at most: the index in use, a planning box, and one being replaced. */
export const MAX_MOUNTS = 3;

/**
 * What the request thread holds of the chart indexes, as the server's thread records it: each
 * offer's number, least recently used first, with the adjustments' revision sent and the index
 * weakly, so one the server's side let go of is dropped at the next offer even when its owner
 * never said so (`forget`).
 */
export class Mounts {
  private nextIndex = 1;
  private readonly ids = new WeakMap<ChartIndex, number>();
  private readonly held = new Map<number, { revision: number; index: WeakRef<ChartIndex> }>();

  /**
   * `index` for the thread: its number, and whatever of it the thread does not hold yet. One
   * the thread does not hold is offered under a new number, so what the thread tells of a
   * number (`unmounted`) is of that offer alone, however late it comes.
   * `sent` records it as held once the message with it was posted; until then nothing here
   * changes, so a message that could not be posted leaves the record as the thread is.
   */
  ref(index: ChartIndex): { ref: MountRef; sent: () => void } {
    const was = this.ids.get(index);
    const held = was !== undefined && this.held.has(was);
    const id = held ? was : this.nextIndex++;
    const ref: MountRef = { id };
    if (!held) {
      ref.mount = mountOf(index);
      // Those whose index was collected, then the least recently used past MAX_MOUNTS.
      const gone = [...this.held].filter(([, h]) => h.index.deref() === undefined).map(([k]) => k);
      const live = [...this.held.keys()].filter((k) => !gone.includes(k));
      const drop = gone.concat(live.slice(0, Math.max(0, live.length + 1 - MAX_MOUNTS)));
      if (drop.length > 0) {
        ref.drop = drop;
      }
    }
    const adjustments = index.pyramid.adjustments;
    const { revision } = adjustments;
    const taken = held ? this.held.get(id)?.revision : undefined;
    if (taken !== revision) {
      ref.adjust = adjustSend(adjustments, taken);
    }
    const sent = (): void => {
      ref.drop?.forEach((d) => this.held.delete(d));
      this.ids.set(index, id);
      // Last in the map: the most recently used.
      this.held.delete(id);
      this.held.set(id, { revision, index: new WeakRef(index) });
    };
    return { ref, sent };
  }

  /** The number `index` is held under, now let go; undefined when the thread does not hold it. */
  forget(index: ChartIndex): number | undefined {
    const id = this.ids.get(index);
    this.ids.delete(index);
    return id !== undefined && this.held.delete(id) ? id : undefined;
  }

  /** The thread told that offer `id` is not held after all. */
  unmounted(id: number): void {
    this.held.delete(id);
  }

  /** The thread is gone: it holds nothing. */
  clear(): void {
    this.held.clear();
  }
}

/**
 * What the thread, holding `adjustments` as of revision `taken`, lacks of them: the keys written
 * since, where the map still logs them, else all of them.
 */
function adjustSend(adjustments: AdjustmentMap, taken: number | undefined): AdjustSend {
  const changed = taken === undefined ? undefined : adjustments.changedSince(taken);
  if (!changed) {
    return { full: true, set: [...adjustments] };
  }
  const set: AdjustSend["set"] = [];
  const drop: number[] = [];
  for (const key of changed) {
    const values = adjustments.get(key);
    if (values) {
      set.push([key, values]);
    } else {
      drop.push(key);
    }
  }
  return drop.length > 0 ? { set, drop } : { set };
}
