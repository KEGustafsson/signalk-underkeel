import fs from "fs";
import os from "os";
import path from "path";
import type { S101Dataset } from "@dirkwa/s-100/s101";
import * as encWasm from "../../src/ingest/enc-wasm";
import { captureS101, InputsChanged, nodeAtLeast } from "../../src/ingest/s101-files";
import type { IndexPlan } from "../../src/index-loader";
import { planIndex } from "../../src/index-loader";
import { saveChartIndex } from "../../src/spatial/chart-index";
import { fixtureIndex } from "../helpers/fixture-index";
import { cellsConfig } from "../helpers/cells-config";
import * as buildInputs from "../../src/spatial/build-inputs";
import { checkSettled, settleS101 } from "../../src/spatial/build-inputs";
import { runBuild } from "../../src/spatial/build-worker";
import { cellInputs } from "../../src/cell-inputs";
import { refreshBuild } from "../../src/wfs-worker";
import { DatasetBuilder, square } from "../helpers/s101-dataset";

/**
 * A build settles on its S-101 cells once: each read while it holds still, the newest copy by
 * the bytes read, the box recorded with that read, and the build handed over only while none
 * of the copies changed since; otherwise it is built again.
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-s101-settle-"));
  mockDatasets.clear();
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function cell(rel: string, edition: string, x = 10): string {
  const b = new DatasetBuilder("101FR00ABCDEF", edition).meta([x, 50, x + 0.1, 50.1]);
  b.feature("DepthArea", { depthRangeMinimumValue: "2", depthRangeMaximumValue: "5" }, [
    b.surface(square(x, 50, 0.01))
  ]);
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = `${rel} ${edition}`;
  fs.writeFileSync(file, key);
  mockDatasets.set(key, b.ds);
  return file;
}

it("reads a cell again while it is being replaced, and gives up on one that never settles", () => {
  const file = cell("101FR00ABCDEF.000", "1.0");
  const stamps = ["before", "during", "after", "after"];
  const next = (): string => stamps.shift() ?? "after";
  jest.spyOn(encWasm, "filesStamp").mockImplementation(next);
  jest.spyOn(encWasm, "encStamp").mockImplementation(next);
  expect(captureS101(file).files).toBe("after");
  let n = 0;
  jest.spyOn(encWasm, "encStamp").mockImplementation(() => String(n++));
  expect(() => captureS101(file)).toThrow(InputsChanged);
});

it("stamps the very files it read, though an update came and went meanwhile", () => {
  const file = cell("101FR00ABCDEF.000", "1.0");
  fs.writeFileSync(file.replace(/\.000$/, ".001"), "an update");
  const real = fs.readdirSync;
  let listings = 0;
  jest.spyOn(fs, "readdirSync").mockImplementation(((d: fs.PathLike) => {
    listings++;
    const names = (real as (d: fs.PathLike) => string[])(d);
    return listings === 2 ? names : names.filter((f) => !f.endsWith(".001"));
  }) as never);
  const capture = captureS101(file);
  expect(capture.bytes).toHaveLength(1);
  expect(capture.files).toBe(encWasm.encStamp(file));
});

it("settles on the newest copy by what it read, and records the box with that read", () => {
  const store = cell("store/101FR00ABCDEF.000", "1.0");
  const offered = cell("offer/101FR00ABCDEF.000", "2.0");
  const box = { bbox: [10, 50, 10.1, 50.1] as [number, number, number, number] };
  const settled = settleS101({
    dirs: [store],
    rivals: [offered],
    box: { ...box, sources: ["101FR00ABCDEF files planned", "FI1WFS01 edition 1 update 0"] }
  });
  expect(settled.job.dirs).toEqual([offered]);
  expect(settled.job.box?.sources).toEqual([
    "101FR00ABCDEF files " + encWasm.encStamp(offered),
    "FI1WFS01 edition 1 update 0"
  ]);
  expect([...settled.captures.keys()]).toEqual([offered]);
  expect([...settled.stamps.keys()].sort()).toEqual([offered, store].sort());
});

it("knows when a copy it read, chosen or not, changed or went since", () => {
  const store = cell("store/101FR00ABCDEF.000", "2.0");
  const offered = cell("offer/101FR00ABCDEF.000", "1.0");
  const settled = settleS101({ dirs: [store], rivals: [offered] });
  expect(() => checkSettled(settled)).not.toThrow();
  fs.utimesSync(offered, new Date(0), new Date(0));
  expect(() => checkSettled(settled)).toThrow(InputsChanged);
  fs.rmSync(offered);
  expect(() => checkSettled(settled)).toThrow(InputsChanged);
});

describe("a build whose S-101 cells changed before it was done", () => {
  const job = (): Parameters<typeof runBuild>[0] => ({
    dirs: [cell("101FR00ABCDEF.000", "1.0")],
    leafZoom: 14,
    threads: 1,
    indexDir: path.join(dir, "index")
  });

  it("is built again", async () => {
    const check = jest.spyOn(buildInputs, "checkSettled").mockImplementationOnce(() => {
      throw new InputsChanged("the S-101 cell 101FR00ABCDEF changed during the build");
    });
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const r = await runBuild(job());
    expect(check).toHaveBeenCalledTimes(2);
    expect(r.index.catalogue.cells).toHaveLength(1);
  });

  it("fails once the cells never hold still", async () => {
    jest.spyOn(buildInputs, "checkSettled").mockImplementation(() => {
      throw new InputsChanged("the S-101 cell 101FR00ABCDEF changed during the build");
    });
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(runBuild(job())).rejects.toThrow(InputsChanged);
  });
});

it("hands a refresh build the copies it left out, to rank again as it reads them", () => {
  const store = cell("store/101FR00ABCDEF.000", "1.0");
  const offered = cell("offer/101FR00ABCDEF.000", "2.0");
  const inputs = cellInputs(path.join(dir, "store"), [offered]);
  expect(inputs).toEqual({ store: [store], cells: [offered], rivals: [store] });
  const job = { build: { dirs: [], leafZoom: 14, indexDir: dir }, s101Cells: [offered] };
  const build = refreshBuild(job as never, inputs);
  expect(build).toMatchObject({ dirs: [offered], rivals: [store], offered: [offered] });
});

it("reads a cell again whose update went while it was read", () => {
  const file = cell("101FR00ABCDEF.000", "1.0");
  const real = fs.readFileSync;
  jest
    .spyOn(fs, "readFileSync")
    .mockImplementationOnce(() => {
      throw Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" });
    })
    .mockImplementation(real as never);
  expect(captureS101(file).files).toBe(encWasm.encStamp(file));
});

it("keeps the chosen copy when a rival is gone, and checks the rival stays gone", () => {
  const store = cell("store/101FR00ABCDEF.000", "1.0");
  const offered = cell("offer/101FR00ABCDEF.000", "2.0");
  fs.rmSync(offered);
  const settled = settleS101({ dirs: [store], rivals: [offered] });
  expect(settled.job.dirs).toEqual([store]);
  expect(() => checkSettled(settled)).not.toThrow();
  cell("offer/101FR00ABCDEF.000", "2.0");
  expect(() => checkSettled(settled)).toThrow(InputsChanged);
});

it("reads none of the cells a box leaves out, and still checks them at handoff", () => {
  const near = cell("near/101FR00ABCDEF.000", "1.0");
  const far = cell("far/101FR00FARAWAY.000", "1.0", 20);
  const settled = settleS101({ dirs: [near, far] }, (dirs) => dirs.filter((d) => d !== far));
  expect([...settled.captures.keys()]).toEqual([near]);
  expect(settled.reached).toEqual([near]);
  fs.utimesSync(far, new Date(0), new Date(0));
  expect(() => checkSettled(settled)).toThrow(InputsChanged);
});

it("ranks the older copies in the cells directory again, and one path once", () => {
  const older = cell("store/a/101FR00ABCDEF.000", "1.0");
  const newer = cell("store/b/101FR00ABCDEF.000", "2.0");
  const inputs = cellInputs(path.join(dir, "store"), [newer]);
  expect(inputs).toEqual({ store: [newer], cells: [newer], rivals: [older] });
});

it("ranks a cell whose rival reaches the box though the chosen copy does not", () => {
  const chosen = cell("a/101FR00ABCDEF.000", "1.0", 20);
  const rival = cell("b/101FR00ABCDEF.000", "2.0");
  const settled = settleS101({ dirs: [chosen], rivals: [rival] }, (dirs) =>
    dirs.filter((d) => d === rival)
  );
  expect(settled.job.dirs).toEqual([rival]);
  expect(settled.reached).toEqual([rival]);
});

it("records the box with the stamps of the cells it left out as they were settled", () => {
  const far = cell("101FR00ABCDEF.000", "1.0", 20);
  const box = { bbox: [10, 50, 10.1, 50.1] as [number, number, number, number] };
  const settled = settleS101(
    { dirs: [far], box: { ...box, sources: ["101FR00ABCDEF files planned"] } },
    () => []
  );
  expect(settled.job.box?.sources).toEqual(["101FR00ABCDEF files " + encWasm.encStamp(far)]);
});

describe("a saved index of offered cells, with no cells directory", () => {
  const plan = (file: string, files: string): IndexPlan => {
    const indexDir = path.join(dir, "index");
    const cells = [
      {
        name: "101FR00ABCDEF",
        edition: 2,
        update: 0,
        band: 5,
        source: "Shom",
        files,
        offered: true
      }
    ];
    saveChartIndex(indexDir, { ...fixtureIndex(), catalogue: { version: 1, cells } });
    const cfg = cellsConfig({ cellsDir: path.join(dir, "gone"), indexDir, boxRadiusKm: 0 });
    return planIndex({ ...cfg, s101Cells: [file] }, dir);
  };

  it("is used while the offer holds the cells it was built from", () => {
    const file = cell("offer/101FR00ABCDEF.000", "2.0");
    const p = plan(file, encWasm.encStamp(file));
    expect("load" in p && p.load).toMatchObject({
      built: false,
      indexDir: path.join(dir, "index")
    });
    expect("load" in p && p.load.reason).toBeUndefined();
    expect("load" in p && p.load.index?.catalogue.cells.map((c) => c.name)).toEqual([
      "101FR00ABCDEF"
    ]);
  });

  it("is built again once an offered cell changed", () => {
    const file = cell("offer/101FR00ABCDEF.000", "2.0");
    const p = plan(file, "an older read");
    expect("build" in p && p.build.dirs).toEqual([file]);
  });
});

it("knows which Node can read S-101 cells", () => {
  expect(nodeAtLeast("22.17.1", [22, 18])).toBe(false);
  expect(nodeAtLeast("22.18.0", [22, 18])).toBe(true);
  expect(nodeAtLeast("24.0.0", [22, 18])).toBe(true);
  expect(nodeAtLeast("21.9.0", [22, 18])).toBe(false);
});
