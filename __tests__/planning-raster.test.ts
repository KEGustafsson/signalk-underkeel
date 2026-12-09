import fc from "fast-check";
import { parseConfig } from "../src/config";
import type { RouteCheckInput } from "../src/engine/route-check";
import { footprintStatus } from "../src/engine/route-check";
import { QUERY_WORK } from "../src/engine/work";
import type { LonLat } from "../src/foundation/geo";
import { fromMercator, tileAt, tileKey, tileRect, toMercator } from "../src/foundation/geo";
import type { RuleFeature } from "../src/ingest/rule-features";
import { hullBuffer } from "../src/model/vessel";
import { sigmaExtra, thresholdDepth } from "../src/model/uncertainty";
import { vesselTerms } from "../src/model/vessel";
import type { PlanningApiV1, Session } from "../src/planning-api";
import { FEATURES, planningApi } from "../src/planning-api";
import type { Raster } from "../src/planning-raster";
import { MAX_RASTER_CELLS, RASTER, RASTER_STATUS, sessionRaster } from "../src/planning-raster";
import * as rasterKept from "../src/planning-raster-kept";
import type { RouteServiceDeps } from "../src/route-service";
import { RequestQueue } from "../src/route-service";
import type { CellInfo } from "../src/ingest/cells";
import type { ChartIndex } from "../src/spatial/chart-index";
import { countedCells } from "../src/spatial/chart-index";
import { HazardIndex } from "../src/spatial/hazards";
import { buildPyramid } from "../src/spatial/pyramid-build";
import { FLAGS, flagNames } from "../src/spatial/node-store";
import { footprintGeom, minDepthOver } from "../src/spatial/pyramid";
import { RuleIndex } from "../src/spatial/rules";
import type { CacheOptions } from "../src/spatial/block-cache";
import type { BlockReader } from "../src/spatial/block-reader";
import { cacheOf } from "../src/spatial/block-cache";
import { deserializePyramid, pyramidFromBuffer, serializePyramid } from "../src/spatial/store";
import { BANK, fixtureIndex, ROCK } from "./helpers/fixture-index";
import type { Box } from "./helpers/synthetic";
import { area, basin, coverage, land, point, quality } from "./helpers/synthetic";

/**
 * The planning session's raster (`planning-raster.ts`): each cell scored as a footprint that is
 * the cell alone, and what a planner may conclude of a leg from the cells near it.
 */

const NOW = Date.parse("2026-10-18T07:00:00Z");
const HOUR = 3_600_000;
const WINDOW = { start: NOW, end: NOW + HOUR };
const VESSEL = { draft: 3.6, length: 12, beam: 4 };
const DYNAMICS = parseConfig({}).dynamics;

function input(over: Partial<RouteCheckInput> = {}): RouteCheckInput {
  return {
    coordinates: [],
    departure: NOW,
    speeds: [3],
    xteLimit: 30,
    hullBuffer: hullBuffer(VESSEL),
    vessel: VESSEL,
    dynamics: DYNAMICS,
    waterLevel: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
    highWater: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
    probability: 0.01,
    ...over
  };
}

/** The block of `side` cells a side centred on `p`, at the index's raster zoom. */
function blockAt(index: ChartIndex, p: LonLat, side: number) {
  const z = index.pyramid.leafZoom;
  const [mx, my] = toMercator(p[0], p[1]);
  const t = tileAt(z, mx, my);
  return { x0: t.x - side / 2, y0: t.y - side / 2, cols: side, rows: side };
}

/**
 * The raster `paint` gets, and whether it was served from the blocks kept for the index
 * (`keptRaster` answered it) rather than painted. Its work does not tell: a kept block states
 * the work its painting did.
 */
function read(paint: () => Raster): { r: Raster; kept: boolean } {
  const spy = jest.spyOn(rasterKept, "keptRaster");
  try {
    const r = paint();
    return { r, kept: spy.mock.results.some((x) => x.type === "return" && x.value !== undefined) };
  } finally {
    spy.mockRestore();
  }
}

const statusOf = (r: Raster, k: number): string =>
  RASTER_STATUS[(r.cells[k] as number) & RASTER.STATUS] as string;

/** The cell's rectangle drawn in from its edges, so no other tile touches it. */
function inner(z: number, x: number, y: number): LonLat[] {
  const t = tileRect(z, x, y);
  const m = (t.maxX - t.minX) * 0.2;
  return [
    fromMercator(t.minX + m, t.minY + m),
    fromMercator(t.maxX - m, t.minY + m),
    fromMercator(t.maxX - m, t.maxY - m),
    fromMercator(t.minX + m, t.maxY - m)
  ];
}

