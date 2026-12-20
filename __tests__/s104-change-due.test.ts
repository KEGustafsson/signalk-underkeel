import { S104_CHANGE_MIN_MS, S104ChangeDue } from "../src/s104-change-due";

/** When the vessel's S-104 level is due again because the levels changed (plan §4.5). */

const RETRY = 60000;

describe("S104ChangeDue", () => {
  test("a due ask carries the change a change's ask that gave way to it took", () => {
    const run = (dueOutcome: "answered" | "failed"): boolean[] => {
      const c = new S104ChangeDue(RETRY);
      c.mark();
      const idle = c.begin(false, 0, [0, 0]);
      const due = c.begin(true, 0, [0, 0]);
      idle("busy", 1);
      due(dueOutcome, 2);
      return [c.ready(2 + S104_CHANGE_MIN_MS), c.ready(2 + RETRY)];
    };
    expect([run("failed"), run("answered")]).toEqual([
      [false, true],
      [false, false]
    ]);
  });

  test("a change's ask that is not answered leaves the change due, unless a due ask covers it", () => {
    const c = new S104ChangeDue(RETRY);
    c.mark();
    c.begin(false, 0, [0, 0])("busy", 0);
    const afterBusy = c.ready(S104_CHANGE_MIN_MS);
    c.begin(false, 0, [0, 0])("answered", S104_CHANGE_MIN_MS);
    expect([afterBusy, c.ready(10 * RETRY)]).toEqual([true, false]);
  });
  test("ages the level by the latest due ask answered, and by a held time after the clock", () => {
    const H = 3600000;
    const c = new S104ChangeDue(RETRY);
    const before = c.age(5 * H, 2 * H);
    c.begin(true, 12 * H, [0, 0])("answered", 0);
    // The clock stepped back an hour; the next due ask is the latest, though it reads earlier.
    c.begin(true, 11 * H, [0, 0])("answered", 1);
    const M = 60000;
    expect([
      before,
      c.age(11 * H + 25 * M, 11 * H + 26 * M),
      c.age(11 * H + 40 * M, 11 * H + 26 * M)
    ]).toEqual([Infinity, 26 * M, Infinity]);
  });

  test("counts the move from the latest due ask answered, not a change's answer", () => {
    const c = new S104ChangeDue(RETRY);
    const held: [number, number] = [1, 1];
    const first = c.movedFrom(held);
    c.begin(true, 0, [2, 2])("answered", 0);
    c.begin(false, 0, [3, 3])("answered", 1);
    c.begin(true, 0, [4, 4])("failed", 2);
    expect([first, c.movedFrom(held), c.movedFrom(undefined)]).toEqual([held, [2, 2], undefined]);
  });
});
