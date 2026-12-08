import type { Raster } from "../src/planning-raster";
import type { KeptRaster } from "../src/planning-raster-kept";
import {
  KEPT_BYTES,
  keepRaster,
  keptBytes,
  keptRaster,
  MEET_BYTES
} from "../src/planning-raster-kept";
import { fixtureIndex } from "./helpers/fixture-index";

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
