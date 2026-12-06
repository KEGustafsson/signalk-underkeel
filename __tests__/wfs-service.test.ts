import fs from "fs";
import os from "os";
import path from "path";
import { AREA_ERROR_RETRY_MS } from "../src/shared-enc";
import type { LonLat } from "../src/foundation/geo";
import { haversine, project } from "../src/foundation/geo";
import type { Bbox, WfsFetch } from "../src/ingest/wfs";
import type { ChartIndex } from "../src/spatial/chart-index";
import { boxAround, WFS_LIMITS, WFS_SOURCE } from "../src/ingest/wfs";
import { sourceKeys } from "../src/index-loader";
import type { BuildJob } from "../src/spatial/build-worker";
import type { IndexBuilder, WfsBox, WfsServiceDeps } from "../src/wfs-service";
import { inThreadRefresher, WfsService } from "../src/wfs-service";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-wfs-service-"));
const CHARTS = path.join(TMP, "charts");
const ENC = path.join(CHARTS, "FI5ENC01.000");
const KM_LON_60 = 1 / (111.195 * Math.cos(Math.PI / 3));

function okReply() {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: () => Promise.resolve('{"type":"FeatureCollection","features":[]}')
  });
}

/** Downloads started: each asks the server first how many depth areas the box holds. */
const downloads = (fetched: string[]): number =>
  fetched.filter((u) => {
    const q = new URL(u).searchParams;
    return q.get("typeNames") === "rajoitettu:DepthArea_A" && q.get("resultType") === "hits";
  }).length;

function harness(fetch: WfsFetch = okReply, extra: Partial<WfsServiceDeps> = {}) {
  const t = {
    now: 1_800_000_000_000,
    pos: undefined as LonLat | undefined,
    motion: undefined as { sog: number; cog: number } | undefined,
    /** The index in use: the last one handed over, or one loaded at start. */
    index: undefined as ChartIndex | undefined
  };
  const fetched: string[] = [];
  const built: string[][] = [];
  const indexes: ChartIndex[] = [];
  const handed: (Bbox[] | undefined)[] = [];
  const errors: string[] = [];
  const builder = {
    build: ((job) => {
      built.push(job.dirs);
      return Promise.resolve({ catalogue: { version: 1, cells: [] } } as unknown as ChartIndex);
    }) as IndexBuilder
  };
  const deps: WfsServiceDeps = {
    config: { url: "https://wfs.test/wfs", radiusKm: 10, catzoc: 3 },
    dir: TMP,
    indexDir: path.join(TMP, "index"),
    leafZoom: 20,
    cellsDir: CHARTS,
    inBox: false,
    index: () => t.index,
    refresh: inThreadRefresher(
      (url, init) => {
        fetched.push(url);
        return fetch(url, init);
      },
      (job, signal, progress) => builder.build(job, signal, progress)
    ),
    clock: { now: () => t.now, setInterval: () => 1, clearInterval: () => undefined },
    position: () => t.pos,
    motion: () => t.motion,
    lookahead: { distance: 555.6, minHorizon: 60 },
    onIndex: (i, changed) => {
      indexes.push(i);
      t.index = i;
      handed.push(changed);
    },
    error: (m) => errors.push(m),
    ...extra
  };
  return {
    t,
    fetched,
    built,
    indexes,
    handed,
    errors,
    deps,
    builder,
    service: new WfsService(deps)
  };
}

