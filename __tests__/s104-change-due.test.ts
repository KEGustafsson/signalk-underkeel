import { S104_CHANGE_MIN_MS, S104ChangeDue, usable } from "../src/s104-change-due";

/** When the vessel's S-104 level is due again because the levels changed (plan §4.5). */

const RETRY = 60000;

describe("S104ChangeDue", () => {
  test("a due ask carries the change a change's ask that gave way to it took", () => {
    const run = (dueOutcome: "answered" | "failed"): boolean[] => {
      const c = new S104ChangeDue(RETRY);
      c.mark();
      const idle = c.begin(false, [0, 0]);
      const due = c.begin(true, [0, 0]);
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
    c.begin(false, [0, 0])("busy", 0);
    const afterBusy = c.ready(S104_CHANGE_MIN_MS);
    c.begin(false, [0, 0])("answered", S104_CHANGE_MIN_MS);
    expect([afterBusy, c.ready(10 * RETRY)]).toEqual([true, false]);
  });
  test("ages the level by the latest due ask answered, and by a held time after the clock", () => {
    const H = 3600000;
    const c = new S104ChangeDue(RETRY);
    const before = c.age(5 * H, 2 * H);
    c.begin(true, [0, 0])("answered", 0, 12 * H);
    // The clock stepped back an hour; the next due ask is the latest, though it reads earlier.
    c.begin(true, [0, 0])("answered", 1, 11 * H);
    const M = 60000;
    expect([
      before,
      c.age(11 * H + 25 * M, 11 * H + 26 * M),
      c.age(11 * H + 40 * M, 11 * H + 26 * M)
    ]).toEqual([Infinity, 26 * M, Infinity]);
  });

  test("counts the move from the latest due ask answered and from the level held", () => {
    const c = new S104ChangeDue(RETRY);
    const R = 5000;
    const east = (m: number): [number, number] => [(m / 111320) * 1, 0];
    const before = [c.moved(undefined, east(0), R), c.moved(east(0), east(4000), R)];
    c.begin(true, east(0))("answered", 0, 0);
    c.begin(false, east(4000))("answered", 1, 1);
    c.begin(true, east(9000))("failed", 2);
    // Held 4 km east of the due ask's point: 4.5 km east is near both, 2 km west is 6 km from the
    // held, and 7 km east is 7 km from the due ask's point.
    const held = east(4000);
    expect([
      ...before,
      c.moved(held, east(4500), R),
      c.moved(held, east(-2000), R),
      c.moved(held, east(7000), R)
    ]).toEqual([true, false, false, true, true]);
  });
});

describe("usable", () => {
  test("counts a level the charts can use: on their datum, or any on charts on no one datum", () => {
    expect([
      usable({ datum: 23 }, 23),
      usable({ datum: 3 }, 23),
      usable({ datum: 3 }, undefined),
      usable(undefined, 23),
      usable(undefined, undefined)
    ]).toEqual([true, false, true, false, false]);
  });
});
