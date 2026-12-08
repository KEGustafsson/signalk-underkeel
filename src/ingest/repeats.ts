import type { GeoJsonFeature } from "./s57-geojson";

/**
 * Features that repeat one seen before: the same layer, the same attributes but for the record
 * id (`RCID`), the same geometry. A chart may write one object as several records (Open Data
 * Charts writes some leading lines and swept areas twice or more, each under its own RCID and
 * the object's one LNAM), and a point on the edge two tiles share is read from both
 * (`odc-clip.ts`). Kept, each repeat is one more planner leg and rule lookup.
 */
export class Repeats {
  /** Features seen, by layer and LNAM (the attributes without one). */
  private readonly seen = new Map<string, Seen[]>();
  count = 0;

  /** Whether `f` repeats a feature seen before in `layer`; one that does not is seen now. */
  repeats(layer: string, f: GeoJsonFeature): boolean {
    const lnam = f.properties?.LNAM;
    const key = `${layer}|${typeof lnam === "string" ? lnam : JSON.stringify(withoutRecord(f))}`;
    const [x, y] = firstOf(f);
    const e: Seen = { f, x, y };
    const list = this.seen.get(key);
    if (!list) {
      this.seen.set(key, [e]);
      return false;
    }
    // The pieces of one object in other tiles start elsewhere: attributes and geometry are
    // compared whole only for a feature that starts where one seen before does.
    for (const o of list) {
      if (o.x === x && o.y === y) {
        o.whole ??= wholeOf(o.f);
        e.whole ??= wholeOf(f);
        if (o.whole === e.whole) {
          this.count++;
          return true;
        }
      }
    }
    list.push(e);
    return false;
  }
}

interface Seen {
  f: GeoJsonFeature;
  /** Its first position. */
  x: number;
  y: number;
  /** Attributes but the record id, and geometry, as text: made when first compared. */
  whole?: string;
}

/**
 * `f`'s attributes but the record id, in key order: a tile lists a feature's tags in its own
 * order, and two copies of one object compare equal whatever order each lists them in.
 */
function withoutRecord(f: GeoJsonFeature): Record<string, unknown> {
  const { RCID: _record, ...attributes } = f.properties ?? {};
  return Object.fromEntries(
    Object.keys(attributes)
      .sort()
      .map((k) => [k, attributes[k]])
  );
}

const wholeOf = (f: GeoJsonFeature): string => JSON.stringify([withoutRecord(f), f.geometry]);

/** The first position of `f`'s geometry; NaN with none. */
function firstOf(f: GeoJsonFeature): [number, number] {
  let c: unknown = f.geometry?.coordinates;
  while (Array.isArray(c) && Array.isArray(c[0])) {
    c = c[0];
  }
  return Array.isArray(c) ? [Number(c[0]), Number(c[1])] : [NaN, NaN];
}