beforeEach(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.mkdirSync(CHARTS, { recursive: true });
  fs.writeFileSync(ENC, "S-57 base cell");
});
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe("WFS box around the vessel", () => {
  test("nothing is fetched before there is a position", async () => {
    const h = harness();
    await h.service.check();
    expect(h.fetched).toHaveLength(0);
  });

  test("the first position downloads a box, rebuilds with the ENC cells first and hands it over", async () => {
    const h = harness();
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    // A count, then one page, per layer.
    // Three Traficom layers, each counted then read, and the FTIA's navigation lines.
    expect(h.fetched.filter((u) => u.startsWith("https://wfs.test/"))).toHaveLength(6);
    expect(h.fetched.filter((u) => u.includes("navigointilinjat"))).toHaveLength(2);
    expect(h.built).toEqual([[ENC, path.join(TMP, "FI1WFS01")]]);
    expect(h.indexes).toHaveLength(1);
    expect(h.service.status().box?.centre).toEqual([22.08, 60.07]);
    expect(h.service.status().notice).toMatch(/not for navigational purposes/);
    expect(fs.existsSync(path.join(TMP, "box.json"))).toBe(true);
  });

  test("each box a refresh builds is announced, and builds record their source", async () => {
    const boxes: Bbox[] = [];
    const jobs: (string | undefined)[] = [];
    const h = harness(okReply, {
      area: {
        ask: (b) => {
          boxes.push(b);
          return undefined;
        },
        note: () => "Charts Provider is downloading the ENC around the vessel"
      },
      source: "charts-provider:*"
    });
    const build = h.builder.build;
    h.builder.build = (job, signal, progress) => {
      jobs.push(job.source);
      return build(job, signal, progress);
    };
    await h.service.check();
    expect(boxes).toEqual([]);
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    expect(boxes).toEqual([h.service.status().box?.bbox]);
    expect(jobs).toEqual(["charts-provider:*"]);
    // The provider's answer goes into the no-coverage reason as the box view carries it.
    expect(h.service.view().providerNote).toBe(
      "Charts Provider is downloading the ENC around the vessel"
    );
  });

  test("a failing area request is logged, the box still built, and the box asked about again", async () => {
    let asks = 0;
    const h = harness(okReply, {
      area: {
        ask: () => {
          asks++;
          throw new Error("provider gone");
        },
        note: () => undefined
      }
    });
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.errors).toEqual([
      "Traficom WFS depths: asking for the area's cells failed: provider gone"
    ]);
    h.t.now += AREA_ERROR_RETRY_MS - 1;
    await h.service.check();
    expect(asks).toBe(1);
    h.t.now += 1;
    await h.service.check();
    expect(asks).toBe(2);
  });

  test("a box is announced again when the answer says when, and only then", async () => {
    const boxes: Bbox[] = [];
    let again: number | undefined = 60_000;
    const h = harness(okReply, {
      area: {
        ask: (b) => {
          boxes.push(b);
          return again;
        },
        note: () => undefined
      }
    });
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    expect(boxes).toHaveLength(1);
    h.t.now += 30_000;
    await h.service.check();
    expect(boxes).toHaveLength(1);
    again = undefined;
    h.t.now += 30_000;
    await h.service.check();
    expect(boxes).toEqual([boxes[0], boxes[0]]);
    h.t.now += 60_000;
    await h.service.check();
    expect(boxes).toHaveLength(2);
  });

  test("the rebuild reuses the saved index's roots that the WFS cell does not reach", async () => {
    const h = harness();
    const changed: (string[] | undefined)[] = [];
    const build = h.builder.build;
    h.builder.build = (job, signal) => {
      changed.push(job.changed);
      return build(job, signal);
    };
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    expect(changed).toEqual([[path.join(TMP, "FI1WFS01")]]);
  });

  test("the box is replaced once the vessel is past half its radius, at most once a minute", async () => {
    const h = harness();
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    h.t.now += 120_000;
    h.t.pos = [22.08 + 4 * KM_LON_60, 60.07];
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    h.t.pos = [22.08 + 6 * KM_LON_60, 60.07];
    h.t.now -= 90_000;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    h.t.now += 90_000;
    await h.service.check();
    expect(h.indexes).toHaveLength(2);
    expect(h.service.status().box?.centre).toEqual([22.08 + 6 * KM_LON_60, 60.07]);
  });

  test("a failed download is reported, keeps the old index and waits five minutes to retry", async () => {
    const h = harness(() =>
      Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve("") })
    );
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    expect(h.indexes).toHaveLength(0);
    expect(h.errors).toEqual(["Traficom WFS depths: rajoitettu:DepthArea_A: HTTP 503"]);
    expect(h.service.status().lastError).toBe("rajoitettu:DepthArea_A: HTTP 503");
    h.t.now += 120_000;
    await h.service.check();
    expect(downloads(h.fetched)).toBe(1);
    h.t.now += 200_000;
    await h.service.check();
    expect(downloads(h.fetched)).toBe(2);
  });

  test("the old and new boxes come with an index only when this run built both", async () => {
    const h = harness();
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    const first = h.service.status().box?.bbox;
    h.t.now += 120_000;
    h.t.pos = [22.08 + 6 * KM_LON_60, 60.07];
    await h.service.check();
    expect(h.handed).toEqual([undefined, [first, h.service.status().box?.bbox]]);
  });

  test("the view names a box from the turn its index is put in use, and not before", async () => {
    const h = harness();
    const named: (Bbox | undefined)[] = [];
    const hand = h.deps.onIndex;
    // Read in the turn before the index is put in use, and in that turn: the handover's own
    // next step comes a turn later.
    h.deps.onIndex = (i, changed) => {
      named.push(h.service.view().bbox);
      void hand(i, changed);
      named.push(h.service.view().bbox);
    };
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    const first = h.service.status().box?.bbox;
    h.t.now += 120_000;
    h.t.pos = [22.08 + 6 * KM_LON_60, 60.07];
    await h.service.check();
    const second = h.service.status().box?.bbox;
    expect(second).not.toEqual(first);
    expect(named).toEqual([first, first, first, second]);
    expect(h.service.view().bbox).toEqual(second);
  });

  test("a failed index build is reported in the status and the previous box and index stay", async () => {
    const h = harness();
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    const box = h.service.status().box;
    h.builder.build = () =>
      Promise.reject(new Error("index build stopped at the 256 MB worker heap limit"));
    h.t.now += 120_000;
    h.t.pos = [22.08 + 6 * KM_LON_60, 60.07];
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.service.status()).toMatchObject({
      box,
      busy: false,
      lastError: "index build stopped at the 256 MB worker heap limit"
    });
    expect(h.errors).toEqual([
      "Traficom WFS depths: index build stopped at the 256 MB worker heap limit"
    ]);
  });

  test("a handover that fails is retried after the error wait, although the box still holds", async () => {
    const h = harness();
    const hand = h.deps.onIndex;
    let fail = false;
    h.deps.onIndex = (i, changed) =>
      fail ? Promise.reject(new Error("rebind failed")) : hand(i, changed);
    h.t.pos = [22.08, 60.07];
    await h.service.check();
    const first = h.service.status().box?.bbox;
    fail = true;
    h.t.now += 120_000;
    h.t.pos = [22.08 + 6 * KM_LON_60, 60.07];
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.service.status().lastError).toBe("rebind failed");
    fail = false;
    h.t.now += 300_000;
    await h.service.check();
    expect(h.indexes).toHaveLength(2);
    expect(h.handed[1]).toEqual([first, h.service.status().box?.bbox]);
  });

  test("stop aborts a download in flight without an error or a new index", async () => {
    const pending: WfsFetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
      );
    const h = harness(pending);
    h.t.pos = [22.08, 60.07];
    const running = h.service.check();
    h.service.stop();
    await running;
    expect(h.errors).toEqual([]);
    expect(h.indexes).toHaveLength(0);
  });

  test("a stalled server ends the download with the idle timeout in the status", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
    try {
      const h = harness(() => new Promise(() => undefined));
      h.t.pos = [22.08, 60.07];
      const running = h.service.check();
      await jest.advanceTimersByTimeAsync(WFS_LIMITS.idleTimeoutMs + 100);
      await running;
      const why = `rajoitettu:DepthArea_A: no data for ${WFS_LIMITS.idleTimeoutMs / 1000} s`;
      expect(h.service.status()).toMatchObject({ busy: false, lastError: why });
      expect(h.errors).toEqual([`Traficom WFS depths: ${why}`]);
    } finally {
      jest.useRealTimers();
    }
  });

  test("at 25 kn with 10-minute rebuilds each new box arrives before the old one runs out", async () => {
    const h = harness();
    const knots25 = (25 * 1852) / 3600;
    h.t.motion = { sog: knots25, cog: Math.PI / 2 };
    const start: LonLat = [21.5, 60.07];
    const t0 = h.t.now;
    // Each refresh takes 10 virtual minutes, as a z20 rebuild on a Pi 3 does.
    let pending: { at: number; done: () => void } | undefined;
    h.builder.build = () =>
      new Promise((resolve) => {
        pending = {
          at: h.t.now,
          done: () => resolve({ catalogue: { version: 1, cells: [] } } as unknown as ChartIndex)
        };
      });
    const handovers: { inside: number; reach: number }[] = [];
    let box = h.service.status().box;
    for (let s = 0; s <= 2 * 3600; s += 10) {
      h.t.now = t0 + s * 1000;
      h.t.pos = project(start, Math.PI / 2, knots25 * s);
      if (pending && h.t.now - pending.at >= 600_000) {
        pending.done();
        pending = undefined;
        for (let i = 0; i < 5; i++) {
          await new Promise((r) => setImmediate(r));
        }
        if (box) {
          // How far inside the old box's east edge the vessel still is.
          const east: LonLat = [box.bbox[2], h.t.pos[1]];
          handovers.push({ inside: haversine(h.t.pos, east), reach: knots25 * 60 });
          expect(h.t.pos[0]).toBeLessThan(box.bbox[2]);
        }
        box = h.service.status().box;
      }
      void h.service.check();
      await new Promise((r) => setImmediate(r));
    }
    expect(handovers.length).toBeGreaterThanOrEqual(10);
    for (const x of handovers) {
      expect(x.inside).toBeGreaterThan(x.reach);
    }
    expect(h.errors).toEqual([]);
  });

  test("the next box is centred ahead along the course, by speed times the last refresh", async () => {
    const h = harness();
    h.t.pos = [22.08, 60.07];
    h.t.motion = { sog: 5, cog: 0 };
    const build = h.builder.build;
    h.builder.build = (job, signal) => {
      h.t.now += 120_000;
      return build(job, signal);
    };
    await h.service.check();
    // No refresh measured yet: 10 minutes assumed, 3 km ahead.
    expect(haversine(h.service.status().box?.centre as LonLat, [22.08, 60.07])).toBeCloseTo(
      3000,
      -2
    );
    expect(h.service.status().box?.durationMs).toBe(120_000);
    h.t.now += 600_000;
    h.t.pos = project([22.08, 60.07], 0, 12_500);
    await h.service.check();
    const c = h.service.status().box?.centre as LonLat;
    expect(haversine(c, h.t.pos)).toBeCloseTo(600, -2);
    expect(c[1]).toBeGreaterThan(h.t.pos[1]);
    // Stopped: the box is centred on the vessel.
    h.t.motion = { sog: 0, cog: 0 };
    h.t.now += 600_000;
    h.t.pos = project([22.08, 60.07], 0, 20_000);
    await h.service.check();
    expect(h.service.status().box?.centre).toEqual(h.t.pos);
  });

  test("after a restart the saved box is reused while the vessel stays inside it", async () => {
    const first = harness();
    first.t.pos = [22.08, 60.07];
    await first.service.check();
    const again = harness();
    again.t.index = first.indexes[0];
    expect(again.service.savedCell()).toBe(path.join(TMP, "FI1WFS01"));
    again.t.pos = [22.08 + 2 * KM_LON_60, 60.07];
    await again.service.check();
    expect(again.fetched).toHaveLength(0);
  });

  test("a saved cell torn by a power cut is left out of the start and downloaded again", async () => {
    const first = harness();
    first.t.pos = [22.08, 60.07];
    await first.service.check();
    fs.writeFileSync(path.join(TMP, "FI1WFS01", "DSID.geojson"), "");
    const again = harness();
    expect(again.service.savedCell()).toBeUndefined();
    expect(again.service.status().lastError).toMatch(/saved cell unreadable/);
    expect(again.errors).toEqual([expect.stringMatching(/saved cell unreadable/)]);
    // The index loaded at start is in use and the vessel is still inside the box.
    again.t.index = first.indexes[0];
    again.t.pos = [22.08, 60.07];
    await again.service.check();
    expect(downloads(again.fetched)).toBe(1);
    expect(again.service.status().lastError).toBeUndefined();
    expect(again.service.savedCell()).toBe(path.join(TMP, "FI1WFS01"));
    again.t.now += 120_000;
    await again.service.check();
    expect(downloads(again.fetched)).toBe(1);
  });

  test("a saved cell gone missing is downloaded again although the box still holds", async () => {
    const first = harness();
    first.t.pos = [22.08, 60.07];
    await first.service.check();
    fs.rmSync(path.join(TMP, "FI1WFS01"), { recursive: true });
    const again = harness();
    expect(again.service.savedCell()).toBeUndefined();
    again.t.index = first.indexes[0];
    again.t.pos = [22.08, 60.07];
    await again.service.check();
    expect(downloads(again.fetched)).toBe(1);
  });

  test("a saved cell gone missing is downloaded again when its handover failed", async () => {
    const first = harness();
    first.t.pos = [22.08, 60.07];
    await first.service.check();
    fs.rmSync(path.join(TMP, "FI1WFS01"), { recursive: true });
    const again = harness();
    const hand = again.deps.onIndex;
    let fail = true;
    again.deps.onIndex = (i, changed) =>
      fail ? Promise.reject(new Error("rebind failed")) : hand(i, changed);
    expect(again.service.savedCell()).toBeUndefined();
    again.t.index = first.indexes[0];
    again.t.pos = [22.08, 60.07];
    await again.service.check();
    expect(again.indexes).toHaveLength(0);
    fail = false;
    again.t.now += 300_000;
    await again.service.check();
    expect(downloads(again.fetched)).toBe(2);
    expect(again.indexes).toHaveLength(1);
  });
});

