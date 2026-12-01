import fs from "fs";
import os from "os";
import path from "path";
import { readCellDirectory } from "../../src/ingest/cell-reader";
import { ODC_CELL_NAME, tileBbox, writeOdcCell, writeStagedTile } from "../../src/ingest/odc";
import type { ChartIndex } from "../../src/spatial/chart-index";
import { buildChartIndex } from "../../src/spatial/chart-index";
import { footprintGeom, minDepthOver } from "../../src/spatial/pyramid";
import type { LonLatPoint } from "../helpers/mvt-encode";
import { encodeTile } from "../helpers/mvt-encode";

/**
 * The edge two Open Data Charts tiles share (plan §4.2). Each tile's depth areas are cut to it,
 * and a cell that charts no land reads as land whatever its depth areas leave open (`shore.ts`).
 * Cut exactly at the edge, the areas of the two tiles only touched there, and the leaves along
 * one side of it read as land: in the Turku archipelago a line of land every z15 tile across
 * open water, which closed every passage the planner looked for.
 */

const WEST = { z: 15, x: 18393, y: 9464 };
const EAST = { z: 15, x: 18394, y: 9464 };
const [W, S, X, N] = tileBbox(WEST);
const [, , E] = tileBbox(EAST);
const NOW = 1_800_000_000_000;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-odc-seams-"));
/** Depth bands across both tiles, so no one depth area holds a tile along the edge. */
const BANDS = 8;
/** A skerry in the west tile no depth area reaches: land, fix or not. */
const ISLAND = [W + (X - W) * 0.4, S + (N - S) * 0.3, W + (X - W) * 0.6, S + (N - S) * 0.45];

function square([w, s, e, n]: readonly number[]): LonLatPoint[] {
  return [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s]
  ] as LonLatPoint[];
}

/** One tile's bands, carried past its edges by a buffer, as a tile of the charts is drawn. */
function bands(id: typeof WEST, island: boolean) {
  const [w, s, e, n] = tileBbox(id);
  const pad = (e - w) / 20;
  return Array.from({ length: BANDS }, (_, k) => {
    const lo = s + ((n - s) * k) / BANDS;
    const hi = s + ((n - s) * (k + 1)) / BANDS;
    const outer = square([
      w - pad,
      k === 0 ? s - pad : lo,
      e + pad,
      k === BANDS - 1 ? n + pad : hi
    ]);
    const holes = island && ISLAND[1]! < hi && ISLAND[3]! > lo ? [square(ISLAND)] : [];
    return { polygon: [[outer, ...holes]], properties: { DRVAL1: k % 2 === 0 ? 6 : 8 } };
  });
}

function build(): ChartIndex {
  const dir = path.join(TMP, ODC_CELL_NAME);
  const tiles = path.join(TMP, "tiles.bin");
  const fd = fs.openSync(tiles, "w");
  for (const id of [WEST, EAST]) {
    writeStagedTile(fd, { ...id, data: encodeTile(id, { DEPARE: bands(id, id === WEST) }) });
  }
  fs.closeSync(fd);
  writeOdcCell({ tiles, dir, bbox: [W, S, E, N], now: new Date(NOW).toISOString(), catzoc: 1 });
  return buildChartIndex([readCellDirectory(dir, 0)], { minZoom: 12, leafZoom: 20, edgeZoom: 22 });
}

describe("Open Data Charts tile edges", () => {
  const index = build();
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
  const depthAt = (lon: number, lat: number): number =>
    minDepthOver(index.pyramid, footprintGeom([[lon, lat]])).dMin;

  test("water on both sides of the edge two tiles share reads its depth, not land", () => {
    // A few centimetres either side of the edge, all along it.
    const off = (X - W) * 1e-4;
    const steps = 256;
    const land: number[][] = [];
    for (let k = 1; k < steps; k++) {
      const lat = S + ((N - S) * k) / steps;
      for (const lon of [X - off, X + off]) {
        if (!(depthAt(lon, lat) >= 6)) {
          land.push([lon, lat]);
        }
      }
    }
    expect(land).toEqual([]);
  });

  test("land the depth areas leave open in a tile still reads as land", () => {
    const mid = depthAt((ISLAND[0]! + ISLAND[2]!) / 2, (ISLAND[1]! + ISLAND[3]!) / 2);
    expect(mid).toBe(-Infinity);
  });
});