describe("sessionRaster", () => {
  const index = fixtureIndex();
  const z = index.pyramid.leafZoom;

  const FALLBACK = { h: 0, sigma: 0.3, source: "fallback", degraded: "no forecast" };
  const atFallback = (): RouteCheckInput =>
    input({ waterLevel: () => FALLBACK, highWater: () => FALLBACK });

  test.each([
    ["a known level", input, false],
    [
      "a fallback level, where a cell it clears is unverified and every cell says so",
      atFallback,
      true
    ]
  ])("each cell is scored as the walk scores the cell alone, at %s", (_name, made, fallback) => {
    const i = made();
    const wl = i.waterLevel(NOW, NOW + HOUR, []);
    const terms = vesselTerms(i.vessel, {}, i.dynamics);
    const risk = { threshold: thresholdDepth(terms, wl), sigmaExtra: sigmaExtra(terms, wl) };
    const wrong: unknown[] = [];
    const seen = new Set<string>();
    for (const centre of [ROCK, BANK, [22.004, 60.01] as LonLat]) {
      const b = blockAt(index, centre, 48);
      const r = sessionRaster(index, i, WINDOW, b);
      for (let k = 0; k < r.cells.length; k += 5) {
        const [x, y] = [b.x0 + (k % b.cols), b.y0 + Math.floor(k / b.cols)];
        // Read down to the cell itself: a walk that stops at a coarser tile answers for all of it.
        const d = minDepthOver(index.pyramid, footprintGeom(inner(z, x, y)), {
          risk,
          clearAbove: Infinity
        });
        const land = d.coveredDMin === -Infinity;
        const charted = d.coveredDMin === Infinity || land ? null : d.coveredDMin;
        // As `verdictStatus` reads a fallback level: what it clears is not verified.
        const status = footprintStatus(d.maxRisk, charted, d.flags, land, i.probability);
        const want = {
          status: fallback && status === "ok" ? "unverified" : status,
          risky: Math.round(d.maxRisk * 10000) / 10000 >= i.probability,
          flags: [
            ...flagNames(d.flags),
            ...(land ? ["LAND"] : []),
            ...(fallback ? ["WATER_LEVEL_FALLBACK"] : [])
          ].sort()
        };
        const got = {
          status: statusOf(r, k),
          risky: ((r.cells[k] as number) & RASTER.RISKY) !== 0,
          flags: [...(r.flagSets[r.flags[k] as number] as string[])].sort()
        };
        seen.add(got.status);
        if (JSON.stringify(got) !== JSON.stringify(want)) {
          wrong.push({ x, y, got, want });
        }
      }
    }
    expect(wrong.slice(0, 3)).toEqual([]);
    // The fixture's water, shoals and uncharted ground are all among the cells compared.
    expect([...seen]).toEqual(
      expect.arrayContaining(fallback ? ["fail", "unverified"] : ["fail", "ok", "unverified"])
    );
    expect(seen.has("ok")).toBe(!fallback);
  });

  test("a cell is stuck when the window's highest water does not bring its P under the probability", () => {
    const b = blockAt(index, BANK, 64);
    const stuckAt = (h: number | undefined): number => {
      const r = sessionRaster(
        index,
        input({
          ...(h === undefined
            ? { highWater: undefined }
            : { highWater: () => ({ h, sigma: 0.3, source: "t" }) })
        }),
        WINDOW,
        b
      );
      let n = 0;
      for (let k = 0; k < r.cells.length; k++) {
        const c = r.cells[k] as number;
        n += c & RASTER.STUCK ? 1 : 0;
      }
      return n;
    };
    const same = stuckAt(0);
    const higher = stuckAt(6);
    const unknown = stuckAt(undefined);
    // Six metres more water opens the bank's shoals; land and uncharted ground stay stuck.
    expect(higher).toBeLessThan(same);
    expect(higher).toBeGreaterThan(0);
    // With no highest water known, only land and uncharted ground are stuck.
    expect(unknown).toBeLessThanOrEqual(higher);
  });

  test("stuck cells are those no cell passes at: none is ok", () => {
    const r = sessionRaster(index, input(), WINDOW, blockAt(index, BANK, 64));
    const okAndStuck = Array.from(r.cells).filter(
      (c) => (c & RASTER.STUCK) !== 0 && RASTER_STATUS[c & RASTER.STATUS] === "ok"
    );
    expect(okAndStuck).toEqual([]);
  });

  test("at a fallback level the shoals the level leaves closed are stuck, as at a known one", () => {
    const b = blockAt(index, BANK, 64);
    const stuck = (i: RouteCheckInput): number =>
      Array.from(sessionRaster(index, i, WINDOW, b).cells).filter((c) => c & RASTER.STUCK).length;
    // The verdicts of a session at a fallback read no level above it.
    expect(stuck(atFallback())).toBe(stuck(input()));
    // A highest water that is a fallback beside a known lowest bounds nothing.
    const highUnknown = input({ highWater: () => FALLBACK });
    expect(stuck(highUnknown)).toBe(stuck(input({ highWater: undefined })));
    expect(stuck(highUnknown)).toBeLessThan(stuck(input()));
  });

  test("a rule object and a living-chart sounding ask the exact check; a fallback level does not", () => {
    const b = blockAt(index, ROCK, 32);
    const asks = (r: Raster): number => Array.from(r.cells).filter((c) => c & RASTER.ASK).length;
    expect(asks(sessionRaster(index, input(), WINDOW, b))).toBe(0);
    expect(asks(sessionRaster(index, atFallback(), WINDOW, b))).toBe(0);
    // A bridge across the block, and a navigation line, which no verdict reads.
    const line = (objectClass: RuleFeature["objectClass"]): RuleFeature => ({
      objectClass,
      geom: {
        type: "line",
        coords: [toMercator(ROCK[0] - 0.01, ROCK[1]), toMercator(ROCK[0] + 0.01, ROCK[1])]
      },
      cellRef: 0
    });
    const bridged = { ...index, rules: new RuleIndex([line("BRIDGE")]) };
    const n = asks(sessionRaster(bridged, input(), WINDOW, b));
    // The cells the bridge's box meets: a row of them, not the block.
    expect(n).toBeGreaterThan(8);
    expect(n).toBeLessThanOrEqual(2 * b.cols);
    // At a fallback level too: the bridge is the exact check's.
    expect(asks(sessionRaster(bridged, atFallback(), WINDOW, b))).toBe(n);
    const lined = { ...index, rules: new RuleIndex([line("NAVLNE")]) };
    expect(asks(sessionRaster(lined, input(), WINDOW, b))).toBe(0);
    // A sounding of the boat's own under the rock's tile.
    const store = index.pyramid;
    const [mx, my] = toMercator(ROCK[0], ROCK[1]);
    const t = tileAt(store.adjustZoom, mx, my);
    const key = tileKey(store.adjustZoom, t.x, t.y);
    store.adjustments.set(key, {
      dMin: 2,
      sigmaD: 0.3,
      sigmaP: 3,
      flags: FLAGS.LIVECHART_ADJUSTED,
      cellRef: 0
    });
    try {
      expect(asks(sessionRaster(index, input(), WINDOW, b))).toBeGreaterThan(0);
    } finally {
      store.adjustments.delete(key);
    }
    expect(asks(sessionRaster(index, input(), WINDOW, b))).toBe(0);
  });

  test("a block painted is kept: asked again it is the same raster, stating its painting's work", () => {
    const b = blockAt(index, [22.03, 60.012], 64);
    const fresh = { ...index };
    const first = read(() => sessionRaster(fresh, input(), WINDOW, b));
    expect(first.kept).toBe(false);
    expect(first.r.work).toBeGreaterThan(QUERY_WORK);
    const again = read(() => sessionRaster(fresh, input(), WINDOW, b));
    expect(again.kept).toBe(true);
    expect(again.r.cells).toBe(first.r.cells);
    expect(again.r.work).toBe(first.r.work);
    // Another draft is another raster.
    const deeper = read(() =>
      sessionRaster(fresh, input({ vessel: { ...VESSEL, draft: 1 } }), WINDOW, b)
    );
    expect(deeper.kept).toBe(false);
    expect(deeper.r.cells).not.toBe(first.r.cells);
  });

  test("a scope is charged a block's painting once, on each index, kept or not", () => {
    const b = blockAt(index, [22.03, 60.012], 64);
    const fresh = { ...index };
    const plan = {};
    const painted = sessionRaster(fresh, input(), WINDOW, b, plan).work;
    expect(painted).toBeGreaterThan(QUERY_WORK);
    // Read again in the scope: a query's fixed work.
    expect(sessionRaster(fresh, input(), WINDOW, b, plan).work).toBe(QUERY_WORK);
    // Another scope, the block kept: its painting's work, as if nothing had read it.
    expect(sessionRaster(fresh, input(), WINDOW, b, {}).work).toBe(painted);
    // The scope on another index: painted there.
    expect(sessionRaster({ ...index }, input(), WINDOW, b, plan).work).toBe(painted);
    // Another scoring is another block.
    const deeper = input({ vessel: { ...VESSEL, draft: 1 } });
    expect(sessionRaster(fresh, deeper, WINDOW, b, plan).work).toBeGreaterThan(QUERY_WORK);
  });

  test("the largest blocks are kept to 32 MiB an index, the least lately read dropped first", () => {
    const fresh = { ...index };
    // Off the charts, each a single fill: 1024 cells a side, 2 MiB with its flags.
    const block = (k: number) => ({ x0: k * 1024, y0: 0, cols: 1024, rows: 1024 });
    const kept = (k: number) => read(() => sessionRaster(fresh, input(), WINDOW, block(k))).kept;
    for (let k = 0; k < 16; k++) {
      expect(kept(k)).toBe(false);
    }
    expect(kept(0)).toBe(true);
    kept(16);
    expect(kept(0)).toBe(true);
    expect(kept(1)).toBe(false);
  });

  test("a block that is empty, too large or off the tile grid is refused", () => {
    const ask = (x0: number, y0: number, cols: number, rows: number) => () =>
      sessionRaster(index, input(), WINDOW, { x0, y0, cols, rows });
    expect(ask(0, 0, 0, 4)).toThrow(RangeError);
    expect(ask(0, 0, 1.5, 4)).toThrow(RangeError);
    expect(ask(0, 0, MAX_RASTER_CELLS, 2)).toThrow(RangeError);
    expect(ask(-1, 0, 4, 4)).toThrow(RangeError);
    expect(ask(2 ** z - 2, 0, 4, 4)).toThrow(RangeError);
    expect(ask(0, 0, 4, 4)).not.toThrow();
  });
});