describe("box service and the index in use", () => {
  const POS: LonLat = [22.08, 60.07];
  const savedBox = (): WfsBox => ({
    bbox: boxAround(POS, 10),
    centre: POS,
    radiusKm: 10,
    catzoc: 3,
    fetchedAt: "2026-10-20T07:00:00Z",
    features: { depthAreas: 1, dredgedAreas: 0, soundings: 0 }
  });
  const indexOf = (...cells: { name: string; source?: string }[]) =>
    ({ catalogue: { version: 1, cells } }) as unknown as ChartIndex;

  test("a refresh starts before the no-coverage band inside the box edge comes in reach", async () => {
    fs.writeFileSync(
      path.join(TMP, "box.json"),
      JSON.stringify({ ...savedBox(), durationMs: 600_000 })
    );
    const h = harness();
    h.t.index = indexOf({ name: "FI5ENC01" });
    h.t.motion = { sog: 3, cog: Math.PI / 2 };
    // 5.4 km to the east edge: past SOG × 1.5 × 10 min (2.7 km) and the look-ahead (556 m)
    // by 2.1 km, but tiles across the edge flag a footprint up to 1 km plus its buffer inside.
    h.t.pos = project(POS, Math.PI / 2, 4600);
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
  });

  test("a box too small to hold that band is not rebuilt every minute for a drifting vessel", async () => {
    const box = { ...savedBox(), bbox: boxAround(POS, 2), radiusKm: 2, durationMs: 60_000 };
    fs.writeFileSync(path.join(TMP, "box.json"), JSON.stringify(box));
    const h = harness(okReply, { config: { url: "https://wfs.test/wfs", radiusKm: 2, catzoc: 3 } });
    h.t.index = indexOf({ name: "FI5ENC01" });
    h.t.motion = { sog: 0.1, cog: 0 };
    h.t.pos = POS;
    for (let i = 0; i < 5; i++) {
      h.t.now += 120_000;
      await h.service.check();
    }
    expect(h.indexes).toHaveLength(0);
  });

  test("a saved box at the vessel is built again while no index is in use", async () => {
    // As after an upgrade from a whole build, or with the index directory deleted.
    fs.writeFileSync(path.join(TMP, "box.json"), JSON.stringify(savedBox()));
    const h = harness();
    h.t.pos = POS;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
  });

  test("in box mode a saved box the saved index was not built in is built again", async () => {
    fs.writeFileSync(path.join(TMP, "box.json"), JSON.stringify(savedBox()));
    const h = harness(okReply, { inBox: true });
    h.t.index = indexOf({ name: "FI5ENC01" });
    h.t.pos = POS;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    // Once built, the box is kept while the vessel stays inside it.
    h.t.now += 120_000;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
  });

  test("in box mode an index the start plan recovers after the service is made is kept", async () => {
    fs.writeFileSync(path.join(TMP, "box.json"), JSON.stringify(savedBox()));
    const h = harness(okReply, { inBox: true });
    // A power cut between a commit's two renames left no index directory until the start plan
    // moved `<indexDir>.old-*` back, after the service was made.
    const indexDir = path.join(TMP, "index");
    fs.mkdirSync(indexDir);
    const built = { version: 1, bbox: savedBox().bbox, sources: [] };
    fs.writeFileSync(path.join(indexDir, "box.json"), JSON.stringify(built));
    h.t.index = indexOf({ name: "FI5ENC01" }, { name: "FI1WFS01", source: WFS_SOURCE });
    h.t.pos = POS;
    await h.service.check();
    expect(h.indexes).toHaveLength(0);
  });

  test("the cells are found and stamped by the refresh, after the download", async () => {
    const jobs: BuildJob[] = [];
    const h = harness(okReply, { inBox: true });
    const build = h.builder.build;
    h.builder.build = (job, signal) => {
      jobs.push(job);
      return build(job, signal);
    };
    const refresh = h.deps.refresh;
    const posted: Parameters<typeof refresh>[0][] = [];
    const service = new WfsService({
      ...h.deps,
      refresh: (job, signal) => {
        posted.push(job);
        return refresh(job, signal);
      }
    });
    h.t.pos = POS;
    await service.check();
    // The event loop neither scans the cells directory nor stamps a cell.
    expect(posted[0]).toMatchObject({ cellsDir: CHARTS, box: expect.any(Array) });
    expect(posted[0]?.build).toEqual({
      dirs: [path.join(TMP, "FI1WFS01")],
      leafZoom: 20,
      indexDir: path.join(TMP, "index")
    });
    const dirs = [ENC, path.join(TMP, "FI1WFS01")];
    expect(jobs[0]?.dirs).toEqual(dirs);
    // The new WFS cell is stamped by its downloaded edition, so the next start keeps the index.
    expect(jobs[0]?.box?.sources).toEqual(sourceKeys(dirs));
    expect(jobs[0]?.box?.sources).toContain("FI1WFS01 edition 1 update 0");
  });

  test("the cell cache is warmed once a box is in use, and never beside a build", async () => {
    const events: string[] = [];
    const h = harness(okReply, {
      config: { radiusKm: 10 },
      inBox: true,
      warm: {
        boxInUse: (bbox, reachKm) => events.push(`in use ${reachKm} km`),
        beforeBuild: () => {
          events.push("ended for the build");
          return Promise.resolve();
        },
        stop: () => events.push("stopped")
      }
    });
    const build = h.builder.build;
    h.builder.build = (job, signal) => {
      events.push("build");
      return build(job, signal);
    };
    h.t.pos = POS;
    await h.service.check();
    h.t.now += 120_000;
    h.t.pos = project(POS, 0, 8000);
    await h.service.check();
    h.service.stop();
    expect(events).toEqual([
      "ended for the build",
      "build",
      "in use 18 km",
      "ended for the build",
      "build",
      "in use 18 km",
      "stopped"
    ]);
  });

  test("a missing cells directory fails the refresh, which is retried once it is back", async () => {
    fs.rmSync(CHARTS, { recursive: true });
    const h = harness(okReply, { config: { radiusKm: 10 }, inBox: true });
    h.t.pos = POS;
    await expect(h.service.check()).resolves.toBeUndefined();
    expect(h.service.status()).toMatchObject({
      busy: false,
      lastError: expect.stringMatching(/ENOENT/)
    });
    expect(h.errors).toEqual([expect.stringMatching(/^chart box around the vessel: ENOENT/)]);
    fs.mkdirSync(CHARTS);
    fs.writeFileSync(ENC, "S-57 base cell");
    h.t.now += 300_000;
    await h.service.check();
    expect(h.built).toEqual([[ENC]]);
  });

  test("an indexDir a commit would refuse is reported once and nothing is built for it", async () => {
    const indexDir = path.join(TMP, "index");
    fs.mkdirSync(indexDir);
    fs.writeFileSync(path.join(indexDir, "notes.txt"), "");
    const h = harness();
    h.t.pos = POS;
    await h.service.check();
    for (let i = 0; i < 3; i++) {
      h.t.now += 300_000;
      await h.service.check();
    }
    expect(h.fetched).toEqual([]);
    expect(h.built).toEqual([]);
    expect(h.errors).toEqual([
      expect.stringMatching(/^Traficom WFS depths: indexDir .* notes\.txt/)
    ]);
    expect(h.service.status().lastError).toMatch(/holds notes\.txt/);
    // Set right, the box is built at the next retry.
    fs.rmSync(path.join(indexDir, "notes.txt"));
    h.t.now += 300_000;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
  });

  test("a check that throws is reported, never left an unhandled rejection", async () => {
    const h = harness(okReply, {
      position: () => {
        throw new Error("no navigation data");
      }
    });
    h.service.start();
    await new Promise((r) => setImmediate(r));
    expect(h.errors).toEqual(["Traficom WFS depths: no navigation data"]);
  });

  test("an empty cells directory keeps the ENC index in use", async () => {
    fs.rmSync(ENC);
    const box = harness(okReply, { config: { radiusKm: 10 }, inBox: true });
    box.t.index = indexOf({ name: "FI5ENC01" });
    box.t.pos = POS;
    await box.service.check();
    expect(box.built).toEqual([]);
    expect(box.errors).toEqual([`chart box around the vessel: no S-57 cell found in ${CHARTS}`]);
    // With the WFS on, an index of ENC cells is kept too, but WFS depths alone are rebuilt.
    const wfs = harness();
    wfs.t.index = indexOf({ name: "FI5ENC01" }, { name: "FI1WFS01", source: WFS_SOURCE });
    wfs.t.pos = POS;
    await wfs.service.check();
    expect(wfs.built).toEqual([]);
    const alone = harness();
    alone.t.index = indexOf({ name: "FI1WFS01", source: WFS_SOURCE });
    alone.t.pos = POS;
    await alone.service.check();
    expect(alone.built).toEqual([[path.join(TMP, "FI1WFS01")]]);
  });

  test("an empty cells directory keeps an index of ENC cells saved but not in use", async () => {
    fs.rmSync(ENC);
    const indexDir = path.join(TMP, "index");
    fs.mkdirSync(indexDir);
    const saved = { version: 1, cells: [{ name: "FI5ENC01", edition: 1, update: 0 }] };
    fs.writeFileSync(path.join(indexDir, "cells.json"), JSON.stringify(saved));
    // As when the saved index could not be read at start.
    const none = harness();
    none.t.pos = POS;
    await none.service.check();
    expect(none.built).toEqual([]);
    expect(none.errors).toEqual([`Traficom WFS depths: no S-57 cell found in ${CHARTS}`]);
    // As after an older version replaced it in memory with WFS depths alone.
    const alone = harness();
    alone.t.index = indexOf({ name: "FI1WFS01", source: WFS_SOURCE });
    alone.t.pos = POS;
    await alone.service.check();
    expect(alone.built).toEqual([]);
  });
});

