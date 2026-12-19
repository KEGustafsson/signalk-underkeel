import { S104_CHANGE_MIN_MS, S104ChangeDue } from "../src/s104-change-due";

/** When the vessel's S-104 level is due again because the levels changed (plan §4.5). */

const RETRY = 60000;

describe("S104ChangeDue", () => {
  test("a due ask carries the change a change's ask that gave way to it took", () => {
    const run = (dueOutcome: "answered" | "failed"): boolean[] => {
      const c = new S104ChangeDue(RETRY);
      c.mark();
      const idle = c.begin(false);
      const due = c.begin(true);
      idle("busy", 1);
      due(dueOutcome, 2);
      return [c.ready(2 + S104_CHANGE_MIN_MS), c.ready(2 + RETRY)];
    };
    // Both failed: the change is asked again a minute later. The due ask answered: it is not.
    expect([run("failed"), run("answered")]).toEqual([
      [false, true],
      [false, false]
    ]);
  });

  test("a change's ask that is not answered leaves the change due, unless a due ask covers it", () => {
    const c = new S104ChangeDue(RETRY);
    c.mark();
    c.begin(false)("busy", 0);
    const afterBusy = c.ready(S104_CHANGE_MIN_MS);
    c.begin(false)("answered", S104_CHANGE_MIN_MS);
    expect([afterBusy, c.ready(10 * RETRY)]).toEqual([true, false]);
  });
});
