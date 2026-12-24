import fs from "fs";
import os from "os";
import path from "path";

/**
 * On a Node that cannot load `@dirkwa/s-100` (an ES module, loaded by `require()` from 22.12
 * on), S-101 cells are no cells, so S-57 cells are read as before, and the index says why the
 * S-101 cells are left out.
 */

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-s101-node-"));
  jest.doMock("@dirkwa/s-100/s101", () => {
    throw Object.assign(new Error("require() of ES Module"), { code: "ERR_REQUIRE_ESM" });
  });
});
afterEach(() => {
  jest.dontMock("@dirkwa/s-100/s101");
  fs.rmSync(dir, { recursive: true, force: true });
});

it("leaves S-101 cells out where the S-101 reader cannot load", () => {
  jest.isolateModules(() => {
    const { isCellFile } = jest.requireActual<typeof import("../../src/ingest/cell-source")>(
      "../../src/ingest/cell-source"
    );
    expect(isCellFile("/c/101FR00ABCDEF/101FR00ABCDEF.000")).toBe(false);
    expect(isCellFile("/c/US5AA11M/US5AA11M.000")).toBe(true);
  });
});

it("says why the S-101 cells in the cells directory are left out", () => {
  const cells = path.join(dir, "cells");
  fs.mkdirSync(path.join(cells, "101FR00ABCDEF"), { recursive: true });
  fs.writeFileSync(path.join(cells, "101FR00ABCDEF", "101FR00ABCDEF.000"), "");
  jest.isolateModules(() => {
    const { scanCellSources } = jest.requireActual<typeof import("../../src/ingest/cell-source")>(
      "../../src/ingest/cell-source"
    );
    const { planIndex } =
      jest.requireActual<typeof import("../../src/index-loader")>("../../src/index-loader");
    const { cellsConfig } =
      jest.requireActual<typeof import("../helpers/cells-config")>("../helpers/cells-config");
    const rel = path.join("101FR00ABCDEF", "101FR00ABCDEF.000");
    expect(scanCellSources(cells)).toEqual({ sources: [], skipped: [], unreadable: [rel] });
    const indexDir = path.join(dir, "index");
    const p = planIndex(cellsConfig({ cellsDir: cells, indexDir, boxRadiusKm: 0 }), dir);
    expect("load" in p && p.load.reason).toContain(
      `left out the S-101 cells ${rel} in ${cells}: they need Node 22.12 or newer`
    );
  });
});

it("leaves an Open Data Charts S-101 cell to the offer, not to a newer Node", () => {
  const cells = path.join(dir, "cells");
  fs.mkdirSync(cells);
  fs.writeFileSync(path.join(cells, "101ODCXZ12-1-2.000"), "");
  jest.isolateModules(() => {
    const { scanCellSources } = jest.requireActual<typeof import("../../src/ingest/cell-source")>(
      "../../src/ingest/cell-source"
    );
    expect(scanCellSources(cells)).toEqual({ sources: [], skipped: [] });
  });
});

it("says why the S-101 cells are left out while the saved index is used", () => {
  const cells = path.join(dir, "cells");
  fs.mkdirSync(path.join(cells, "101FR00ABCDEF"), { recursive: true });
  fs.writeFileSync(path.join(cells, "101FR00ABCDEF", "101FR00ABCDEF.000"), "");
  const indexDir = path.join(dir, "index");
  fs.mkdirSync(indexDir);
  const saved = { name: "101FR00ABCDEF", edition: 1, update: 0, band: 5, source: "Shom" };
  fs.writeFileSync(
    path.join(indexDir, "cells.json"),
    JSON.stringify({ version: 1, cells: [saved] })
  );
  jest.isolateModules(() => {
    const { planIndex } =
      jest.requireActual<typeof import("../../src/index-loader")>("../../src/index-loader");
    const { cellsConfig } =
      jest.requireActual<typeof import("../helpers/cells-config")>("../helpers/cells-config");
    const p = planIndex(cellsConfig({ cellsDir: cells, indexDir, boxRadiusKm: 0 }), dir);
    expect(JSON.stringify(p)).toContain("they need Node 22.12 or newer");
  });
});
