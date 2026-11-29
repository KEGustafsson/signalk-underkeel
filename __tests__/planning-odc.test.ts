import fs from "fs";
import os from "os";
import path from "path";
import type { OdcTiles } from "../src/charts-provider-tiles";
import type { Bbox } from "../src/ingest/wfs";
import { writeStagedTile } from "../src/ingest/odc";
import type { PlanningBoxDeps } from "../src/planning-box";
import { PlanningBoxes } from "../src/planning-box";
import { holdInputsOf, readHold, restorable } from "../src/planning-restore";
import { runBuild } from "../src/spatial/build-worker";
import { commitChartIndex, loadChartIndex } from "../src/spatial/chart-index";
import type { IndexBuilder, WfsRefresher } from "../src/wfs-service";
import type { WfsJob } from "../src/wfs-worker";
import { inThreadRefresher } from "../src/wfs-service";
import { CELLS, prepareFixtureIndex, ROCK } from "./helpers/fixture-index";
import { encodeTile } from "./helpers/mvt-encode";
import { fakeClock } from "./helpers/plugin-harness";

/**
 * A planning box with Open Data Charts on (`planning-build.ts`): the tiles of the box are read
 * and built into its index as for the chart box, and the charts it was built from are part of
 * what makes its saved index current.
 */

beforeAll(prepareFixtureIndex);

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-planning-odc-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const NOW = Date.parse("2026-10-18T07:00:00Z");
const NEVER = new AbortController().signal;
const REGION: Bbox = [ROCK[0] - 0.02, ROCK[1] - 0.01, ROCK[0] + 0.02, ROCK[1] + 0.01];

/** The z15 tile that holds the rock. */
function rockTile(): { z: number; x: number; y: number } {
  const n = 2 ** 15;
  const lat = (ROCK[1] * Math.PI) / 180;
  const x = Math.floor(((ROCK[0] + 180) / 360) * n);
  const y = Math.floor(((1 - Math.log(Math.tan(lat) + 1 / Math.cos(lat)) / Math.PI) / 2) * n);
  return { z: 15, x, y };
}

/** Charts Provider's Open Data Charts as a planning box sees them: one sounding by the rock. */
function fakeOdc() {
  const odc = { key: "odc-a 9/280/150" as string | null | undefined, fail: false };
  const staged: Bbox[] = [];
  const tiles: OdcTiles = {
    key: () => odc.key,
    stage: (bbox, file) => {
      staged.push(bbox);
      if (odc.fail) {
        return Promise.reject(new Error("tile store busy"));
      }
      const tile = rockTile();
      const data = encodeTile(tile, {
        SOUNDG: [{ point: [[ROCK[0], ROCK[1]]], properties: { DEPTH: 8 } }]
      });
      const fd = fs.openSync(file, "w");
      writeStagedTile(fd, { ...tile, data });
      fs.closeSync(fd);
      return Promise.resolve(1);
    }
  };
  return { odc, tiles, staged };
}

const inProcess: IndexBuilder = async (job) => {
  const r = await runBuild({ ...job, threads: 1 });
  commitChartIndex(job.indexDir, r.staging);
  return loadChartIndex(job.indexDir);
};

/** Builds on this thread, keeping each job and whether its staged tiles were there to read. */
function recording() {
  const jobs: { job: WfsJob; tilesThere: boolean; read?: number }[] = [];
  const real = inThreadRefresher(() => Promise.reject(new Error("no WFS")), inProcess);
  const refresh: WfsRefresher = async (job, signal, progress) => {
    const seen: (typeof jobs)[number] = {
      job,
      tilesThere: job.odc !== undefined && fs.existsSync(job.odc.tiles)
    };
    jobs.push(seen);
    const built = await real(job, signal, progress);
    seen.read = built.odc?.tiles;
    return built;
  };
  return { refresh, jobs };
}

function deps(refresh: WfsRefresher, tiles: OdcTiles): PlanningBoxDeps {
  return {
    dir: path.join(dir, "planning-box"),
    indexDir: path.join(dir, "planning-index"),
    job: () => ({
      config: { radiusKm: 10 },
      cellsDir: CELLS,
      index: () => undefined,
      leafZoom: 16
    }),
    odc: { tiles, catzoc: 4 },
    refresh,
    maxKm2: 400,
    boxBusy: () => false,
    clock: fakeClock(NOW)
  };
}

function savedHold(d: PlanningBoxDeps) {
  return restorable(holdInputsOf(d), NOW);
}

describe("a planning box with Open Data Charts", () => {
  test("is built from the charts of its box, and its index is saved to be read back", async () => {
    const { tiles, staged } = fakeOdc();
    const { refresh, jobs } = recording();
    const d = deps(refresh, tiles);
    const r = await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(r.ok).toBe(true);
    const held = r.ok ? r.held : undefined;
    expect(staged).toEqual([held?.bbox]);
    expect(jobs).toHaveLength(1);
    const { job, tilesThere, read } = jobs[0] ?? {};
    expect(job?.odc).toMatchObject({ bbox: held?.bbox, catzoc: 4 });
    expect(read).toBe(1);
    expect(job?.lowPriority).toBe(true);
    expect(tilesThere).toBe(true);
    // The staged tiles are removed once the build has read them.
    expect(fs.existsSync(job?.odc?.tiles ?? "")).toBe(false);
    expect(savedHold(d)).toBeDefined();
  });

  test("is not read back once the charts of its box change", async () => {
    const { odc, tiles } = fakeOdc();
    const d = deps(recording().refresh, tiles);
    await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(savedHold(d)).toBeDefined();
    odc.key = "odc-a 9/280/150 updated";
    expect(savedHold(d)).toBeUndefined();
  });

  test("is not saved as current when its charts change while it is built", async () => {
    const { odc, tiles } = fakeOdc();
    const { refresh: real } = recording();
    const refresh: WfsRefresher = async (job, signal, progress) => {
      const built = await real(job, signal, progress);
      odc.key = "odc-a 9/280/150 updated";
      return built;
    };
    const d = deps(refresh, tiles);
    const r = await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(r.ok).toBe(true);
    expect(readHold(d.indexDir)).toBeUndefined();
  });

  test("built without the charts when they cannot be read, it is not saved as current", async () => {
    const { odc, tiles } = fakeOdc();
    odc.fail = true;
    const { refresh, jobs } = recording();
    const d = deps(refresh, tiles);
    const r = await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(r.ok).toBe(true);
    expect(jobs[0]?.job.odc).toBeUndefined();
    expect(readHold(d.indexDir)).toBeUndefined();
  });

  test("is not saved while the charts of its box are not known", async () => {
    const { odc, tiles } = fakeOdc();
    odc.key = undefined;
    const d = deps(recording().refresh, tiles);
    const r = await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(r.ok).toBe(true);
    expect(readHold(d.indexDir)).toBeUndefined();
  });

  test("without charts in its box, it is built and saved as before", async () => {
    const { odc, tiles, staged } = fakeOdc();
    odc.key = null;
    const { refresh, jobs } = recording();
    const d = deps(refresh, tiles);
    await new PlanningBoxes(d).prepare(REGION, NEVER);
    expect(staged).toEqual([]);
    expect(jobs[0]?.job.odc).toBeUndefined();
    expect(savedHold(d)).toBeDefined();
  });
});
