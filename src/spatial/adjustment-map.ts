import type { NodeValues } from "./node-values";

/** Writes the change log keeps at most; past that the older half is let go. */
const LOG_MAX = 4096;

/**
 * The living-chart cells of a store. Every write bumps `revision` in the same
 * call, so a cache of tiles drawn from them can tell that one may have
 * changed without comparing every cell. Values are replaced, never changed
 * in place. The keys written since a recent revision are logged
 * (`changedSince`), so a copy of the map can take only those.
 */
export class AdjustmentMap extends Map<number, NodeValues> {
  revision = 0;
  /** The key of each set or delete since revision `logFrom`, one a revision. */
  private log: number[] = [];
  private logFrom = 0;

  override set(key: number, value: NodeValues): this {
    this.logged(key);
    return super.set(key, value);
  }

  override delete(key: number): boolean {
    this.logged(key);
    return super.delete(key);
  }

  override clear(): void {
    this.revision++;
    this.log = [];
    this.logFrom = this.revision;
    super.clear();
  }

  /**
   * The keys set or deleted after `revision`, each once, in no set order; undefined when the
   * log does not reach back that far (the map was cleared since, or too much was written) or
   * `revision` is not one of this map's. A key listed may hold what it held before.
   */
  changedSince(revision: number): number[] | undefined {
    if (!Number.isInteger(revision) || revision < this.logFrom || revision > this.revision) {
      return undefined;
    }
    return [...new Set(this.log.slice(revision - this.logFrom))];
  }

  private logged(key: number): void {
    // A Map constructor given entries sets them before the fields exist.
    if ((this.log as number[] | undefined) === undefined) {
      return;
    }
    this.revision++;
    this.log.push(key);
    if (this.log.length > LOG_MAX) {
      const half = LOG_MAX / 2;
      this.log = this.log.slice(half);
      this.logFrom += half;
    }
  }
}
