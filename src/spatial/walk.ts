import { append } from "../foundation/arrays";
import type { Rect, XY } from "../foundation/geo";
import { tileKey, tileRange, tileRect } from "../foundation/geo";
import type { Geom, MeasuredGeom } from "../foundation/geometry";
import { measuredRectDistance } from "../foundation/geometry";
import { probabilityBelowZero } from "../foundation/stats";
import type { ChartReach } from "./pyramid";
import type { NodeFacts, NodeStore, NodeValues, StandIn } from "./node-store";
import { FLAGS } from "./node-store";
import type { ShadowOf } from "./survey-shadow";

/**
 * The state of one `minDepthOver` walk (`pyramid.ts`) and how a tile's
 * values fold into it.
 */

export interface Walk {
  store: NodeStore;
  geom: Geom;
  /** `geom` laid out for its distances to tiles. */
  measured: MeasuredGeom;
  /** Bounds of `geom`, and a point of it when it has one. */
  bounds: Rect;
  /** `bounds` grown by `buffer`: every tile within the buffer of the footprint lies in it. */
  hold: Rect;
  vertex: XY | undefined;
  /** Mercator reach of a tile without chart position, and of any tile at most. */
  buffer: number;
  /**
   * The buffer converted at the poleward edge of the widest reach, `perMetre` × the ground
   * buffer: never less than `buffer`. Reaches and ground metres past the buffer start here.
   */
  reachBase: number;
  maxReach: number;
  /** Mercator metres per ground metre of chart reach, at the poleward edge of the reach. */
  perMetre: number;
  graded: boolean;
  clearAbove: number;
  /**
   * No tile farther than this from the footprint's bounds, Mercator metres, is in any node's
   * reach: `maxReach` with room for rounding (`pyramid.ts`, `walkFor`).
   */
  farthest: number;
  /** Folded in place by `take`; never one of the shared constants. */
  result: NodeValues;
  /**
   * The values of the tile being visited, read into the one object (`NodeStore.valuesInto`): a
   * walk reads thousands of tiles and keeps none of them, but for the riskiest, which `weigh`
   * copies.
   */
  values: NodeValues;
  /** The other fields of the tile being visited, read with its values (`NodeStore.readInto`). */
  facts: NodeFacts;
  /** Scratch bounds of the tile being visited. */
  rect: Rect;
  coveredDMin: number;
  cells: CellSet;
  worst: { z: number; x: number; y: number } | undefined;
  visits: number;
  risk: { threshold: number; sigmaExtra: number } | undefined;
  maxRisk: number;
  riskTile:
    | {
        v: NodeValues;
        z: number;
        x: number;
        y: number;
        risk: number;
        chart?: Omit<ChartReach, "extent">;
      }
    | undefined;
  stopWhenCertain: boolean;
  /**
   * With `sweptOnly` (`pyramid.ts`): whether a tile within the buffer is water no sweep or
   * dredging covers. A split tile carrying SWEPT or DREDGED is then descended, so every tile
   * taken answers for itself.
   */
  sweptOnly: boolean;
  unswept: boolean;
  /** With chart position: the survey shadow around the footprint, searched on first use. */
  shadow: ShadowOf | undefined;
  /** The source of the last P counted beyond the buffer (`pyramid.ts` reachRisk). */
  reachSource: ChartReach["source"];
}

/**
 * The catalogue indices of the cells a walk has read, as a `Set` holds them. A walk adds one
 * for nearly every tile it takes and an index holds a handful of cells, so those below 31 are
 * bits of one number; any above go to a `Set` made when the first is met.
 */
export class CellSet {
  private low = 0;
  private rest: Set<number> | undefined;
  /** How many different cells have been added. */
  size = 0;

  /** Adds cell `ref`, a whole number from 0. */
  add(ref: number): void {
    if (ref < 31) {
      const bit = 1 << ref;
      if ((this.low & bit) === 0) {
        this.low |= bit;
        this.size++;
      }
      return;
    }
    this.rest ??= new Set();
    if (!this.rest.has(ref)) {
      this.rest.add(ref);
      this.size++;
    }
  }

  /** The cells added, in increasing order. */
  sorted(): number[] {
    const out: number[] = [];
    for (let ref = 0, bits = this.low; bits !== 0; ref++, bits >>>= 1) {
      if (bits & 1) {
        out.push(ref);
      }
    }
    if (this.rest) {
      append(
        out,
        [...this.rest].sort((a, b) => a - b)
      );
    }
    return out;
  }
}

/** Folds a tile's depth, σ, flags and cell into the result. */
export function fold(w: Walk, v: NodeValues, flags: number, z: number, x: number, y: number): void {
  const r = w.result;
  if (v.dMin < r.dMin || w.worst === undefined) {
    w.worst = { z, x, y };
  }
  // combine() folded in place: a tick takes thousands of tiles.
  if (v.dMin < r.dMin) {
    r.dMin = v.dMin;
    r.cellRef = v.cellRef;
  }
  r.sigmaD = Math.max(r.sigmaD, v.sigmaD);
  r.sigmaP = Math.max(r.sigmaP, v.sigmaP);
  r.flags |= flags;
  if (v.cellRef >= 0) {
    w.cells.add(v.cellRef);
  }
}

