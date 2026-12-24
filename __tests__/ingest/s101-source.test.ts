import fs from "fs";
import os from "os";
import path from "path";
import type { S101Dataset } from "@dirkwa/s-100/s101";
import {
  cellVersionRank,
  currentInfo,
  isEncFile,
  readCell,
  scanCellSources,
  sourceIdentity,
  sourceName
} from "../../src/ingest/cell-source";
import { cellSources } from "../../src/index-loader";
import { isOdcS101Cell, s101Bounds } from "../../src/ingest/s101-cell";
import { captureS101 } from "../../src/ingest/s101-files";
import { runBuild } from "../../src/spatial/build-worker";
import type { SavedIndex } from "../../src/spatial/build-reuse";
import { EncReads, survey } from "../../src/spatial/build-survey";
import { encStamp } from "../../src/ingest/enc-wasm";
import * as cellSource from "../../src/ingest/cell-source";
import { TILES_FILE } from "../../src/spatial/tile-reuse";
import { boxCells } from "../../src/spatial/build-box";
import { ParsedCells } from "../../src/spatial/parsed-cells";
import { DatasetBuilder, square } from "../helpers/s101-dataset";

/**
 * S-101 cells beside S-57 cells: found by the scan, named, stamped and ranked by their files,
 * read with `@dirkwa/s-100`, and kept to the boxes their extent meets. The reader is given the
 * datasets built here by each file's contents, as no S-101 cell may be committed.
 */

const mockDatasets = new Map<string, S101Dataset>();
jest.mock("@dirkwa/s-100/s101", () => {
  const actual = jest.requireActual<typeof import("@dirkwa/s-100/s101")>("@dirkwa/s-100/s101");
  return {
    ...actual,
    readS101: (base: Uint8Array, updates: Uint8Array[] = []): S101Dataset => {
      const ds = mockDatasets.get(Buffer.from(base).toString());
      if (!ds) {
        throw new Error("not an S-101 cell");
      }
      return { ...ds, updates: updates.length };
    }
  };
});

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-s101-"));
  mockDatasets.clear();
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Writes `b`'s dataset as a cell at `rel` under the test directory. */
function cell(rel: string, b: DatasetBuilder): string {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = `${rel} ${b.ds.edition}`;
  fs.writeFileSync(file, key);
  mockDatasets.set(key, b.ds);
  return file;
}

const dataset = (name: string, x = 10, edition = "1.0"): DatasetBuilder => {
  const b = new DatasetBuilder(name, edition).meta([x, 50, x + 0.1, 50.1]);
  b.feature("DepthArea", { depthRangeMinimumValue: "2", depthRangeMaximumValue: "5" }, [
    b.surface(square(x, 50, 0.01))
  ]);
  return b;
};

it("finds S-101 cells beside S-57 cells and tells them apart", () => {
  const s101 = cell("101FR00ABCDEF/101FR00ABCDEF.000", dataset("101FR00ABCDEF"));
  const s57 = path.join(dir, "US5AA11M", "US5AA11M.000");
  fs.mkdirSync(path.dirname(s57));
  fs.writeFileSync(s57, "");
  expect(scanCellSources(dir).sources).toEqual([s101, s57]);
  expect(isEncFile(s101)).toBe(false);
  expect(isEncFile(s57)).toBe(true);
});

it("knows Open Data Charts cells only among S-101 cells", () => {
  const s57 = path.join(dir, "US5ODCX1", "US5ODCX1.000");
  fs.mkdirSync(path.dirname(s57));
  fs.writeFileSync(s57, "");
  expect(isOdcS101Cell(s57)).toBe(false);
  expect(scanCellSources(dir).sources).toEqual([s57]);
});

it("reads one copy of a cell both in the cells directory and offered, the newer", () => {
  const store = cell("store/101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "1.0"));
  const offered = cell("offer/101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "2.0"));
  expect(cellSources(path.join(dir, "store"), [offered])).toEqual([offered]);
  expect(cellSources(path.join(dir, "offer"), [store])).toEqual([offered]);
});

it("parses a cell from the files a build read, though they change after", async () => {
  const file = cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "1.0"));
  const read = captureS101(file);
  cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "2.0"));
  const parsed = new ParsedCells(0);
  expect(parsed.cell({ dir: file, ref: 0, s101: read }).info.edition).toBe(1);
  expect((await readCell(file, 0)).info.edition).toBe(2);
});

it("reads anew a kept S-101 cell whose files changed before the build read them", async () => {
  const file = cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "2.0"));
  const surveyed = async (files: string): Promise<number[]> => {
    const saved = {
      cells: [{ name: "101FR00ABCDEF", edition: 1, update: 0, band: 5, files }],
      reaches: [{}],
      leafZoom: 14,
      hazards: new Map(),
      rules: new Map(),
      refs: [0],
      tiles: { ids: ["same"] }
    } as unknown as SavedIndex;
    const reads = new EncReads(() => Promise.resolve(new Map()), new ParsedCells(0));
    const job = { dirs: [file], leafZoom: 14 };
    return (await survey(job, saved, reads, ["same"])).changed;
  };
  expect(await surveyed(encStamp(file))).toEqual([]);
  expect(await surveyed("an older stamp")).toEqual([0]);
});

