import fc from "fast-check";
import { AdjustmentMap } from "../../src/spatial/node-store";
import type { NodeValues } from "../../src/spatial/node-store";

/** The living chart's cells and the log of keys written (`AdjustmentMap.changedSince`). */

const values = (dMin: number): NodeValues => ({
  dMin,
  sigmaD: 0.2,
  sigmaP: 5,
  flags: 0,
  cellRef: 0
});

type Op = { t: "set"; key: number; d: number } | { t: "delete"; key: number } | { t: "clear" };

const op: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({ t: fc.constant("set" as const), key: fc.nat(7), d: fc.nat(9) })
  },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("delete" as const), key: fc.nat(7) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("clear" as const) }) }
);

describe("AdjustmentMap.changedSince", () => {
  test("a copy taken at any revision since the last clear is made the map by the keys logged (property)", () => {
    fc.assert(
      fc.property(fc.array(op, { maxLength: 40 }), (ops) => {
        const m = new AdjustmentMap();
        const copies: { revision: number; copy: Map<number, NodeValues>; cleared: boolean }[] = [];
        const take = (): void => {
          copies.push({ revision: m.revision, copy: new Map(m), cleared: false });
        };
        take();
        for (const o of ops) {
          if (o.t === "set") {
            m.set(o.key, values(o.d));
          } else if (o.t === "delete") {
            m.delete(o.key);
          } else {
            m.clear();
            copies.forEach((c) => (c.cleared = true));
          }
          take();
        }
        return copies.every(({ revision, copy, cleared }) => {
          const changed = m.changedSince(revision);
          if (cleared) {
            return changed === undefined;
          }
          if (!changed || new Set(changed).size !== changed.length) {
            return false;
          }
          for (const key of changed) {
            const v = m.get(key);
            if (v) {
              copy.set(key, v);
            } else {
              copy.delete(key);
            }
          }
          return JSON.stringify([...copy].sort()) === JSON.stringify([...m].sort());
        });
      }),
      { numRuns: 300 }
    );
  });

  test("the log keeps the latest writes, not every one; a revision not the map's is not answered", () => {
    const m = new AdjustmentMap();
    for (let k = 0; k < 5000; k++) {
      m.set(k, values(1));
    }
    expect(m.changedSince(0)).toBeUndefined();
    expect(m.changedSince(m.revision - 100)?.sort((a, b) => a - b)).toEqual(
      Array.from({ length: 100 }, (_, i) => 4900 + i)
    );
    expect(m.changedSince(m.revision)).toEqual([]);
    expect(m.changedSince(m.revision + 1)).toBeUndefined();
    expect(m.changedSince(m.revision - 0.5)).toBeUndefined();
  });
});
