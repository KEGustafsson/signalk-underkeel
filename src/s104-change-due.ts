/**
 * When the vessel's S-104 level is due again because the levels changed (plan §4.5, change
 * events): `WaterLevelService` marks each change, asks once one is ready, and tells how each of
 * the vessel's asks ended.
 */

/**
 * After the S-104 levels changed (`onS104Change`) the vessel's is asked again once this long has
 * passed since its last ask settled: a download sends its changes over a few seconds, each event
 * at most 2 s after the last.
 */
export const S104_CHANGE_MIN_MS = 10000;

/** How the vessel's ask ended: `busy` made no call, or gave its call up for another ask. */
export type S104Outcome = "answered" | "failed" | "busy";

export class S104ChangeDue {
  /** Whether the levels changed since the vessel's last answered ask began. */
  private changed = false;
  /** How long after the last ask settled a change is asked: longer once a change's ask failed. */
  private wait = S104_CHANGE_MIN_MS;
  /** When the vessel's last ask settled, on the monotonic clock. */
  private settled = -Infinity;
  /** Counts the due asks: one begun since a change's ask covers that change. */
  private dueAsks = 0;

  /** `retryMs` spaces the asks of a change while they fail. */
  constructor(private readonly retryMs: number) {}

  mark(): void {
    this.changed = true;
  }

  /** Whether a change's ask is due at `mono`. */
  ready(mono: number): boolean {
    return this.changed && mono - this.settled >= this.wait;
  }

  /**
   * An ask of the vessel's begins, `due` or for a change alone; returns the call that tells how it
   * ended. A change during the ask may not be in its answer, so it is asked again after it. One
   * left unanswered stays due, unless a due ask begun since asks it anyway; a busy offer made no
   * call, so the change is asked again as soon as any is, and a failed ask `retryMs` after it.
   */
  begin(due: boolean): (outcome: S104Outcome, mono: number) => void {
    const pending = this.changed;
    this.changed = false;
    const epoch = due ? ++this.dueAsks : this.dueAsks;
    return (outcome, mono) => {
      this.settled = mono;
      this.wait = outcome === "failed" ? this.retryMs : S104_CHANGE_MIN_MS;
      this.changed ||= pending && outcome !== "answered" && this.dueAsks === epoch;
    };
  }
}