describe("a raster kept and the living chart's soundings", () => {
  const base = fixtureIndex();
  const store = base.pyramid;
  const SIDE = 12;
  const b = blockAt(base, ROCK, SIDE);
  const sounding = { dMin: 2, sigmaD: 0.3, sigmaP: 3, flags: FLAGS.LIVECHART_ADJUSTED, cellRef: 0 };
  // At zoom 18 a living-chart cell is a raster cell.
  const keyAt = (dx: number, dy: number): number => tileKey(store.adjustZoom, b.x0 + dx, b.y0 + dy);
  const same = (a: Raster, c: Raster): boolean =>
    Buffer.from(a.cells).equals(Buffer.from(c.cells)) &&
    Buffer.from(a.flags).equals(Buffer.from(c.flags)) &&
    JSON.stringify(a.flagSets) === JSON.stringify(c.flagSets);

  afterEach(() => store.adjustments.clear());

  test("a kept block serves while the soundings that meet it stay; one meeting it paints it again", () => {
    expect(store.adjustZoom).toBe(store.leafZoom);
    const kept = { ...base };
    const first = sessionRaster(kept, input(), WINDOW, b);
    // Two cells off the block: it does not meet it.
    store.adjustments.set(keyAt(-2, 3), sounding);
    const off = read(() => sessionRaster(kept, input(), WINDOW, b));
    expect(off.kept).toBe(true);
    expect(off.r.cells).toBe(first.cells);
    // The cell beside it meets it at the edge: those cells ask the exact check.
    store.adjustments.set(keyAt(-1, 3), sounding);
    const { r: edge, kept: edgeKept } = read(() => sessionRaster(kept, input(), WINDOW, b));
    expect(edgeKept).toBe(false);
    expect(same(edge, sessionRaster({ ...base }, input(), WINDOW, b))).toBe(true);
    expect(same(edge, first)).toBe(false);
    // Another value at a cell it met: still where it was.
    store.adjustments.set(keyAt(-1, 3), { ...sounding, dMin: 1 });
    expect(sessionRaster(kept, input(), WINDOW, b).cells).toBe(edge.cells);
    // Cleared, the map logs nothing from before: the cells that meet it are compared whole.
    store.adjustments.clear();
    const { r: cleared, kept: clearedKept } = read(() => sessionRaster(kept, input(), WINDOW, b));
    expect(clearedKept).toBe(false);
    expect(same(cleared, first)).toBe(true);
    store.adjustments.set(keyAt(-2, 3), sounding);
    store.adjustments.clear();
    expect(sessionRaster(kept, input(), WINDOW, b).cells).toBe(cleared.cells);
    // As many meet it as before, but others.
    store.adjustments.set(keyAt(-1, 3), sounding);
    const one = sessionRaster(kept, input(), WINDOW, b);
    store.adjustments.clear();
    store.adjustments.set(keyAt(SIDE, 8), sounding);
    const { r: other, kept: otherKept } = read(() => sessionRaster(kept, input(), WINDOW, b));
    expect(otherKept).toBe(false);
    expect(same(other, one)).toBe(false);
  });

  type Change = (
    | { t: "set"; dx: number; dy: number; d: number }
    | { t: "delete"; dx: number; dy: number }
    | { t: "clear" }
  ) & { look: boolean };
  // Cells in and around the block, two deep beyond each edge.
  const near = fc.integer({ min: -2, max: SIDE + 1 });
  const look = fc.boolean();
  const change: fc.Arbitrary<Change> = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.record({
        t: fc.constant("set" as const),
        dx: near,
        dy: near,
        d: fc.nat(4),
        look
      })
    },
    {
      weight: 4,
      arbitrary: fc.record({ t: fc.constant("delete" as const), dx: near, dy: near, look })
    },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("clear" as const), look }) }
  );

  test("the raster served is the one painted afresh, however the soundings change (property)", () => {
    let served = 0;
    fc.assert(
      fc.property(fc.array(change, { minLength: 1, maxLength: 12 }), (changes) => {
        // Each sequence from no soundings and nothing kept: a new index object keeps none.
        store.adjustments.clear();
        const kept = { ...base };
        for (const c of changes) {
          if (c.t === "set") {
            store.adjustments.set(keyAt(c.dx, c.dy), { ...sounding, dMin: c.d });
          } else if (c.t === "delete") {
            store.adjustments.delete(keyAt(c.dx, c.dy));
          } else {
            store.adjustments.clear();
          }
          // Asked after some changes only, so a clear and the writes after it are read at once.
          if (c.look || c === changes[changes.length - 1]) {
            const { r: got, kept: wasKept } = read(() => sessionRaster(kept, input(), WINDOW, b));
            served += wasKept ? 1 : 0;
            if (!same(got, sessionRaster({ ...base }, input(), WINDOW, b))) {
              return false;
            }
          }
        }
        return true;
      }),
      { numRuns: 100 }
    );
    // Kept blocks were served, not only painted.
    expect(served).toBeGreaterThan(50);
  });
});

