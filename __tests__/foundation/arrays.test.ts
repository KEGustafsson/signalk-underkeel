import fc from "fast-check";
import { append, maxOf, minOf } from "../../src/foundation/arrays";

describe("list helpers for any number of items", () => {
  const many = Array.from({ length: 300_000 }, (_, i) => i - 150_000);

  test("a spread of 300 000 items overflows; append, minOf and maxOf do not", () => {
    expect(() => [].push(...(many as never[]))).toThrow(RangeError);
    const out = [1];
    expect(append(out, many)).toBe(out);
    expect(out.length).toBe(300_001);
    expect(out[1]).toBe(-150_000);
    expect(out.at(-1)).toBe(149_999);
    expect([minOf(many), maxOf(many)]).toEqual([-150_000, 149_999]);
  });

  test("minOf and maxOf answer as Math.min and Math.max do, NaN, ±0 and empty included", () => {
    const value = fc.oneof(fc.double(), fc.constantFrom(0, -0, NaN, Infinity, -Infinity));
    fc.assert(
      fc.property(fc.array(value, { maxLength: 12 }), (vs) => {
        return Object.is(minOf(vs), Math.min(...vs)) && Object.is(maxOf(vs), Math.max(...vs));
      }),
      { numRuns: 2000 }
    );
  });
});
