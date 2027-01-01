import { minOf } from "../foundation/arrays";
import type { ChartFeature } from "../ingest/features";
import { FLAGS } from "./node-values";

/** A feature reaching a tile, and whether it contains the whole tile. */
interface Reaching {
  item: { f: ChartFeature };
  full: boolean;
}

/** What covers the whole of a tile. */
export interface Cover {
  /** The highest rank (`pyramid-build.ts`) whose coverage does. */
  bandFull: number | undefined;
  /** The cells whose dredged areas do, alone or side by side (`dredgedCells`). */
  dredged: ReadonlySet<number>;
  /** The depth sweeps guarantee over it (`sweptDepth`), if they cover it. */
  sweptCover: number | undefined;
  /** Something of unknown depth crosses it, left out of its depth (`asStated`). */
  depthUnknown?: boolean;
}

/** A dredged area, not a point. */
export const isDredgedArea = (h: Reaching): boolean =>
  h.item.f.role === "depth" &&
  h.item.f.dredged &&
  !h.item.f.hazard &&
  h.item.f.geom.type === "polygon";

/**
 * `hits` without the depth areas (DEPARE) of a cell whose dredged areas cover the tile, alone
 * or side by side (`covers`, for several that each reach only part of it). An ENC's depth and
 * dredged areas never overlap; the Traficom WFS cell lays the FTIA's swept fairway areas over
 * the depth area that charts the channel with its banks (`ingest/wfs-ftia.ts`), and there the
 * swept depth is the charted one. Soundings, rocks, land and other cells' features stay.
 */
export function giveWay<H extends Reaching>(hits: H[], covers: (own: H[]) => boolean): H[] {
  const decided = dredgedCells(hits, covers);
  return decided.size === 0
    ? hits
    : hits.filter((h) => !(h.item.f.objectClass === "DEPARE" && decided.has(h.item.f.cellRef)));
}

/** The cells whose dredged areas cover the tile, one alone or several side by side. */
export function dredgedCells<H extends Reaching>(
  hits: H[],
  covers: (own: H[]) => boolean
): Set<number> {
  const dredged = hits.filter(isDredgedArea);
  const cells = new Set<number>();
  for (const cell of new Set(dredged.map((h) => h.item.f.cellRef))) {
    const own = dredged.filter((h) => h.item.f.cellRef === cell);
    if (own.some((h) => h.full) || (own.length > 1 && covers(own))) {
      cells.add(cell);
    }
  }
  return cells;
}

/**
 * The depth sweeps guarantee over the whole tile, when one swept area contains it or several
 * cover it side by side (`covers`): the least of every swept area reaching it, so a part swept
 * shallower counts. Undefined when the sweeps leave part of it open.
 */
export function sweptDepth<H extends Reaching>(
  hits: H[],
  covers: (own: H[]) => boolean
): number | undefined {
  const swept = hits.filter((h) => h.item.f.role === "swept" && h.item.f.geom.type === "polygon");
  if (!swept.some((h) => h.full) && !(swept.length > 1 && covers(swept))) {
    return undefined;
  }
  return minOf(swept.map((h) => (h.item.f.role === "swept" ? h.item.f.depth : Infinity)));
}

/**
 * Whether `f` gives way to the depth its own cell states for dredged water, `dredged` the cells
 * whose dredged areas cover the tile: a line or an area on an official chart whose depth is only
 * assumed (plan §4.2, decision 2027-01-01). A point stays at 0 m, as a boat can go round it.
 */
const assumedAcross = (f: ChartFeature, dredged: ReadonlySet<number>): boolean =>
  f.role === "depth" &&
  f.assumed === true &&
  f.geom.type !== "point" &&
  !f.advisory &&
  dredged.has(f.cellRef);

/** `a`, a leaf's features, as the chart states them: without what gives way (`assumedAcross`), marked for it. */
export function asStated<H extends Reaching, A extends Cover & { hits: H[] }>(a: A): A {
  if (a.dredged.size === 0) {
    return a;
  }
  const hits = a.hits.filter((h) => !assumedAcross(h.item.f, a.dredged));
  return hits.length === a.hits.length ? a : { ...a, hits, depthUnknown: true };
}

/**
 * A leaf's flags from what reaches and covers it: NO_COVERAGE without a covering band, SWEPT or
 * DREDGED where such areas cover it, DEPTH_UNKNOWN where something gave way, and UNASSESSED
 * without an assessed survey.
 */
export function tileFlags(hits: Reaching[], cover: Cover, assessed: boolean): number {
  let flags = cover.bandFull === undefined ? FLAGS.NO_COVERAGE : 0;
  if (cover.dredged.size > 0) {
    flags |= FLAGS.DREDGED;
  }
  if (cover.sweptCover !== undefined) {
    flags |= FLAGS.SWEPT;
  }
  if (cover.depthUnknown) {
    flags |= FLAGS.DEPTH_UNKNOWN;
  }
  for (const h of hits) {
    const f = h.item.f;
    if (f.role === "swept" && h.full) {
      flags |= FLAGS.SWEPT;
    } else if (f.role === "depth" && f.dredged && h.full) {
      flags |= FLAGS.DREDGED;
    }
  }
  return assessed ? flags : flags | FLAGS.UNASSESSED;
}