describe("a raster kept and the depth blocks loaded", () => {
  const base = fixtureIndex();
  const FILE = serializePyramid(base.pyramid, { residentZoom: 15, blockZoom: 13 });
  const whole = deserializePyramid(FILE);
  const SPOTS: LonLat[] = [ROCK, BANK, [22.03, 60.012], [22.005, 60.0]];
  const DRAFTS = [3.6, 1];
  const UNVERIFIED = RASTER_STATUS.indexOf("unverified");

  /** The fixture read block by block from a copy of its file, as `opts` says. */
  function blocked(opts: CacheOptions) {
    const file = Buffer.from(FILE);
    const pyramid = pyramidFromBuffer(file, opts);
    const cache = cacheOf(pyramid);
    if (!cache) {
      throw new Error("no cache");
    }
    return { index: { ...base, pyramid }, cache, file };
  }

  const at = (draft: number): RouteCheckInput => input({ vessel: { ...VESSEL, draft } });
  const spot = (k: number, side = 64) => blockAt(base, SPOTS[k] as LonLat, side);

  /** The raster with every depth block loaded, painted anew: a new index object keeps none. */
  const loaded = (k: number, draft = 3.6, side = 64): Raster =>
    sessionRaster({ ...base, pyramid: whole }, at(draft), WINDOW, spot(k, side));

  const flagsOf = (r: Raster, k: number): string =>
    (r.flagSets[r.flags[k] as number] as string[]).join(",");

  /** Cells of `r` that differ from `ref`'s; with `standIns`, a stand-in's fill does not count. */
  function differing(r: Raster, ref: Raster, standIns: boolean): number {
    let n = r.reach === ref.reach && r.cells.length === ref.cells.length ? 0 : 1;
    for (let k = 0; k < ref.cells.length; k++) {
      const c = r.cells[k] as number;
      const same = c === ref.cells[k] && flagsOf(r, k) === flagsOf(ref, k);
      const standIn = (c & RASTER.ASK) !== 0 && (c & RASTER.STATUS) === UNVERIFIED;
      n += same || (standIns && standIn) ? 0 : 1;
    }
    return n;
  }

  test("a block kept is read again after the depth blocks it was painted from were dropped", () => {
    // As the request thread reads: every block on the spot. 1 byte holds none past the turn.
    const { index, cache } = blocked({ budgetBytes: 1, syncBytes: Infinity });
    const first = sessionRaster(index, at(3.6), WINDOW, spot(0));
    expect(cache.count).toBeGreaterThan(0);
    const revision = index.pyramid.loadRevision;
    cache.trim();
    expect(cache.count).toBe(0);
    expect(index.pyramid.loadRevision).toBeGreaterThan(revision);
    const { r: again, kept } = read(() => sessionRaster(index, at(3.6), WINDOW, spot(0)));
    expect(kept).toBe(true);
    expect(again.cells).toBe(first.cells);
    // No block was read for it, and it is the raster of the loaded blocks.
    expect(cache.count).toBe(0);
    expect(index.pyramid.standInReads).toBe(0);
    expect(differing(again, loaded(0), false)).toBe(0);
  });

  test("a block painted over a stand-in is not kept: the next is painted from the loaded block", async () => {
    // As a block over syncBytes on the server's thread: read off the event loop when asked.
    const { index, cache } = blocked({ budgetBytes: Infinity, syncBytes: -1 });
    const ref = loaded(0);
    const first = sessionRaster(index, at(3.6), WINDOW, spot(0));
    expect(index.pyramid.standInReads).toBeGreaterThan(0);
    expect(differing(first, ref, true)).toBe(0);
    expect(differing(first, ref, false)).toBeGreaterThan(0);
    await Promise.all(cache.keys().map((key) => cache.load(key)));
    const second = read(() => sessionRaster(index, at(3.6), WINDOW, spot(0)));
    expect(second.kept).toBe(false);
    expect(differing(second.r, ref, false)).toBe(0);
    const third = read(() => sessionRaster(index, at(3.6), WINDOW, spot(0)));
    expect(third.kept).toBe(true);
    expect(third.r.cells).toBe(second.r.cells);
  });

  test("where depth blocks load behind the query, a block kept is not read once one was dropped", () => {
    const { index, cache } = blocked({ budgetBytes: 1, syncBytes: -1 });
    const ref = loaded(0);
    cache.loadAll();
    const first = sessionRaster(index, at(3.6), WINDOW, spot(0));
    expect(differing(first, ref, false)).toBe(0);
    expect(read(() => sessionRaster(index, at(3.6), WINDOW, spot(0))).kept).toBe(true);
    cache.trim();
    // As a verdict asked now reads: the stand-ins, and the blocks are on their way.
    const { r: after, kept } = read(() => sessionRaster(index, at(3.6), WINDOW, spot(0)));
    expect(kept).toBe(false);
    expect(differing(after, ref, true)).toBe(0);
    expect(differing(after, ref, false)).toBeGreaterThan(0);
  });

  test("a failed block read drops the blocks kept: they are painted again, over its stand-ins", () => {
    const { index, cache, file } = blocked({ budgetBytes: 1, syncBytes: Infinity });
    const ref = loaded(0);
    const kept = (draft: number): boolean =>
      read(() => sessionRaster(index, at(draft), WINDOW, spot(0))).kept;
    expect(kept(3.6)).toBe(false);
    expect(kept(3.6)).toBe(true);
    // The blocks dropped, and the file's second half, which holds blocks alone, damaged.
    cache.trim();
    file.fill(0xff, file.length >> 1);
    // A read that throws to its caller sets no block aside; a query that reaches one does.
    expect(() => cache.loadAll()).toThrow();
    expect(index.pyramid.readFailures).toBe(0);
    expect(kept(3.6)).toBe(true);
    sessionRaster(index, at(1), WINDOW, spot(0));
    expect(index.pyramid.readFailures).toBeGreaterThan(0);
    expect(cache.failed.size).toBeGreaterThan(0);
    const after = read(() => sessionRaster(index, at(3.6), WINDOW, spot(0)));
    expect(after.kept).toBe(false);
    expect(differing(after.r, ref, true)).toBe(0);
    expect(differing(after.r, ref, false)).toBeGreaterThan(0);
    // Over stand-ins it is not kept either.
    expect(kept(3.6)).toBe(false);
  });

  test("a read off the event loop that fails after a query loaded its block sets nothing aside", async () => {
    const { index, cache } = blocked({ budgetBytes: 1, syncBytes: Infinity });
    sessionRaster(index, at(3.6), WINDOW, spot(0));
    const used = cache.keys().filter((key) => !cache.unloaded(key));
    expect(used.length).toBeGreaterThan(0);
    cache.trim();
    const reader = (cache as unknown as { reader: BlockReader }).reader;
    const fails: (() => void)[] = [];
    const read = jest.spyOn(reader, "read").mockImplementation(
      () =>
        new Promise<Buffer>((_resolve, reject) => {
          fails.push(() => reject(Object.assign(new Error("i/o"), { code: "EIO" })));
        })
    );
    try {
      // Asked off the event loop (as the block keeper asks), then read on the spot by a query.
      const loading = used.map((key) => cache.load(key));
      for (const key of used) {
        cache.loadNow(key);
      }
      fails.forEach((fail) => fail());
      await Promise.all(loading);
    } finally {
      read.mockRestore();
    }
    expect(index.pyramid.readFailures).toBe(0);
    // Dropped, the blocks read again on the spot: no query reads their stand-ins.
    cache.trim();
    const standIns = index.pyramid.standInReads;
    const again = sessionRaster(index, at(1), WINDOW, spot(0));
    expect(index.pyramid.standInReads).toBe(standIns);
    expect(differing(again, loaded(0, 1), false)).toBe(0);
  });

  type Op =
    { t: "raster"; spot: number; draft: number } | { t: "trim" } | { t: "load"; block: number };
  const op: fc.Arbitrary<Op> = fc.oneof(
    {
      weight: 4,
      arbitrary: fc.record({
        t: fc.constant("raster" as const),
        spot: fc.nat(SPOTS.length - 1),
        draft: fc.nat(DRAFTS.length - 1)
      })
    },
    { weight: 1, arbitrary: fc.constant({ t: "trim" as const }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("load" as const), block: fc.nat(63) }) }
  );
  const refs = new Map<string, Raster>();
  const refOf = (k: number, d: number): Raster => {
    const key = `${k}|${d}`;
    const ref = refs.get(key) ?? loaded(k, DRAFTS[d]);
    refs.set(key, ref);
    return ref;
  };

  test.each([
    ["read on the spot, as the request thread reads them", Infinity],
    ["read off the event loop, as the server's thread reads one over 256 kB", -1]
  ])(
    "whatever blocks load and drop between, a raster is the loaded one or a stand-in's fill, and a kept one the loaded one: blocks %s (property)",
    async (_name, syncBytes) => {
      const exact = syncBytes === Infinity;
      await fc.assert(
        fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 16 }), async (ops) => {
          const { index, cache } = blocked({ budgetBytes: 1, syncBytes });
          const keys = cache.keys();
          const wrong: string[] = [];
          for (const [n, o] of ops.entries()) {
            if (o.t === "trim") {
              cache.trim();
            } else if (o.t === "load") {
              await cache.load(keys[o.block % keys.length] as number);
            } else {
              const { r, kept } = read(() =>
                sessionRaster(index, at(DRAFTS[o.draft] as number), WINDOW, spot(o.spot))
              );
              const ref = refOf(o.spot, o.draft);
              if (differing(r, ref, !exact && !kept) > 0) {
                wrong.push(`op ${n}${kept ? " (kept)" : ""}`);
              }
            }
          }
          expect(wrong).toEqual([]);
        })
      );
    }
  );
});

