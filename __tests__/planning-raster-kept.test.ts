import fc from "fast-check";
import { tileAt, tileKey, tileRect, toMercator } from "../src/foundation/geo";
import type { Raster } from "../src/planning-raster";
import { KEPT_WORST_CASE_BYTES, MAX_RASTER_CELLS } from "../src/planning-raster";
import type { KeptRaster } from "../src/planning-raster-kept";
import {
  adjustmentsMeeting,
  KEPT_BYTES,
  keepRaster,
  keptBytes,
  keptRaster,
  MEET_BYTES
} from "../src/planning-raster-kept";
import type { NodeStore } from "../src/spatial/node-store";
import { ADJUST_ZOOM, FLAGS } from "../src/spatial/node-store";
import { buildPyramid } from "../src/spatial/pyramid-build";
import { fixtureIndex } from "./helpers/fixture-index";
import type { Box } from "./helpers/synthetic";
import { basin, coverage, quality } from "./helpers/synthetic";

/**
 * The byte budget of the rasters kept per index (`planning-raster-kept.ts`): a block counts its
 * cells, its flags and the living-chart cells it met, and comes off by what it added.
 */

const BOUNDS = { minX: 0, minY: 0, maxX: 1, maxY: 1 };

/** A one-cell block that met `meets` living-chart cells, keys past 2^31 as zoom 18's are. */
function block(index: ReturnType<typeof fixtureIndex>, meets: number): KeptRaster {
  const raster: Raster = {
    z: 18,
    x0: 0,
    y0: 0,
    cols: 1,
    rows: 1,
    cells: new Uint8Array(1),
    flags: new Uint8Array(1),
    flagSets: [[]],
    reach: 0,
    work: 0
  };
  return {
    raster,
    revision: index.pyramid.adjustments.revision,
    meets: new Set(Array.from({ length: meets }, (_, k) => 2 ** 35 + k))
  };
}

/** Living-chart cells enough for a block to take `share` of the budget. */
const meetsFor = (share: number): number => Math.ceil((share * KEPT_BYTES) / MEET_BYTES);

test("a block counts its cells, its flags and the living-chart cells it met", () => {
  const index = fixtureIndex();
  expect(keptBytes(block(index, 3))).toBe(2 + 3 * MEET_BYTES);
});

test("two blocks whose living-chart cells take more than the budget keep the one read last", () => {
  const index = fixtureIndex();
  keepRaster(index, "a", block(index, meetsFor(0.6)));
  expect(keptRaster(index, "a", BOUNDS)).toBeDefined();
  keepRaster(index, "b", block(index, meetsFor(0.6)));
  expect(keptRaster(index, "a", BOUNDS)).toBeUndefined();
  expect(keptRaster(index, "b", BOUNDS)).toBeDefined();
});

test("a block kept again under its key, and one read again, count once", () => {
  const index = fixtureIndex();
  keepRaster(index, "a", block(index, meetsFor(0.6)));
  keepRaster(index, "a", block(index, meetsFor(0.6)));
  for (let k = 0; k < 3; k++) {
    expect(keptRaster(index, "a", BOUNDS)).toBeDefined();
  }
  keepRaster(index, "b", block(index, meetsFor(0.3)));
  expect(keptRaster(index, "a", BOUNDS)).toBeDefined();
  expect(keptRaster(index, "b", BOUNDS)).toBeDefined();
});

