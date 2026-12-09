import type { Rect } from "./foundation/geo";
import { tileRect } from "./foundation/geo";
import type { Raster } from "./planning-raster";
import type { ChartIndex } from "./spatial/chart-index";
import type { NodeStore } from "./spatial/node-store";

/**
 * The rasters a planning session painted, kept per index for the sessions after it
 * (`sessionRaster`), and what of the living chart's soundings each read.
 */

/** Whether living-chart cell `key` (at zoom `az`) meets `bounds`, edges included. */
function meetsBounds(az: number, key: number, bounds: Rect): boolean {
  const n = 2 ** az;
  const r = tileRect(az, Math.floor(key / n), key % n);
  return (
    r.maxX >= bounds.minX && r.minX <= bounds.maxX && r.maxY >= bounds.minY && r.minY <= bounds.maxY
  );
}

/**
 * The living chart's cells that meet `bounds`: what a raster of them reads of the soundings,
 * which is where they are, not what they hold, since each cell they meet asks the exact check.
 */
export function adjustmentsMeeting(store: NodeStore, bounds: Rect): number[] {
  const az = store.adjustZoom;
  const out: number[] = [];
  for (const key of store.adjustments.keys()) {
    if (meetsBounds(az, key, bounds)) {
      out.push(key);
    }
  }
  return out;
}

/**
 * Whether the living chart's cells meeting `bounds` are those `kept` was painted with: by the
 * keys written since it was checked last where the map still logs them, else by all of them.
 */
function meetsAsBefore(store: NodeStore, kept: KeptRaster, bounds: Rect): boolean {
  const adj = store.adjustments;
  if (kept.revision === adj.revision) {
    return true;
  }
  const changed = adj.changedSince(kept.revision);
  if (changed) {
    const az = store.adjustZoom;
    return changed.every((k) => !meetsBounds(az, k, bounds) || kept.meets.has(k) === adj.has(k));
  }
  const now = adjustmentsMeeting(store, bounds);
  return now.length === kept.meets.size && now.every((k) => kept.meets.has(k));
}

/** Rasters kept per index, least lately read first; a planner must not write to their arrays. */
const kept = new WeakMap<ChartIndex, Kept>();

/** A raster kept, with the living chart's cells it met as of adjustments `revision`. */
export interface KeptRaster {
  raster: Raster;
  revision: number;
  meets: ReadonlySet<number>;
}

interface Kept {
  /** Each block with the bytes `keptBytes` counted for it when it was kept. */
  blocks: Map<string, { block: KeptRaster; bytes: number }>;
  /** The sum of the blocks' `bytes`. */
  bytes: number;
}

/** Blocks kept per index: about 130 kB each at 256 cells a side. */
const KEPT_BLOCKS = 160;

/**
 * Bytes kept per index: 160 blocks at 256 cells a side, or 16 of the largest (2 MiB each). With
 * the chart box and a planning box held, 64 MiB on the server's thread, of the 1 GB a Cerbo GX
 * has, and as much again for those indexes in the request thread, which holds at most
 * MAX_MOUNTS and drops one its owner let go (`RequestThread.forget`). A soft limit: the block
 * kept last stays whatever it counts, up to KEPT_WORST_CASE_BYTES (`planning-raster.ts`),
 * 98 MiB.
 */
export const KEPT_BYTES = 32 * 2 ** 20;

/**
 * Bytes counted for each living-chart cell a kept block met (`KeptRaster.meets`): a Set of keys
 * past 2^31, as zoom 18 cells' are, took 37–49 bytes an entry on Node 26.
 */
export const MEET_BYTES = 64;

/** The bytes `k` holds: its raster's cells and flags, and the living-chart cells it met. */
export const keptBytes = (k: KeptRaster): number =>
  k.raster.cells.byteLength + k.raster.flags.byteLength + k.meets.size * MEET_BYTES;

/** `block` kept under `key`, in place of one kept there before, counted by `keptBytes`. */
function hold(held: Kept, key: string, block: KeptRaster): void {
  release(held, key);
  const bytes = keptBytes(block);
  held.blocks.set(key, { block, bytes });
  held.bytes += bytes;
}

/** The block kept under `key`, let go: the bytes counted for it when it was kept come off. */
function release(held: Kept, key: string): KeptRaster | undefined {
  const e = held.blocks.get(key);
  if (!e) {
    return undefined;
  }
  held.blocks.delete(key);
  held.bytes -= e.bytes;
  return e.block;
}

/** `out` kept under `key` for `index`, the least lately read let go past the bounds. */
export function keepRaster(index: ChartIndex, key: string, out: KeptRaster): void {
  const held = keptFor(index);
  hold(held, key, out);
  while (held.blocks.size > 1 && (held.blocks.size > KEPT_BLOCKS || held.bytes > KEPT_BYTES)) {
    release(held, held.blocks.keys().next().value as string);
  }
}

function keptFor(index: ChartIndex): Kept {
  let held = kept.get(index);
  if (!held) {
    held = { blocks: new Map(), bytes: 0 };
    kept.set(index, held);
  }
  return held;
}

/**
 * The raster kept under `key` for `index` while the living chart's cells that meet `bounds` are
 * those it was painted with; undefined when there is none such. It states the work its painting
 * did, as the same block painted afresh would: what the session is charged for it does not depend
 * on what earlier sessions left here (`sessionRaster`). Read again, it goes last, so the blocks
 * least lately read go first; one whose soundings changed goes.
 */
export function keptRaster(index: ChartIndex, key: string, bounds: Rect): Raster | undefined {
  const held = keptFor(index);
  const hit = release(held, key);
  if (!hit || !meetsAsBefore(index.pyramid, hit, bounds)) {
    return undefined;
  }
  hit.revision = index.pyramid.adjustments.revision;
  hold(held, key, hit);
  return { ...hit.raster };
}
