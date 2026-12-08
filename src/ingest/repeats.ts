import type { GeoJsonFeature } from "./s57-geojson";

/**
 * Features that repeat one seen before: the same layer, the same attributes but for the record
 * id (`RCID`), the same geometry. A chart may write one object as several records (Open Data
 * Charts writes some leading lines and swept areas twice or more, each under its own RCID and
 * the object's one LNAM), and a point on the edge two tiles share is read from both
 * (`odc-clip.ts`). Kept, each repeat is one more planner leg and rule lookup.
 *
 * The points of a MultiPoint are taken one by one: tile A cuts a sounding group to an interior
 * point and a point on its east edge, tile B to that edge point alone, and the edge point is read
 * once whichever of the two is read.
 */
export class Repeats {
  /**
   * Features seen, by layer, identity (LNAM, else the attributes without one) and first
   * position: only features that start where one seen before does are compared, so soundings
   * of one depth at distinct positions cost no comparison at all.
   */
  private readonly seen = new Map<string, Seen[]>();
  /** Repeats found: features and points of a MultiPoint left out. */
  count = 0;
  /** Comparisons of a whole feature with one seen before; a test bounds the work by it. */
  compared = 0;

  /**
   * `f` as the cell is to hold it in `layer`: null when it repeats a feature seen before (or
   * is null, a feature clipped away), a MultiPoint without the points seen before, else `f`.
   * What it returns is seen from now on.
   */
  once(layer: string, f: GeoJsonFeature | null): GeoJsonFeature | null {
    if (!f) {
      return null;
    }
    const g = f.geometry;
    if (g?.type !== "MultiPoint" || !Array.isArray(g.coordinates)) {
      return this.repeats(layer, f) ? null : f;
    }
    const points = g.coordinates as unknown[];
    const kept = points.filter(
      (p) => !this.repeats(layer, { ...f, geometry: { type: "Point", coordinates: p } })
    );
    if (kept.length === points.length) {
      return f;
    }
    return kept.length === 0 ? null : { ...f, geometry: { type: "MultiPoint", coordinates: kept } };
  }

  /** Whether `f` repeats a feature seen before in `layer`; one that does not is seen now. */
  private repeats(layer: string, f: GeoJsonFeature): boolean {
    const [x, y] = firstOf(f);
    if (Number.isNaN(x) || Number.isNaN(y)) {
      // No position to start from: compared with nothing, and kept.
      return false;
    }
    const lnam = f.properties?.LNAM;
    const identity = typeof lnam === "string" ? lnam : JSON.stringify(withoutRecord(f));
    const key = `${layer}|${identity}|${x},${y}`;
    const e: Seen = { f };
    const list = this.seen.get(key);
    if (!list) {
      this.seen.set(key, [e]);
      return false;
    }
    // Every feature in the list starts at this position.
    for (const o of list) {
      this.compared++;
      o.whole ??= wholeOf(o.f);
      e.whole ??= wholeOf(f);
      if (o.whole === e.whole) {
        this.count++;
        return true;
      }
    }
    list.push(e);
    return false;
  }
}

interface Seen {
  f: GeoJsonFeature;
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
