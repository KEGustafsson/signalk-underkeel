/**
 * Which block sources a query is reading on the spot (`NodeStore.readingOnTheSpot`): there a
 * block over `syncBytes` is read where a query reaches it instead of loading behind it.
 */
const reading = new WeakMap<object, number>();

/** `read()`, with `source` reading every block where a query reaches it, whatever its size. */
export function readingOnTheSpot<T>(source: object, read: () => T): T {
  reading.set(source, (reading.get(source) ?? 0) + 1);
  try {
    return read();
  } finally {
    reading.set(source, (reading.get(source) ?? 1) - 1);
  }
}

/** Whether a query is reading `source`'s blocks on the spot. */
export const onTheSpot = (source: object): boolean => (reading.get(source) ?? 0) > 0;