it("records a box's S-101 cells by the files the build read", async () => {
  const file = cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10));
  // As if the cell changed between its identity and its read.
  const stale = jest.spyOn(cellSource, "sourceIdentity").mockReturnValue("s101 an older read");
  try {
    const box = { bbox: [10, 50, 10.1, 50.1] as [number, number, number, number], sources: [] };
    const job = { dirs: [file], leafZoom: 14, threads: 1, box };
    const r = await runBuild({ ...job, indexDir: path.join(dir, "index") });
    const tiles = JSON.parse(fs.readFileSync(path.join(r.staging, TILES_FILE), "utf8")) as {
      cells: string[];
    };
    expect(tiles.cells).toEqual([cellSource.s101Identity(file, encStamp(file))]);
  } finally {
    stale.mockRestore();
  }
});

it("marks the catalogue entries of offered cells", async () => {
  const store = cell("101FR00STORE1.000", dataset("101FR00STORE1", 10));
  const offered = cell("101FR00OFFER1.000", dataset("101FR00OFFER1", 10.2));
  const job = { dirs: [store, offered], offered: [offered], leafZoom: 14, threads: 1 };
  const r = await runBuild({ ...job, indexDir: path.join(dir, "index") });
  expect(r.index.catalogue.cells.map((c) => [c.name, c.offered])).toEqual([
    ["101FR00STORE1", undefined],
    ["101FR00OFFER1", true]
  ]);
});

it("leaves Open Data Charts S-101 cells to Charts Provider's offer", () => {
  cell("odc_S-100/101ODCXZ12-1-2.000", dataset("101ODCXZ12-1-2"));
  expect(scanCellSources(dir).sources).toEqual([]);
});

it("names and stamps an S-101 cell by its files, updates included", () => {
  const file = cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF"));
  expect(sourceName(file)).toBe("101FR00ABCDEF");
  const before = sourceIdentity(file);
  expect(before).toMatch(/^s101 101FR00ABCDEF /);
  expect(currentInfo(file).name).toBe("101FR00ABCDEF");
  fs.writeFileSync(path.join(dir, "101FR00ABCDEF.001"), "update");
  expect(sourceIdentity(file)).not.toBe(before);
});

it("keeps the newer edition of an S-101 cell met twice", async () => {
  const older = cell("a/101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "1.0"));
  const newer = cell("b/101FR00ABCDEF.000", dataset("101FR00ABCDEF", 10, "2.0"));
  expect(cellVersionRank(newer)).toBeGreaterThan(cellVersionRank(older));
  const scan = scanCellSources(dir);
  expect(scan.sources).toEqual([newer]);
  expect(scan.skipped).toEqual([path.relative(dir, older)]);
  expect((await readCell(newer, 0)).info.edition).toBe(2);
});

it("ranks an S-101 copy that cannot be read below every other", () => {
  const file = path.join(dir, "101FR00ABCDEF.000");
  fs.writeFileSync(file, "garbage");
  expect(cellVersionRank(file)).toBe(-1);
});

it("reads an S-101 cell's features and parses it once for the regions", async () => {
  const file = cell("101FR00ABCDEF.000", dataset("101FR00ABCDEF"));
  const read = await readCell(file, 3);
  expect(read.info.name).toBe("101FR00ABCDEF");
  // Recorded as the index finds the cell on the next start, so the index is taken up again.
  expect(read.info).toMatchObject(currentInfo(file));
  expect(read.features.some((f) => f.objectClass === "DEPARE" && f.cellRef === 3)).toBe(true);
  const parsed = new ParsedCells(1 << 20);
  const once = parsed.cell({ dir: file, ref: 3 });
  expect(parsed.cell({ dir: file, ref: 3 })).toBe(once);
});

it("refuses an S-101 cell without a display scale in its data coverage", async () => {
  const b = new DatasetBuilder("101FR00ABCDEF");
  b.feature("DepthArea", { depthRangeMinimumValue: "2" }, [b.surface(square(10, 50, 0.01))]);
  const file = cell("101FR00ABCDEF.000", b);
  await expect(readCell(file, 0)).rejects.toThrow(/optimum display scale/);
});

it("keeps to a box the S-101 cells whose extent meets it", () => {
  const near = cell("101FR00NEAR01.000", dataset("101FR00NEAR01", 10));
  const far = cell("101FR00FAR001.000", dataset("101FR00FAR001", 40));
  expect(s101Bounds(near)).toEqual([10, 50, 10.1, 50.1]);
  expect(boxCells([near, far], [10.02, 50.02, 10.03, 50.03])).toEqual([near]);
});
