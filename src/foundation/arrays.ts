/**
 * List helpers that take any number of items. A spread call (`out.push(...items)`,
 * `Math.min(...values)`) passes each item as an argument and throws RangeError
 * ("Maximum call stack size exceeded") past about 125 000 items on Node's main thread.
 * ESLint refuses those spreads in `src/` (`no-restricted-syntax` in `eslint.config.js`).
 */

/** Appends every item of `items` to `out`, in order, and returns `out`. */
export function append<T>(out: T[], items: Iterable<T>): T[] {
  for (const item of items) {
    out.push(item);
  }
  return out;
}

/** `Math.min` over `values`: Infinity when empty, NaN when any value is NaN, −0 below +0. */
export function minOf(values: Iterable<number>): number {
  let m = Infinity;
  for (const v of values) {
    if (Number.isNaN(v)) {
      return NaN;
    }
    if (v < m || (v === m && Object.is(v, -0))) {
      m = v;
    }
  }
  return m;
}

/** `Math.max` over `values`: −Infinity when empty, NaN when any value is NaN, +0 above −0. */
export function maxOf(values: Iterable<number>): number {
  let m = -Infinity;
  for (const v of values) {
    if (Number.isNaN(v)) {
      return NaN;
    }
    if (v > m || (v === m && Object.is(m, -0))) {
      m = v;
    }
  }
  return m;
}
