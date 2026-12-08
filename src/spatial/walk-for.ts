import type { Rect } from "../foundation/geo";
import { expandRect, groundToMercator, maxAbsLat } from "../foundation/geo";
import type { Geom, MeasuredGeom } from "../foundation/geometry";
import { emptyMeasured, geomBounds, measureGeom, measureGeomInto } from "../foundation/geometry";
import { chartReach, chartSigma } from "./chart-position";
import type { NodeStore } from "./node-store";
import { EMPTY, noFacts } from "./node-store";
import type { QueryOptions } from "./pyramid";
import { shadowFor } from "./survey-shadow";
import type { Walk } from "./walk";
import { CellSet } from "./walk";

/** The state a `minDepthOver` walk starts from (`pyramid.ts`), and the reach it is sized by. */

/**
 * Every reach is widened by this factor, so a distance that rounds 1 ulp
 * above its exact value still counts and the walk stays conservative.
 */
export const REACH_SLACK = 1 + 1e-12;

/** Mercator buffer for a ground buffer around `bounds`, sized at its poleward edge. */
export function mercatorBuffer(bounds: Rect, metres: number): number {
  // No ground metres span no Mercator metres at any latitude: none is looked up.
  if (metres === 0) {
    return 0;
  }
  const first = groundToMercator(metres, maxAbsLat(bounds));
  return groundToMercator(metres, maxAbsLat(expandRect(bounds, first)));
}

/**
 * The footprint's layout of the walk in progress, kept for the next: a walk lays its footprint
 * out once and reads it for every tile, and a planning session makes tens of thousands of
 * walks. Taken by one walk at a time; a walk started inside another lays out its own.
 */
export const layout: { m: MeasuredGeom; taken: boolean } = { m: emptyMeasured(), taken: false };

/** The state of a walk over `geom` before its first tile; `pooled`: laid out in `layout`. */
export function walkFor(store: NodeStore, geom: Geom, opts: QueryOptions, pooled: boolean): Walk {
  const bounds = geomBounds(geom);
  const bufferMetres = opts.bufferMetres ?? 0;
  const sigmaMax = opts.chartPosition === true ? chartSigma(store).max : 0;
  const graded = sigmaMax > 0;
  // Sized for the widest reach, so every narrower one is converted at a
  // latitude at least as far poleward as its own edge.
  const ground = bufferMetres + (graded ? chartReach(sigmaMax) : 0);
  const maxReach = mercatorBuffer(bounds, ground) * REACH_SLACK;
  const perMetre = ground > 0 ? maxReach / ground : 0;
  // Stopping early is only conservative for risk where the bound is at or
  // past the threshold: there P rises with σ, so the parent's widest σ
  // bounds every child's P from above.
  const clearAbove = Math.max(
    opts.clearAbove ?? (opts.risk ? -Infinity : Infinity),
    opts.risk?.threshold ?? -Infinity
  );
  const reachBase = graded ? perMetre * bufferMetres : maxReach;
  const toGround = (d: number): number => Math.max(0, (d - reachBase) / perMetre);
  const measured = pooled ? measureGeomInto(geom, layout.m) : measureGeom(geom);
  // Every field from the start, the ones a walk fills in later included: one object shape for
  // every walk, whatever it is asked and finds. `visit` reads these fields for every tile, and
  // with several shapes the engine's guess at them changed from one process to the next.
  return {
    store,
    geom,
    measured,
    bounds,
    hold: bounds,
    vertex: undefined,
    // The plain walk's buffer, so the tiles within it are the same with chart position or not.
    buffer: graded ? mercatorBuffer(bounds, bufferMetres) * REACH_SLACK : maxReach,
    reachBase,
    maxReach,
    // A node's reach is `reachBase + perMetre ·` its own ground reach, at most the widest's:
    // `maxReach` but for the rounding of that product, which this margin is far past.
    farthest: maxReach * FARTHEST_SLACK,
    perMetre,
    graded,
    clearAbove,
    risk: opts.risk,
    maxRisk: 0,
    stopWhenCertain: opts.stopWhenCertain === true,
    sweptOnly: opts.sweptOnly === true,
    unswept: false,
    reachSource: "survey",
    result: { ...EMPTY },
    values: { ...EMPTY },
    facts: noFacts(),
    rect: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    coveredDMin: Infinity,
    cells: new CellSet(),
    worst: undefined,
    riskTile: undefined,
    visits: 0,
    shadow: graded
      ? shadowFor(store, geom, measured, expandRect(bounds, maxReach), maxReach, toGround)
      : undefined
  };
}

/**
 * A tile is left out unread when its gap to the footprint's bounds is past the walk's widest
 * reach by more than this factor: the widest reach itself, with room for the rounding of a
 * node's own reach (`reachOf`), so no tile `takeOutside` would count is left out.
 */
const FARTHEST_SLACK = 1 + 1e-9;