describe("box rebuild progress and size", () => {
  const POS: LonLat = [22.08, 60.07];
  const KN = 1852 / 3600;
  const SMALL = {
    config: { url: "https://wfs.test/wfs", radiusKm: 3, catzoc: 3 },
    maxRadiusKm: 20
  };
  const saved = (radiusKm: number, durationMs: number): void =>
    fs.writeFileSync(
      path.join(TMP, "box.json"),
      JSON.stringify({
        bbox: boxAround(POS, radiusKm),
        centre: POS,
        radiusKm,
        catzoc: 3,
        fetchedAt: "2026-10-20T07:00:00Z",
        features: { depthAreas: 1, dredgedAreas: 0, soundings: 0 },
        durationMs
      })
    );
  const index = {
    catalogue: { version: 1, cells: [{ name: "FI5ENC01" }] }
  } as unknown as ChartIndex;
  const turns = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setImmediate(r));
    }
  };

  test("the build's progress reaches the status with its start and estimate", async () => {
    saved(10, 300_000);
    const h = harness();
    h.t.index = index;
    let started = (): void => undefined;
    const building = new Promise<void>((r) => (started = r));
    h.builder.build = (_job, signal, progress) => {
      progress?.({ phase: "roots", done: 2, total: 8 });
      started();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("aborted")))
      );
    };
    // Past half the radius from the centre: a rebuild starts.
    h.t.pos = project(POS, 0, 6000);
    void h.service.check();
    await building;
    h.t.now += 120_000;
    const s = h.service.status();
    expect(s.busy).toBe(true);
    expect(s.rebuild).toMatchObject({
      radiusKm: 10,
      phase: "roots",
      done: 2,
      total: 8,
      elapsedMs: 120_000,
      estimateMs: 300_000
    });
    expect(s.summary).toBe(
      "chart box rebuilding (10 km): building roots 2/8, started 2 min ago, last build took 5 min"
    );
    expect(h.service.view()).toMatchObject({ rebuilding: true, failed: false, lastMs: 300_000 });
    h.service.stop();
    await turns();
    expect(h.service.status().rebuild).toBeUndefined();
    expect(h.service.status().summary).toBeUndefined();
  });

  test("at speed a small box grows, and keeps its size when the speed eases", async () => {
    saved(3, 60_000);
    const h = harness(okReply, SMALL);
    const build = h.builder.build;
    // The 6 km box builds in the time its build area predicts.
    h.builder.build = (job, signal) => {
      h.t.now += 150_000;
      return build(job, signal);
    };
    h.t.index = index;
    h.t.pos = POS;
    h.t.motion = { sog: 20 * KN, cog: Math.PI / 2 };
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.service.current?.radiusKm).toBe(6);
    expect(h.service.status().sizing).toMatchObject({ radiusKm: 6, enough: true, capKm: 20 });
    h.t.now += 120_000;
    h.t.motion = { sog: 18 * KN, cog: Math.PI / 2 };
    h.t.pos = h.service.current?.centre;
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.service.status().sizing.radiusKm).toBe(6);
    // Far slower, the next box is smaller; the box in use is not rebuilt for it.
    h.t.now += 120_000;
    h.t.motion = { sog: 5 * KN, cog: Math.PI / 2 };
    await h.service.check();
    expect(h.indexes).toHaveLength(1);
    expect(h.service.status().sizing.radiusKm).toBeLessThan(6 * 0.7);
  });

  test("the status says when even the cap is too small for the speed and build time", () => {
    saved(10, 720_000);
    const h = harness();
    h.t.motion = { sog: 15 * KN, cog: 0 };
    expect(h.service.status().summary).toBe(
      "chart box 10 km is too small for 15.0 kn with 12 min builds: no box size keeps up"
    );
    saved(3, 60_000);
    const capped = harness(okReply, { ...SMALL, maxRadiusKm: 4 });
    capped.t.motion = { sog: 20 * KN, cog: 0 };
    expect(capped.service.status().summary).toMatch(
      /^chart box 4 km is too small for 20\.0 kn with \d+ s builds: needs 5 km, limit 4 km$/
    );
  });

  test("a grown box that runs its build out of memory is not tried at that size again", async () => {
    saved(3, 60_000);
    const h = harness(okReply, SMALL);
    h.builder.build = () =>
      Promise.reject(new Error("index build stopped at the 256 MB heap limit"));
    h.t.index = index;
    h.t.pos = POS;
    h.t.motion = { sog: 20 * KN, cog: Math.PI / 2 };
    await h.service.check();
    expect(h.errors).toHaveLength(1);
    const s = h.service.status();
    expect(s.sizing.capKm).toBe(4.5);
    expect(s.summary).toMatch(/chart box limited to 4\.5 km: a larger one ran out of memory$/);
    expect(h.service.view().failed).toBe(true);
  });
});