/**
 * The flags a tile beyond the buffer passes to the footprint within its survey's flag reach:
 * a gap, an unassessed survey or advisory water nearby keeps it from reading as safe
 * (invariant 4). A flag that describes a place, swept or dredged, holds only where its area
 * is, and a split tile carries it for any child, so it is not taken from beyond the buffer.
 */
export const REACH_FLAGS =
  FLAGS.NO_COVERAGE | FLAGS.UNASSESSED | FLAGS.NO_DEPTH | FLAGS.NOT_FOR_NAVIGATION;

/** Folds the reach flags, σP and cell of a tile beyond the buffer, within its flag reach. */
export function foldFlags(w: Walk, v: NodeValues, flags: number): void {
  const r = w.result;
  r.sigmaP = Math.max(r.sigmaP, v.sigmaP);
  r.flags |= flags & REACH_FLAGS;
  if (v.cellRef >= 0) {
    w.cells.add(v.cellRef);
  }
}

/** P(UKC < 0) of a charted depth with its σD. */
export function riskAt(w: Walk, dMin: number, sigmaD: number): number {
  const r = w.risk as { threshold: number; sigmaExtra: number };
  return probabilityBelowZero(dMin - r.threshold, Math.hypot(sigmaD, r.sigmaExtra));
}

/** Counts a charted tile's P(UKC < 0) from its dMin and σD. */
export function weigh(w: Walk, t: NodeValues, z: number, x: number, y: number): void {
  if (w.risk) {
    const risk = riskAt(w, t.dMin, t.sigmaD);
    if (w.riskTile === undefined || risk > w.riskTile.risk) {
      // Copied: `t` may be the walk's scratch (`Walk.values`), which the next tile overwrites.
      w.riskTile = { v: { ...t }, z, x, y, risk };
      w.maxRisk = risk;
    }
  }
}

/** A swept or dredged tile: water a sweep or dredging covers all over. */
export const SWEPT_FLAGS = FLAGS.SWEPT | FLAGS.DREDGED;

export function take(w: Walk, v: NodeValues, z: number, x: number, y: number): void {
  if (w.sweptOnly && (v.flags & SWEPT_FLAGS) === 0) {
    w.unswept = true;
  }
  fold(w, v, v.flags, z, x, y);
  if ((v.flags & FLAGS.NO_DEPTH) === 0) {
    w.coveredDMin = Math.min(w.coveredDMin, v.dMin);
    weigh(w, v, z, x, y);
  }
}

/**
 * Takes a split tile whose children are in a block not loaded, as no
 * coverage and with bounds no loaded child could exceed: its own shallowest
 * depth, widest σ and flags, the shallowest charted depth under it, and a
 * risk at least any charted child's. Below the threshold a child's P is
 * highest at its least σ, above it at its widest, so the stand-in's σ is
 * picked by the side its charted depth is on.
 */
export function takeStandIn(
  w: Walk,
  v: NodeValues,
  s: StandIn,
  z: number,
  x: number,
  y: number
): void {
  // A block not loaded says nothing of where its water is swept.
  if (w.sweptOnly) {
    w.unswept = true;
  }
  const flags = v.flags | FLAGS.NO_COVERAGE;
  fold(w, v, flags, z, x, y);
  if (s.covered === Infinity) {
    return;
  }
  w.coveredDMin = Math.min(w.coveredDMin, s.covered);
  const below = w.risk !== undefined && s.covered < w.risk.threshold;
  weigh(w, { ...v, dMin: s.covered, sigmaD: below ? s.sigmaDMin : v.sigmaD, flags }, z, x, y);
}

export function certain(w: Walk): boolean {
  return w.maxRisk >= 1 && w.coveredDMin === -Infinity && w.result.dMin === -Infinity;
}

/** Living-chart cells near the footprint are taken beside the charted tiles. */
export function takeAdjustments(w: Walk, reach: Rect): void {
  const adj = w.store.adjustments;
  if (adj.size === 0) {
    return;
  }
  const z = w.store.adjustZoom;
  const range = tileRange(z, reach);
  const consider = (x: number, y: number, v: NodeValues): void => {
    if (measuredRectDistance(w.measured, tileRect(z, x, y), w.buffer) <= w.buffer) {
      take(w, v, z, x, y);
    }
  };
  const tiles = (range.maxX - range.minX + 1) * (range.maxY - range.minY + 1);
  if (tiles <= adj.size) {
    for (let x = range.minX; x <= range.maxX; x++) {
      for (let y = range.minY; y <= range.maxY; y++) {
        const v = adj.get(tileKey(z, x, y));
        if (v) {
          consider(x, y, v);
        }
      }
    }
    return;
  }
  const n = 2 ** z;
  for (const [key, v] of adj) {
    const x = Math.floor(key / n);
    const y = key % n;
    if (x >= range.minX && x <= range.maxX && y >= range.minY && y <= range.maxY) {
      consider(x, y, v);
    }
  }
}
