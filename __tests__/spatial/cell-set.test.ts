import fc from "fast-check";
import { CellSet } from "../../src/spatial/walk";

/**
 * The cells a walk has read (`walk.ts`, `CellSet`): those below 31 are bits of one number, the
 * rest go to a `Set`. A walk's `cellRefs` and its stop on the number of cells read come from it.
 */

// Indices on both sides of 31, the first that is no bit, and repeats of each.
const ref = fc.oneof(fc.nat(40), fc.constantFrom(0, 30, 31, 32, 1000, 65_535));

describe("CellSet", () => {
  test("property: holds the cells a Set holds, counted once and in increasing order", () => {
    fc.assert(
      fc.property(fc.array(ref, { maxLength: 80 }), (refs) => {
        const cells = new CellSet();
        const set = new Set<number>();
        return (
          refs.every((r) => {
            cells.add(r);
            set.add(r);
            return cells.size === set.size;
          }) && JSON.stringify(cells.sorted()) === JSON.stringify([...set].sort((a, b) => a - b))
        );
      }),
      { numRuns: 500 }
    );
  });

  test("an empty set has no cells", () => {
    const cells = new CellSet();
    expect([cells.size, cells.sorted()]).toEqual([0, []]);
  });
});
