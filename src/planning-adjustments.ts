import type { ChartIndex } from "./spatial/chart-index";
import type { NodeValues } from "./spatial/node-store";

const cellKey = (c: { name: string; edition: number; update: number }): string =>
  `${c.name}/${c.edition}/${c.update}`;

/**
 * The revision of the living chart's adjustments each planning store last took, from what, and
 * its own revision after taking them.
 */
const carried = new WeakMap<object, { from: object; revision: number; own: number }>();

/**
 * Puts the living chart's adjustments of `from` (the index in use) on `to` (a planning box),
 * each with the catalogue reference of the same cell in `to`. Taking them only lowers a depth
 * (invariant 5), so a planning box reads no deeper than the index in use where the boat has
 * sounded. False when the two index the adjustments at different zooms and cannot share them.
 * Where `to` took them from `from` before and nothing else wrote to it since, only the keys
 * written since are taken (`AdjustmentMap.changedSince`).
 */
export function carryAdjustments(from: ChartIndex, to: ChartIndex): boolean {
  const src = from.pyramid.adjustments;
  const dst = to.pyramid.adjustments;
  const last = carried.get(to.pyramid);
  const same = last !== undefined && last.from === from.pyramid && last.own === dst.revision;
  if (same && last.revision === src.revision) {
    return true;
  }
  if (src.size > 0 && from.pyramid.adjustZoom !== to.pyramid.adjustZoom) {
    return false;
  }
  let refs: Map<string, number> | undefined;
  const cells = from.catalogue.cells;
  const put = (key: number, v: NodeValues): void => {
    refs ??= new Map(to.catalogue.cells.map((c, i) => [cellKey(c), i]));
    const cell = cells[v.cellRef];
    dst.set(key, { ...v, cellRef: cell ? (refs.get(cellKey(cell)) ?? -1) : -1 });
  };
  const changed = same ? src.changedSince(last.revision) : undefined;
  if (changed) {
    for (const key of changed) {
      const v = src.get(key);
      if (v) {
        put(key, v);
      } else {
        dst.delete(key);
      }
    }
  } else {
    dst.clear();
    for (const [key, v] of src) {
      put(key, v);
    }
  }
  carried.set(to.pyramid, { from: from.pyramid, revision: src.revision, own: dst.revision });
  return true;
}