describe("the raster and a leg's verdict (property)", () => {
  /**
   * A well-surveyed chart (CATZOC A1 all over, so the chart's reach is metres, not the 1.9 km
   * of unassessed water): a 20 m basin with shoals, land and rocks in it.
   */
  const DOMAIN: Box = [22.0, 60.0, 22.04, 60.02];
  const index: ChartIndex = countedCells({
    catalogue: { version: 1, cells: [fixtureIndex().catalogue.cells[0] as CellInfo] },
    pyramid: buildPyramid(
      [
        coverage(DOMAIN),
        quality(DOMAIN, 1),
        ...basin(DOMAIN, 20),
        area([22.008, 60.004, 22.014, 60.008], 1.5),
        area([22.02, 60.011, 22.03, 60.013], 3),
        land([22.024, 60.004, 22.03, 60.007]),
        point(22.012, 60.014, 0.5),
        point(22.033, 60.016, 2)
      ],
      { minZoom: 12, leafZoom: 18 }
    ),
    hazards: new HazardIndex([]),
    rules: new RuleIndex([])
  });
  const z = index.pyramid.leafZoom;
  const deps: RouteServiceDeps = {
    index,
    indexReason: undefined,
    config: parseConfig({}),
    vessel: () => VESSEL,
    waterLevel: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
    highWater: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
    getRoute: () => Promise.reject(new Error("no routes")),
    now: () => NOW,
    queue: new RequestQueue()
  };
  const api: PlanningApiV1 = planningApi(() => deps, "test");
  const NEVER = new AbortController().signal;

  test("the provider lists the feature, and a session serves blocks at its zoom", async () => {
    expect(FEATURES).toEqual(expect.arrayContaining(["raster", "held"]));
    const r = await api.session({ departure: NOW, until: NOW + HOUR, speed: 3 }, NEVER, (s) => {
      const before = s.work();
      const b = blockAt(index, [22.01, 60.01], 16);
      const raster = s.raster(b.x0, b.y0, b.cols, b.rows);
      return Promise.resolve({
        zoom: s.rasterZoom,
        z: raster.z,
        spent: s.work() - before,
        work: raster.work
      });
    });
    if (!r.ok) {
      throw new Error(r.error);
    }
    expect(r.value).toMatchObject({ zoom: z, z });
    expect(r.value.spent).toBe(r.value.work);
  });

  /** A point's cell coordinates at the raster's zoom. */
  const cellOf = (p: LonLat): [number, number] => {
    const [mx, my] = toMercator(p[0], p[1]);
    const t = tileRect(z, 0, 0);
    const size = t.maxX - t.minX;
    return [(mx - t.minX) / size, (t.maxY - my) / size];
  };
  /** A cell's ground size on the chart, metres. */
  const cellMetres =
    (tileRect(z, 0, 0).maxX - tileRect(z, 0, 0).minX) * Math.cos((60.01 * Math.PI) / 180);

  /** Distance from the segment a–b to the unit square at (x, y), cells, sampled along the leg. */
  function toCell(a: [number, number], b: [number, number], x: number, y: number): number {
    let d = Infinity;
    for (let k = 0; k <= 200; k++) {
      const px = a[0] + ((b[0] - a[0]) * k) / 200;
      const py = a[1] + ((b[1] - a[1]) * k) / 200;
      d = Math.min(d, Math.hypot(Math.max(x - px, 0, px - x - 1), Math.max(y - py, 0, py - y - 1)));
    }
    return d;
  }

  /**
   * What the cells near the leg a → b say of it in session `s`: `allOk`, every one is `clear`
   * (by default `ok` and not to be asked); `stuckInside`, a stuck one lies in its corridor.
   */
  function concluded(
    s: Session,
    a: LonLat,
    b: LonLat,
    clear: (cell: number, flags: readonly string[]) => boolean = (c) =>
      (c & (RASTER.STATUS | RASTER.ASK)) === 0
  ): { allOk: boolean; stuckInside: boolean } {
    const [ca, cb] = [cellOf(a), cellOf(b)];
    // Every cell the verdict can count: the corridor's rectangle, its corners √2 half-widths
    // from the leg's ends, and the chart's reach past it, with a cell to spare.
    const reach = s.raster(Math.floor(ca[0]), Math.floor(ca[1]), 1, 1).reach;
    const hold = (s.halfWidth * Math.SQRT2 * 1.02 + reach) / cellMetres + 1;
    const x0 = Math.floor(Math.min(ca[0], cb[0]) - hold);
    const y0 = Math.floor(Math.min(ca[1], cb[1]) - hold);
    const cols = Math.floor(Math.max(ca[0], cb[0]) + hold) - x0 + 1;
    const rows = Math.floor(Math.max(ca[1], cb[1]) + hold) - y0 + 1;
    const r = s.raster(x0, y0, cols, rows);
    const out = { allOk: true, stuckInside: false };
    for (let k = 0; k < r.cells.length; k++) {
      const c = r.cells[k] as number;
      const d = toCell(ca, cb, x0 + (k % cols), y0 + Math.floor(k / cols));
      if (d <= hold && !clear(c, r.flagSets[r.flags[k] as number] ?? [])) {
        out.allOk = false;
      }
      // Well inside the corridor: within half its width of the leg.
      const sure = (c & RASTER.STUCK) !== 0 && (c & (RASTER.ASK | RASTER.MIXED)) === 0;
      if (sure && d < (s.halfWidth * 0.5) / cellMetres) {
        out.stuckInside = true;
      }
    }
    return out;
  }

  test("a leg with every cell near it ok is ok; one with a stuck cell in its corridor is not", async () => {
    const leg = fc.tuple(
      fc.double({ min: 22.003, max: 22.037, noNaN: true }),
      fc.double({ min: 60.002, max: 60.018, noNaN: true }),
      fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }),
      fc.double({ min: 20, max: 500, noNaN: true })
    );
    const wrong: unknown[] = [];
    const counts = { passed: 0, failed: 0 };
    await api.session({ departure: NOW, until: NOW + HOUR, speed: 3, xteLimit: 10 }, NEVER, (s) => {
      fc.assert(
        fc.property(leg, ([lon, lat, brg, len]) => {
          const a: LonLat = [lon, lat];
          const b: LonLat = [
            lon + (len * Math.sin(brg)) / (111_320 * Math.cos((lat * Math.PI) / 180)),
            lat + (len * Math.cos(brg)) / 110_540
          ];
          const { allOk, stuckInside } = concluded(s, a, b);
          const v = s.segment(a, b);
          counts.passed += allOk ? 1 : 0;
          counts.failed += stuckInside ? 1 : 0;
          if ((allOk && v.status !== "ok") || (stuckInside && v.status === "ok")) {
            wrong.push({ a, b, allOk, stuckInside, v });
          }
        }),
        { numRuns: 400 }
      );
      return Promise.resolve();
    });
    expect(wrong.slice(0, 2)).toEqual([]);
    // Both conclusions are drawn often enough to mean something.
    expect(counts.passed).toBeGreaterThan(40);
    expect(counts.failed).toBeGreaterThan(20);
  });

  test("at a fallback level: a leg with every cell near it clear is unverified for the level alone; one with a stuck cell does not pass", async () => {
    const fallback = { h: 0, sigma: 0.3, source: "fallback", degraded: "no forecast" };
    const unknown = planningApi(
      () => ({ ...deps, waterLevel: () => fallback, highWater: () => fallback }),
      "test"
    );
    const UNVERIFIED = RASTER_STATUS.indexOf("unverified");
    // Clear at a fallback: not verified, its P under the probability, for the level alone.
    const clear = (c: number, flags: readonly string[]): boolean =>
      (c & (RASTER.STATUS | RASTER.ASK | RASTER.RISKY)) === UNVERIFIED &&
      flags.length === 1 &&
      flags[0] === "WATER_LEVEL_FALLBACK";
    const leg = fc.tuple(
      fc.double({ min: 22.003, max: 22.037, noNaN: true }),
      fc.double({ min: 60.002, max: 60.018, noNaN: true }),
      fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }),
      fc.double({ min: 20, max: 500, noNaN: true })
    );
    const wrong: unknown[] = [];
    const counts = { passed: 0, failed: 0 };
    const params = { departure: NOW, until: NOW + HOUR, speed: 3, xteLimit: 10 };
    await unknown.session(params, NEVER, (s) => {
      fc.assert(
        fc.property(leg, ([lon, lat, brg, len]) => {
          const a: LonLat = [lon, lat];
          const b: LonLat = [
            lon + (len * Math.sin(brg)) / (111_320 * Math.cos((lat * Math.PI) / 180)),
            lat + (len * Math.cos(brg)) / 110_540
          ];
          const { allOk, stuckInside } = concluded(s, a, b, clear);
          const v = s.segment(a, b);
          counts.passed += allOk ? 1 : 0;
          counts.failed += stuckInside ? 1 : 0;
          const passes =
            v.status === "unverified" &&
            v.risk < 0.01 &&
            v.flags.length === 1 &&
            v.flags[0] === "WATER_LEVEL_FALLBACK";
          if ((allOk && !passes) || (stuckInside && passes) || v.status === "ok") {
            wrong.push({ a, b, allOk, stuckInside, v });
          }
        }),
        { numRuns: 400 }
      );
      return Promise.resolve();
    });
    expect(wrong.slice(0, 2)).toEqual([]);
    expect(counts.passed).toBeGreaterThan(40);
    expect(counts.failed).toBeGreaterThan(20);
  });
});