describe("the most one kept block counts", () => {
  const AREA: Box = [22.0, 60.0, 22.02, 60.01];
  const SOUNDING = { dMin: 2, sigmaD: 0.3, sigmaP: 3, flags: FLAGS.LIVECHART_ADJUSTED, cellRef: 0 };

  /**
   * The most living-chart cells a block of `cols` × `rows` cells at leaf zoom `z` meets, edges
   * included: `n` raster cells in a row, each a `k`-th of a living-chart cell's side, meet at most
   * floor(n / k) + 2 of them, and no more than the grid holds.
   */
  const metAtMost = (z: number, cols: number, rows: number): number => {
    const az = Math.min(ADJUST_ZOOM, z);
    const k = 2 ** (z - az);
    const side = (n: number): number => Math.min(Math.floor(n / k) + 2, 2 ** az);
    return side(cols) * side(rows);
  };

  /**
   * The living-chart cells the block at (x0 + dx, y0 + dy) of `store` meets, every one around it
   * holding a sounding.
   */
  function met(store: NodeStore, dx: number, dy: number, cols: number, rows: number): number {
    const z = store.leafZoom;
    const k = 2 ** (z - store.adjustZoom);
    const [mx, my] = toMercator(AREA[0] + 0.01, AREA[3] - 0.005);
    const at = tileAt(z, mx, my);
    // From a corner of a living-chart cell, at either leaf zoom.
    const x0 = at.x - (at.x % 16) + dx;
    const y0 = at.y - (at.y % 16) + dy;
    store.adjustments.clear();
    for (let x = Math.floor(x0 / k) - 2; x <= Math.floor((x0 + cols) / k) + 2; x++) {
      for (let y = Math.floor(y0 / k) - 2; y <= Math.floor((y0 + rows) / k) + 2; y++) {
        store.adjustments.set(tileKey(store.adjustZoom, x, y), SOUNDING);
      }
    }
    const nw = tileRect(z, x0, y0);
    const se = tileRect(z, x0 + cols - 1, y0 + rows - 1);
    return adjustmentsMeeting(store, {
      minX: nw.minX,
      minY: se.minY,
      maxX: se.maxX,
      maxY: nw.maxY
    }).length;
  }

  const stores = [18, 20].map((leafZoom) =>
    buildPyramid([...basin(AREA, 10), quality(AREA, 1), coverage(AREA)], {
      minZoom: 12,
      leafZoom
    })
  );

  test("a block meets no more living-chart cells than the count the bound is taken from (property)", () => {
    const wrong: unknown[] = [];
    fc.assert(
      fc.property(
        fc.constantFrom(...stores),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 0, max: 9 }),
        fc.integer({ min: 1, max: 9 }),
        fc.integer({ min: 1, max: 9 }),
        (store, dx, dy, cols, rows) => {
          const n = met(store, dx, dy, cols, rows);
          const most = metAtMost(store.leafZoom, cols, rows);
          if (n > most) {
            wrong.push({ z: store.leafZoom, dx, dy, cols, rows, n, most });
          }
        }
      ),
      { numRuns: 200 }
    );
    expect(wrong).toEqual([]);
  });

  test("at a zoom 18 leaf, where the bound is reached, a block meets that many: the edges touched count", () => {
    // 8 raster cells a side, each a living-chart cell: 8 + 2 a side. (At a finer leaf a touch at
    // an edge may read as a gap of a rounding error: the count is a bound there.)
    const [at18] = stores;
    expect(at18?.leafZoom).toBe(ADJUST_ZOOM);
    expect(met(at18 as NodeStore, 0, 0, 8, 8)).toBe(metAtMost(ADJUST_ZOOM, 8, 8));
    expect(metAtMost(ADJUST_ZOOM, 8, 8)).toBe(100);
  });

  test("KEPT_WORST_CASE_BYTES is the most of every block shape at every leaf zoom", () => {
    let most = 0;
    for (let z = 0; z <= 24; z++) {
      for (let rows = 1; rows <= Math.min(MAX_RASTER_CELLS, 2 ** z); rows++) {
        const cols = Math.min(Math.floor(MAX_RASTER_CELLS / rows), 2 ** z);
        most = Math.max(most, 2 * cols * rows + metAtMost(z, cols, rows) * MEET_BYTES);
      }
    }
    expect(KEPT_WORST_CASE_BYTES).toBe(most);
    // The figure the plan and KEPT_BYTES's comment give.
    expect(KEPT_WORST_CASE_BYTES / 2 ** 20).toBe(98);
  });
});
