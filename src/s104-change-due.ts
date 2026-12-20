/**
 * When the vessel's S-104 level is due again because the levels changed (plan §4.5, change
 * events): `WaterLevelService` marks each change, asks once one is ready, and tells how each of
 * the vessel's asks ended; and from when and where its age and move refreshes count.
 */
import type { LonLat } from "./foundation/geo";
import { haversine } from "./foundation/geo";
import { ageOf } from "./foundation/time";

/**
 * After the S-104 levels changed (`onS104Change`) the vessel's is asked again once this long has
 * passed since its last ask settled: a download sends its changes over a few seconds, each event
 * at most 2 s after the last.
 */
export const S104_CHANGE_MIN_MS = 10000;

/**
 * How an ask ended: `busy` made no call, or gave its call up for another ask; `replaced` was
 * ended, or its answer dropped, as its offer was replaced, so the one that replaced it is asked
 * as soon as a change is.
 */
export type S104Outcome = "answered" | "failed" | "busy" | "replaced";

/**
 * Whether an answer left the vessel a level the charts on `datum` can use: one on their datum,
 * or any on charts on no one datum, as asking again cannot give them one.
 */
export function usable(level: { datum?: number } | undefined, datum: number | undefined): boolean {
  return level !== undefined && (datum === undefined || level.datum === datum);
}

export class S104ChangeDue {
  /** Whether the levels changed since the vessel's last answered ask began. */
  private changed = false;
  /** How long after the last ask settled a change is asked: longer once a change's ask failed. */
  private wait = S104_CHANGE_MIN_MS;
  /** When the vessel's last ask settled, on the monotonic clock. */
  private settled = -Infinity;
  /** Counts the due asks: one begun since a change's ask covers that change. */
  private dueAsks = 0;
  /** Whether the change's ask under way took a change: a due ask begun meanwhile carries it. */
  private carried = false;
  /**
   * Of the latest due ask that was answered: where it was made, and the held level's time just
   * after (`lastUpdate`), the reference the age refresh had before change events.
   */
  private dueAnswered?: { at: number; where: LonLat };

  /** `retryMs` spaces the asks of a change while they fail. */
  constructor(private readonly retryMs: number) {}

  mark(): void {
    this.changed = true;
  }

  /**
   * The age the vessel's age refresh goes by: that of the level held (`lastUpdate`), or of the
   * latest due ask answered if older, so an answer to a change alone, which may hold the same
   * forecast, puts that refresh off not. A time after the clock is of infinite age (`ageOf`).
   */
  age(lastUpdate: number, now: number): number {
    const due = this.dueAnswered ? ageOf(this.dueAnswered.at, now) : -Infinity;
    return Math.max(ageOf(lastUpdate, now), due);
  }

  /**
   * Whether the vessel at `position` moved more than `metres` from where the latest due ask
   * answered was made, so an answer to a change alone puts the move refresh off not; or from the
   * level `held`, so it does not leave the vessel past the reach of the level it serves. Moved
   * while none is held.
   */
  moved(held: LonLat | undefined, position: LonLat, metres: number): boolean {
    const from = [held, this.dueAnswered?.where ?? held];
    return from.some((at) => at === undefined || haversine(at, position) > metres);
  }

  /**
   * Spaced from when the last ask settled, not from when it began: an ask may wait on the offer
   * for its call, and the spacing is meant between the offer's calls.
   */
  ready(mono: number): boolean {
    return this.changed && mono - this.settled >= this.wait;
  }

  /**
   * An ask of the vessel's begins, `due` or for a change alone; returns the call that tells how it
   * ended. A change during the ask may not be in its answer, so it is asked again after it. One
   * left unanswered stays due, unless a due ask begun since asks it anyway; a busy offer made no
   * call, so the change is asked again as soon as any is, and a failed ask `retryMs` after it.
   * A due ask tells, with its end, the held level's `lastUpdate` just after it.
   */
  begin(
    due: boolean,
    where: LonLat
  ): (outcome: S104Outcome, mono: number, lastUpdate?: number) => void {
    // A due ask takes the change a change's ask under way took, so it stays due if both fail.
    const pending = this.changed || (due && this.carried);
    this.changed = false;
    if (due) {
      this.carried = false;
    } else {
      this.carried = pending;
    }
    const epoch = due ? ++this.dueAsks : this.dueAsks;
    return (outcome, mono, lastUpdate = -Infinity) => {
      this.settled = mono;
      this.wait = outcome === "failed" ? this.retryMs : S104_CHANGE_MIN_MS;
      if (!due && this.dueAsks === epoch) {
        this.carried = false;
      }
      // Due asks run one at a time, so the latest answered is the last begun, whatever the clock.
      if (due && outcome === "answered") {
        this.dueAnswered = { at: lastUpdate, where };
      }
      this.changed ||= pending && outcome !== "answered" && this.dueAsks === epoch;
    };
  }
}