describe("a plan's raster work and the plans before it (property)", () => {
  const base = fixtureIndex();
  const NEVER = new AbortController().signal;
  const SPOTS: LonLat[] = [ROCK, BANK, [22.03, 60.012], [22.005, 60.0]];
  /** A planning API over `index`; a copy of the fixture (`{ ...base }`) has nothing kept yet. */
  const apiOver = (index: ChartIndex): PlanningApiV1 =>
    planningApi(
      () => ({
        index,
        indexReason: undefined,
        config: parseConfig({}),
        vessel: () => VESSEL,
        waterLevel: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
        highWater: () => ({ h: 0, sigma: 0.3, source: "chart-datum" }),
        getRoute: () => Promise.reject(new Error("no routes")),
        now: () => NOW,
        queue: new RequestQueue()
      }),
      "test"
    );

  /**
   * A block read: at one of SPOTS, or with `far` one of the off-chart blocks of 1024 cells a
   * side (2 MiB each with its flags), 17 of which pass the 32 MiB kept for an index.
   */
  interface Read {
    spot: number;
    side: number;
    far: number | undefined;
  }
  const readArb: fc.Arbitrary<Read> = fc.record({
    spot: fc.nat(SPOTS.length - 1),
    side: fc.constantFrom(8, 64, 256),
    far: fc.option(fc.nat(19), { nil: undefined })
  });
  /** A session: its draft, and the blocks it reads. */
  const sessionArb = fc.record({
    draft: fc.constantFrom(1, 3.6),
    reads: fc.array(readArb, { minLength: 1, maxLength: 8 })
  });
  const planArb = fc.array(sessionArb, { minLength: 1, maxLength: 3 });
  type Plan = { draft: number; reads: Read[] }[];

  interface Block {
    x0: number;
    y0: number;
    cols: number;
    rows: number;
  }
  const blockOf = (b: Read): Block =>
    b.far === undefined
      ? blockAt(base, SPOTS[b.spot] as LonLat, b.side)
      : { x0: b.far * 1024, y0: 0, cols: 1024, rows: 1024 };

  /** Each session's work, and each read's, of `plan` on `api` under `scope`. */
  async function run(api: PlanningApiV1, plan: Plan, scope?: object) {
    return runBlocks(
      api,
      plan.map((s) => ({ draft: s.draft, blocks: s.reads.map(blockOf) })),
      scope
    );
  }

  /** Each session's work, and each read's, of sessions reading `blocks` on `api` under `scope`. */
  async function runBlocks(
    api: PlanningApiV1,
    plan: { draft: number; blocks: Block[] }[],
    scope?: object
  ) {
    const out: number[][] = [];
    for (const s of plan) {
      const params = { departure: NOW, until: NOW + HOUR, speed: 3, draft: s.draft };
      const r = await api.session(
        params,
        NEVER,
        (session) => {
          const works: number[] = [];
          for (const block of s.blocks) {
            works.push(session.raster(block.x0, block.y0, block.cols, block.rows).work);
          }
          works.push(session.work());
          return Promise.resolve(works);
        },
        scope
      );
      if (!r.ok) {
        throw new Error(r.error);
      }
      out.push(r.value);
    }
    return out;
  }

  test("a plan's work is the same after other plans on the index as on an index nothing read", async () => {
    let kept = 0;
    await fc.assert(
      fc.asyncProperty(fc.array(planArb, { maxLength: 3 }), planArb, async (before, plan) => {
        const shared = { ...base };
        const api = apiOver(shared);
        for (const p of before) {
          await run(api, p, {});
        }
        // One session without a scope too, as a caller that gives none.
        await run(api, plan.slice(0, 1));
        const spy = jest.spyOn(rasterKept, "keptRaster");
        let after: number[][];
        try {
          after = await run(api, plan, {});
          kept += spy.mock.results.filter((x) => x.type === "return" && x.value).length;
        } finally {
          spy.mockRestore();
        }
        const fresh = { ...base };
        expect(after).toEqual(await run(apiOver(fresh), plan, {}));
      }),
      { numRuns: 40 }
    );
    // The plans after others were served blocks kept for them, not only painted.
    expect(kept).toBeGreaterThan(40);
  });

  describe("where a depth block loads behind", () => {
    const FILE = serializePyramid(base.pyramid, { residentZoom: 15, blockZoom: 13 });
    /** The fixture read block by block from a copy of its file, as `opts` says. */
    const blocked = (opts: CacheOptions) => {
      const pyramid = pyramidFromBuffer(Buffer.from(FILE), opts);
      const cache = cacheOf(pyramid);
      if (!cache) {
        throw new Error("no cache");
      }
      return { index: { ...base, pyramid }, cache };
    };
    // The least syncBytes that reads every depth block on the spot; one byte less loads the
    // largest behind, and the store's rasters are then kept by the load revision.
    let lo = 0;
    let hi = FILE.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (blocked({ budgetBytes: Infinity, syncBytes: mid }).cache.deferred) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const OPTS: CacheOptions = { budgetBytes: Infinity, syncBytes: lo - 1 };
    const KEYS = blocked(OPTS).cache.keys();
    /** A block of 8 cells a side at the centre of each depth block. */
    const SPOT: Block[] = KEYS.map((key) => {
      const n = 2 ** 13;
      const side = 2 ** (base.pyramid.leafZoom - 13);
      const x0 = Math.floor(key / n) * side + side / 2 - 4;
      return { x0, y0: (key % n) * side + side / 2 - 4, cols: 8, rows: 8 };
    });
    /** The south-west and north-east corners of `b`. */
    const cornersOf = (b: Block): [LonLat, LonLat] => {
      const z = base.pyramid.leafZoom;
      const nw = tileRect(z, b.x0, b.y0);
      const se = tileRect(z, b.x0 + b.cols - 1, b.y0 + b.rows - 1);
      return [fromMercator(nw.minX, se.minY), fromMercator(se.maxX, nw.maxY)];
    };
    /** Whether a raster painted at spot `k` of a fresh index reads its depth block on the spot. */
    const onTheSpot = (k: number): boolean => {
      const { index, cache } = blocked(OPTS);
      sessionRaster(index, input(), WINDOW, SPOT[k] as Block);
      return !cache.unloaded(KEYS[k] as number);
    };
    const BEHIND = SPOT.flatMap((_, k) => (onTheSpot(k) ? [] : [k]));

    /** A session's query: a raster block, a box or a leg over one of SPOT. */
    interface Ask {
      kind: "raster" | "box" | "leg";
      spot: number;
    }
    type Asked = { draft: number; asks: Ask[] }[];

    /** Each query's work, and each session's, of `plan` on `api` under `scope`. */
    async function asked(api: PlanningApiV1, plan: Asked, scope: object) {
      const out: number[][] = [];
      for (const s of plan) {
        const params = { departure: NOW, until: NOW + HOUR, speed: 3, draft: s.draft };
        const r = await api.session(
          params,
          NEVER,
          (session) => {
            const works: number[] = [];
            for (const a of s.asks) {
              const b = SPOT[a.spot] as Block;
              const [sw, ne] = cornersOf(b);
              const before = session.work();
              if (a.kind === "raster") {
                session.raster(b.x0, b.y0, b.cols, b.rows);
              } else if (a.kind === "box") {
                session.box(sw, ne);
              } else {
                session.segment(sw, ne);
              }
              works.push(session.work() - before);
            }
            works.push(session.work());
            return Promise.resolve(works);
          },
          scope
        );
        if (!r.ok) {
          throw new Error(r.error);
        }
        out.push(r.value);
      }
      return out;
    }

    test("the fixture has a depth block that loads behind and others read on the spot", () => {
      expect(blocked(OPTS).index.pyramid.loadsBehind).toBe(true);
      expect(BEHIND.length).toBeGreaterThan(0);
      expect(SPOT.length - BEHIND.length).toBeGreaterThan(1);
    });

    test("a plan's work is the same after plans and loads on the index as on an index nothing read", async () => {
      const askOf = fc.record({
        kind: fc.constantFrom("raster" as const, "box" as const, "leg" as const),
        spot: fc.nat(SPOT.length - 1)
      });
      const sessionOf = fc.record({
        draft: fc.constantFrom(1, 3.6),
        asks: fc.array(askOf, { minLength: 1, maxLength: 6 })
      });
      const plan = fc.array(sessionOf, { minLength: 1, maxLength: 3 });
      const behind = BEHIND[0] as number;
      await fc.assert(
        fc.asyncProperty(
          fc.array(plan, { maxLength: 3 }),
          // Depth blocks loaded off the event loop before the plan: by the plans before, by the
          // blocks kept near the vessel, by any query that reached them.
          fc.array(fc.nat(KEYS.length - 1), { maxLength: 3 }),
          plan,
          async (before, loads, p) => {
            const { index: shared, cache } = blocked(OPTS);
            const api = apiOver(shared);
            for (const b of before) {
              await asked(api, b, {});
            }
            await Promise.all(loads.map((k) => cache.load(KEYS[k] as number)));
            const after = await asked(api, p, {});
            expect(after).toEqual(await asked(apiOver(blocked(OPTS).index), p, {}));
          }
        ),
        {
          numRuns: 60,
          examples: [
            [[], [behind], [{ draft: 1, asks: [{ kind: "raster", spot: behind }] }]],
            [[], [behind], [{ draft: 1, asks: [{ kind: "box", spot: behind }] }]],
            [[], [behind], [{ draft: 1, asks: [{ kind: "leg", spot: behind }] }]],
            [
              [[{ draft: 1, asks: [{ kind: "raster", spot: 0 }] }]],
              [],
              [
                {
                  draft: 3.6,
                  asks: [
                    { kind: "raster", spot: 0 },
                    { kind: "raster", spot: 0 }
                  ]
                }
              ]
            ]
          ]
        }
      );
    });
  });
});
