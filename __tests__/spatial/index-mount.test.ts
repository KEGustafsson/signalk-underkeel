import fs from "fs";
import os from "os";
import path from "path";
import { parseConfig } from "../../src/config";
import type { RouteCheckInput, RouteCheckResult } from "../../src/engine/route-check";
import { checkRoute } from "../../src/engine/route-check";
import type { LonLat } from "../../src/foundation/geo";
import { cacheOf } from "../../src/spatial/block-cache";
import type { ChartIndex } from "../../src/spatial/chart-index";
import { loadChartIndex, saveChartIndex } from "../../src/spatial/chart-index";
import { mountedIndex, mountLost, mountOf } from "../../src/spatial/index-mount";
import { adoptIndex, indexParts } from "../../src/spatial/index-parts";
import { pyramidColumns, wholePyramid } from "../../src/spatial/store";
import { fixtureIndex } from "../helpers/fixture-index";

/**
 * A chart index mounted in another thread (`spatial/index-mount.ts`) answers as the index it
 * was made of: the request thread's verdicts are the server's thread's.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const ROUTES: LonLat[][] = [
  [
    [22.004, 60.01],
    [22.03, 60.01]
  ],
  [
    [22.004, 60.0105],
    [22.012, 59.9895],
    [22.03, 59.995]
  ],
  [
    [21.9, 60.2],
    [22.0, 60.1]
  ]
];

function check(index: ChartIndex, coordinates: LonLat[]): RouteCheckResult {
  const input: RouteCheckInput = {
    coordinates,
    departure: NOW,
    speeds: coordinates.slice(1).map(() => 3),
    xteLimit: 30,
    hullBuffer: 2,
    vessel: { draft: 2.1, length: 12, beam: 4, airHeight: 16 },
    dynamics: parseConfig({}).dynamics,
    waterLevel: () => ({ h: 0.1, sigma: 0.05, source: "manual" }),
    highWater: () => ({ h: 0.4, sigma: 0.05, source: "manual" }),
    probability: 0.01
  };
  return checkRoute(index, input, NOW);
}

const RANK = { ok: 0, marginal: 1, unverified: 2, fail: 3 } as const;

/** The mount as another thread receives it. */
const posted = (index: ChartIndex) => structuredClone(mountOf(index));

describe("a mounted index", () => {
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-mount-"));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("of an index built in memory holds the same nodes, hazards and rules", () => {
    const index = fixtureIndex();
    const mount = posted(index);
    expect("cols" in mount.pyramid).toBe(true);
    const copy = mountedIndex(mount);
    expect(pyramidColumns(copy.pyramid)).toEqual(pyramidColumns(index.pyramid));
    expect(copy.pyramid.cellCount).toBe(index.catalogue.cells.length);
    expect(copy.hazards.body).toEqual(index.hazards.body);
    expect(copy.rules.features()).toEqual(index.rules.features());
    for (const route of ROUTES) {
      expect(check(copy, route)).toEqual(check(index, route));
    }
  });

  test("of an index adopted from a build shares the build's columns, not a copy made of them", () => {
    const built = fixtureIndex();
    const whole = { ...built, pyramid: wholePyramid(built.pyramid) };
    const adopted = adoptIndex(
      indexParts({ ...whole, cols: pyramidColumns(whole.pyramid), roots: [] } as never)
    );
    const mount = mountOf(adopted);
    expect("cols" in mount.pyramid && mount.pyramid.cols.dMin).toBe(adopted.pyramid.dMin);
    const copy = mountedIndex(structuredClone(mount));
    for (const route of ROUTES) {
      expect(check(copy, route)).toEqual(check(built, route));
    }
  });

  test("of an index read from its files is opened from the same file, with blocks of its own", () => {
    saveChartIndex(path.join(dir, "a"), fixtureIndex());
    const index = loadChartIndex(path.join(dir, "a"));
    expect(cacheOf(index.pyramid)).toBeDefined();
    const mount = posted(index);
    expect("file" in mount.pyramid && mount.pyramid.file.file).toBe(
      path.join(dir, "a", "pyramid.bin")
    );
    const copy = mountedIndex(mount, { budgetBytes: 32 * 2 ** 20, syncBytes: Infinity });
    expect(cacheOf(copy.pyramid)).not.toBe(cacheOf(index.pyramid));
    for (const route of ROUTES) {
      expect(check(copy, route)).toEqual(check(fixtureIndex(), route));
    }
  });

  test("is refused once the file was replaced, and one mounted before reads nothing safer", () => {
    const at = path.join(dir, "b");
    saveChartIndex(at, fixtureIndex());
    const index = loadChartIndex(at);
    const mount = posted(index);
    const early = mountedIndex(mount, { budgetBytes: 32 * 2 ** 20, syncBytes: Infinity });
    // A rebuild: a new file of other bytes under the same name.
    const file = path.join(at, "pyramid.bin");
    const bytes = fs.readFileSync(file);
    fs.rmSync(file);
    fs.writeFileSync(file, Buffer.concat([bytes, Buffer.alloc(8)]));
    expect(() => mountedIndex(mount)).toThrow(/replaced/);
    expect(check(fixtureIndex(), ROUTES[0] as LonLat[]).legs[0]?.status).toBe("ok");
    // Not lost until a block of it was asked for and refused.
    expect(mountLost(early)).toBe(false);
    const worse: unknown[] = [];
    for (const route of ROUTES) {
      const now = check(early, route).legs;
      const was = check(fixtureIndex(), route).legs;
      now.forEach((leg, i) => {
        if (RANK[leg.status] < RANK[(was[i] as typeof leg).status]) {
          worse.push({ route, i, now: leg.status, was: was[i]?.status });
        }
      });
      // Its blocks are not to be had: no leg over them is verified.
      expect(now.every((leg) => leg.status !== "ok")).toBe(true);
    }
    expect(worse).toEqual([]);
    expect(mountLost(early)).toBe(true);
    // An index held in memory has no file to lose.
    expect(mountLost(fixtureIndex())).toBe(false);
  });

  test("a block refused while the file was away stays lost when the file is put back", () => {
    const at = path.join(dir, "c");
    saveChartIndex(at, fixtureIndex());
    const index = loadChartIndex(at);
    const cache = { budgetBytes: 32 * 2 ** 20, syncBytes: Infinity };
    const mounted = mountedIndex(posted(index), cache);
    const file = path.join(at, "pyramid.bin");
    // A commit between its two renames, read by the other thread, then undone.
    fs.renameSync(file, `${file}.away`);
    expect(check(mounted, ROUTES[0] as LonLat[]).legs.every((leg) => leg.status !== "ok")).toBe(
      true
    );
    fs.renameSync(`${file}.away`, file);
    // The file at the path is the one mounted again, and the block stays refused all the same.
    expect(check(mounted, ROUTES[0] as LonLat[]).legs.every((leg) => leg.status !== "ok")).toBe(
      true
    );
    expect(mountLost(mounted)).toBe(true);
    // Mounted again, it reads the file.
    const again = mountedIndex(posted(index), cache);
    expect(check(again, ROUTES[0] as LonLat[])).toEqual(
      check(fixtureIndex(), ROUTES[0] as LonLat[])
    );
    expect(mountLost(again)).toBe(false);
  });
});
