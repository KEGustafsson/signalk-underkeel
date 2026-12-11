import fc from "fast-check";
import fs from "fs";
import os from "os";
import path from "path";
import { haversine } from "../../src/foundation/geo";
import { readCellDirectory } from "../../src/ingest/cell-reader";
import { limiter, retried, WfsRefusal } from "../../src/ingest/wfs-fetch";
import type { WfsFeature } from "../../src/ingest/wfs-fetch";
import { fetchLayer, forEachPage } from "../../src/ingest/wfs-pages";
import type { WfsFetch } from "../../src/ingest/wfs";
import {
  bboxProblem,
  boxAround,
  clipRing,
  downloadWfsCell,
  WFS_LIMITS
} from "../../src/ingest/wfs";
import { pageOf } from "../helpers/wfs-page";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-wfs-ingest-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

function reply(features: unknown[], extra: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    text: () => Promise.resolve(JSON.stringify({ type: "FeatureCollection", features, ...extra }))
  };
}

const area = {
  type: "Feature",
  geometry: {
    type: "Polygon",
    coordinates: [
      [
        [21.9, 59.9],
        [22.1, 59.9],
        [22.1, 60.1],
        [21.9, 60.1],
        [21.9, 59.9]
      ]
    ]
  },
  properties: { DRVAL1: "3", DRVAL2: "6", IDENTIFIER: "FI 3" }
};
const sounding = {
  type: "Feature",
  geometry: { type: "Point", coordinates: [22.0, 60.0, 0] },
  properties: { DEPTH: 4.2, IDENTIFIER: "FI 4" }
};

describe("Traficom WFS ingest", () => {
  test("the box around the vessel reaches the radius on every side", () => {
    const b = boxAround([22, 60], 10);
    expect(haversine([22, 60], [22, b[3]])).toBeCloseTo(10000, -1);
    expect(haversine([22, 60], [b[2], 60])).toBeCloseTo(10000, -1);
    expect(bboxProblem(b)).toBeUndefined();
    expect(bboxProblem(boxAround([22, 60], WFS_LIMITS.maxRadiusKm))).toBeUndefined();
    expect(bboxProblem([22, 60, 23, 61])).toMatch(/at most/);
    expect(bboxProblem([22, 60, 21, 61])).toMatch(/west < east/);
  });

  test("a ring is clipped to the box and a ring outside it vanishes", () => {
    const ring = clipRing(
      [
        [0, 0],
        [10, 0],
        [10, 10],
        [0, 10],
        [0, 0]
      ],
      [5, -1, 20, 5]
    );
    // Closed, and exactly the part of the square inside the box.
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    const corners = ring
      .slice(0, -1)
      .map((p) => p.join(","))
      .sort();
    expect(corners).toEqual(["10,0", "10,5", "5,0", "5,5"]);
    expect(
      clipRing(
        [
          [30, 30],
          [31, 30],
          [31, 31],
          [30, 30]
        ],
        [0, 0, 10, 10]
      )
    ).toEqual([]);
  });

  test("the download asks for the box in lat, lon order and writes a readable cell", async () => {
    const urls: string[] = [];
    const fetch: WfsFetch = (url) => {
      urls.push(url);
      if (new URL(url).searchParams.get("startIndex") !== "0") {
        return Promise.resolve(reply([]));
      }
      if (url.includes("DepthArea_A")) {
        return Promise.resolve(reply([area]));
      }
      return Promise.resolve(reply(url.includes("Sounding_P") ? [sounding] : []));
    };
    const dir = path.join(TMP, "FI1WFS01");
    const counts = await downloadWfsCell({
      fetch,
      url: "https://wfs.test/wfs",
      bbox: [21.95, 59.95, 22.05, 60.05],
      dir,
      now: new Date("2026-10-18T07:00:00Z"),
      catzoc: 3
    });
    expect(counts).toEqual({ depthAreas: 1, dredgedAreas: 0, soundings: 1, lines: 0, objects: 0 });
    const q = new URL(urls[0] as string).searchParams;
    expect(q.get("bbox")).toBe("59.95,21.95,60.05,22.05,urn:ogc:def:crs:EPSG::4326");
    expect(q.get("srsName")).toBe("EPSG:4326");
    const cell = readCellDirectory(dir, 3);
    expect(cell.info).toMatchObject({
      name: "FI1WFS01",
      band: 1,
      source: "traficom-wfs",
      issueDate: "20261018"
    });
    expect(cell.features.every((f) => f.advisory === true)).toBe(true);
    const roles = cell.features.map((f) => f.role).sort();
    expect(roles).toEqual(["coverage", "depth", "depth", "quality"]);
    expect(cell.features.find((f) => f.role === "quality")).toMatchObject({
      catzoc: 3,
      lnam: "WFS-QUAL-ASSUMED"
    });
    const depths = cell.features.flatMap((f) => (f.role === "depth" ? [f.depth] : [])).sort();
    expect(depths).toEqual([3, 4.2]);
  });

  test("the FTIA's navigation lines are the cell's NAVLINE layer, two-way, with their draft", async () => {
    const line = {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [21.96, 59.96],
          [22.04, 60.04]
        ]
      },
      properties: { navigointilinjaid: 1, mitoitussyvays: 2.4, tosisuunta: 45 }
    };
    const sorts: (string | null)[] = [];
    const fetch =
      (lines: "ok" | "down"): WfsFetch =>
      (url) => {
        if (url.startsWith("https://ftia.test/")) {
          if (lines === "down") {
            return Promise.reject(new Error("ECONNREFUSED"));
          }
          const q = new URL(url).searchParams;
          if (q.get("typeNames") !== "vesivaylatiedot:navigointilinjat_uusi") {
            return Promise.resolve(reply([]));
          }
          if (q.has("startIndex")) {
            sorts.push(q.get("sortBy"));
          }
          // A line the WFS sends broken is left out: it would fail the cell's whole build.
          const broken = [
            { ...line, geometry: { type: "LineString", coordinates: [[21.97, 59.97]] } },
            { ...line, geometry: { type: "LineString", coordinates: null } },
            {
              ...line,
              geometry: {
                type: "LineString",
                coordinates: [
                  [21.97, "x"],
                  [22, 60]
                ]
              }
            }
          ];
          return Promise.resolve(reply(pageOf(url, [line, ...broken])));
        }
        return Promise.resolve(
          reply(url.includes("DepthArea_A") && url.includes("startIndex=0") ? [area] : [])
        );
      };
    const dir = path.join(TMP, "FI1WFS01");
    const d = {
      url: "https://wfs.test/wfs",
      linesUrl: "https://ftia.test/ows",
      bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
      dir,
      now: new Date("2026-10-18T07:00:00Z"),
      catzoc: 3
    };
    await expect(downloadWfsCell({ ...d, fetch: fetch("ok") })).resolves.toMatchObject({
      lines: 1
    });
    // The FTIA's layer has no IDENTIFIER: its pages are ordered by its own id.
    expect(sorts.length > 0 && sorts.every((x) => x === "navigointilinjaid")).toBe(true);
    expect(readCellDirectory(dir, 0).rules).toEqual([
      expect.objectContaining({ objectClass: "NAVLINE", twoWay: true, designDraft: 2.4 })
    ]);
    // The lines are a preference: a cell is written without them when their WFS is down.
    await expect(downloadWfsCell({ ...d, fetch: fetch("down") })).resolves.toMatchObject({
      depthAreas: 1,
      lines: false
    });
    expect(readCellDirectory(dir, 0).rules).toEqual([]);
  });

  test("pages are fetched until one holds nothing past the feature it repeats", async () => {
    const starts: string[] = [];
    const soundings = Array.from({ length: WFS_LIMITS.pageSize }, (_, i) => ({
      ...sounding,
      id: `Sounding_P.${i}`
    }));
    const fetch: WfsFetch = (url) => {
      const q = new URL(url).searchParams;
      if (url.includes("Sounding_P") && q.has("startIndex")) {
        starts.push(q.get("startIndex") as string);
      }
      return Promise.resolve(reply(pageOf(url, url.includes("Sounding_P") ? soundings : [area])));
    };
    const counts = await downloadWfsCell({
      fetch,
      url: "https://wfs.test/wfs",
      bbox: [21.95, 59.95, 22.05, 60.05],
      dir: path.join(TMP, "paged"),
      now: new Date()
    });
    expect(counts.soundings).toBe(WFS_LIMITS.pageSize);
    // The page after the first starts at the last feature read, and holds nothing after it.
    expect(starts).toEqual(["0", String(WFS_LIMITS.pageSize - 1)]);
  });

  test("a server that caps its pages below the asked count is read to the end", async () => {
    // Pages of 3, as from a server whose own limit is below WFS_LIMITS.pageSize.
    const read = async (matched: boolean): Promise<number> => {
      const fetch: WfsFetch = (url) => {
        const start = Number(new URL(url).searchParams.get("startIndex"));
        const all = url.includes("Sounding_P") ? 7 : 0;
        const n = Math.max(0, Math.min(3, all - start));
        const features = Array.from({ length: n }, () => sounding);
        return Promise.resolve(reply(features, matched ? { numberMatched: all } : {}));
      };
      const counts = await downloadWfsCell({
        fetch,
        url: "https://wfs.test/wfs",
        bbox: [21.95, 59.95, 22.05, 60.05],
        dir: path.join(TMP, `capped-${String(matched)}`),
        now: new Date()
      });
      return counts.soundings;
    };
    expect(await read(true)).toBe(7);
    expect(await read(false)).toBe(7);
  });

  test("a layer that never ends is refused past maxFeatures; one that ignores startIndex fails", async () => {
    const d = {
      url: "https://wfs.test/wfs",
      bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
      now: new Date()
    };
    // 60 features from wherever a page starts: every page joins the one before it.
    let asked = 0;
    const endless: WfsFetch = (url) => {
      asked++;
      const start = Number(new URL(url).searchParams.get("startIndex"));
      return Promise.resolve(
        reply(
          Array.from({ length: 60 }, (_, i) => ({ ...sounding, id: `Sounding_P.${start + i}` }))
        )
      );
    };
    // Each page adds 59 features: the feature cap ends the read.
    const limits = WFS_LIMITS as { maxFeatures: number };
    const cap = limits.maxFeatures;
    limits.maxFeatures = 300;
    try {
      await expect(
        downloadWfsCell({ ...d, fetch: endless, dir: path.join(TMP, "endless") })
      ).rejects.toThrow("more than 300 features");
    } finally {
      limits.maxFeatures = cap;
    }
    // Three layers, each refused once it passes 300 features: a hits request and 6 pages.
    expect(asked).toBeLessThanOrEqual(3 * 7);
    // The same two features to every page, without ids: the second page does not join the first.
    const ignoring: WfsFetch = () =>
      Promise.resolve(reply([sounding, { ...sounding, properties: { IDENTIFIER: "FI 5" } }]));
    await expect(
      downloadWfsCell({ ...d, fetch: ignoring, dir: path.join(TMP, "ignoring") })
    ).rejects.toThrow("the pages do not join");
  });

  test("a layer's page requests are held to the features they bring, on both paths", async () => {
    // A layer of 2 000 features, at most `log.perPage` from wherever a page starts.
    const n = 2000;
    const server = (perPage: number) => {
      const log = { asked: 0, perPage };
      const fetch: WfsFetch = (url) => {
        const q = new URL(url).searchParams;
        if (q.get("resultType") === "hits") {
          const text = `<wfs:FeatureCollection numberMatched="${n}"/>`;
          return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
        }
        log.asked++;
        const start = Number(q.get("startIndex"));
        const size = Math.max(0, Math.min(log.perPage, Number(q.get("count")), n - start));
        return Promise.resolve(
          reply(Array.from({ length: size }, (_, i) => ({ ...sounding, id: `S.${start + i}` })))
        );
      };
      return { fetch, log };
    };
    const request = (fetch: WfsFetch) => ({
      fetch,
      base: "https://wfs.test/wfs",
      typeName: "rajoitettu:Sounding_P",
      bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
      limit: limiter(WFS_LIMITS.concurrency)
    });
    const paged = (fetch: WfsFetch) => forEachPage(request(fetch), 100, () => undefined);
    // One more than minNewPerPage a page: both paths read the whole layer.
    const enough = WFS_LIMITS.minNewPerPage + 1;
    await expect(fetchLayer(request(server(enough).fetch))).resolves.toHaveLength(n);
    await expect(paged(server(enough).fetch)).resolves.toBe(n);
    // Two a page, one new each: failed within pageSlack requests, not one request a feature.
    const counted = (fetch: WfsFetch) => fetchLayer(request(fetch));
    for (const read of [counted, paged]) {
      const few = server(2);
      const failed: Promise<unknown> = read(few.fetch);
      await expect(failed).rejects.toThrow(
        `the server sends ${WFS_LIMITS.minNewPerPage} or fewer features a page`
      );
      expect(few.log.asked).toBeLessThanOrEqual(WFS_LIMITS.pageSlack + WFS_LIMITS.concurrency);
      // Not a refusal: once the server sends full pages again, a try again reads the layer.
      await expect(failed).rejects.not.toBeInstanceOf(WfsRefusal);
      const limits = WFS_LIMITS as { retryPauseMs: number };
      const pause = limits.retryPauseMs;
      limits.retryPauseMs = 0;
      try {
        let tries = 0;
        const again = await retried<unknown>(() => {
          if (++tries === 2) {
            few.log.perPage = enough;
          }
          return read(few.fetch);
        });
        expect(tries).toBe(2);
        expect(Array.isArray(again) ? again.length : again).toBe(n);
      } finally {
        limits.retryPauseMs = pause;
      }
    }
  });

  test("with retry, a layer the WFS breaks off is tried again; without, the download fails", async () => {
    const limits = WFS_LIMITS as { retryPauseMs: number };
    const pause = limits.retryPauseMs;
    limits.retryPauseMs = 0;
    try {
      /** A WFS whose first request breaks off, as a dropped connection does. */
      const breaking = (): { fetch: WfsFetch; calls: () => number } => {
        let calls = 0;
        return {
          calls: () => calls,
          fetch: (url) => {
            if (++calls === 1) {
              return Promise.reject(new Error("terminated"));
            }
            const first = new URL(url).searchParams.get("startIndex") === "0";
            return Promise.resolve(reply(first && url.includes("DepthArea_A") ? [area] : []));
          }
        };
      };
      const d = {
        url: "https://wfs.test/wfs",
        bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
        now: new Date("2026-10-18T07:00:00Z")
      };
      const once = breaking();
      await expect(
        downloadWfsCell({ ...d, fetch: once.fetch, dir: path.join(TMP, "once") })
      ).rejects.toThrow("terminated");
      const again = breaking();
      const counts = await downloadWfsCell({
        ...d,
        fetch: again.fetch,
        dir: path.join(TMP, "again"),
        retry: true
      });
      expect(counts.depthAreas).toBe(1);
      expect(again.calls()).toBeGreaterThan(once.calls());
    } finally {
      limits.retryPauseMs = pause;
    }
  });

  test("an HTTP error or an oversize box fails and leaves the previous cell", async () => {
    const dir = path.join(TMP, "kept");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "marker"), "old");
    const failing: WfsFetch = () =>
      Promise.resolve({ ok: false, status: 503, text: () => Promise.resolve("") });
    const d = { url: "https://wfs.test/wfs", dir, now: new Date() };
    await expect(
      downloadWfsCell({ ...d, fetch: failing, bbox: [21.95, 59.95, 22.05, 60.05] })
    ).rejects.toThrow("rajoitettu:DepthArea_A: HTTP 503");
    await expect(downloadWfsCell({ ...d, fetch: failing, bbox: [20, 59, 23, 61] })).rejects.toThrow(
      /at most/
    );
    expect(fs.readFileSync(path.join(dir, "marker"), "utf8")).toBe("old");
  });

  test("the FTIA's fairway areas swept to a depth are the cell's dredged areas at that depth", async () => {
    const fairway = (id: number, swept?: number) => ({
      type: "Feature",
      geometry: {
        type: "Polygon",
        coordinates: [
          [
            [21.98, 59.99],
            [22.02, 59.99],
            [22.02, 60.01],
            [21.98, 60.01],
            [21.98, 59.99]
          ]
        ]
      },
      properties: { id, ...(swept !== undefined && { haraussyvyys: swept }) }
    });
    const square = fairway(0).geometry.coordinates;
    const malformed = [
      { type: "Polygon", coordinates: null },
      { type: "Polygon", coordinates: [] },
      { type: "Polygon", coordinates: [square[0]?.slice(0, 3)] },
      { type: "Polygon", coordinates: [[...(square[0] ?? []).slice(0, 4), ["22", 60]]] },
      { type: "Polygon", coordinates: [[...(square[0] ?? []).slice(0, 4), [22, null]]] },
      { type: "MultiPolygon", coordinates: [square, []] },
      { type: "MultiPolygon", coordinates: square }
    ].map((geometry, i) => ({ ...fairway(10 + i, 2.7), geometry }));
    const LINES = "vesivaylatiedot:navigointilinjat_uusi";
    const AREAS = "vesivaylatiedot:vaylaalueet_uusi";
    /** Requests to each of the FTIA's layers, by `typeNames`. */
    let asked = new Map<string, number>();
    const fetch =
      (ftia: "ok" | "down" | "breaks once"): WfsFetch =>
      (url) => {
        if (url.startsWith("https://ftia.test/")) {
          const q = new URL(url).searchParams;
          const layer = q.get("typeNames") ?? "";
          const n = (asked.get(layer) ?? 0) + 1;
          asked.set(layer, n);
          // Each of its two layers' first request breaks off, as a dropped connection does.
          if (ftia === "down" || (ftia === "breaks once" && n === 1)) {
            return Promise.reject(new Error("ECONNREFUSED"));
          }
          const areas = layer === AREAS;
          // One swept to 2.7 m; one with no swept depth, which says nothing of the depth; and
          // malformed ones, which are left out.
          return Promise.resolve(
            reply(areas ? pageOf(url, [fairway(1, 2.7), fairway(2), ...malformed]) : [])
          );
        }
        return Promise.resolve(
          reply(url.includes("DepthArea_A") && url.includes("startIndex=0") ? [area] : [])
        );
      };
    const dir = path.join(TMP, "FI1WFS01");
    const d = {
      url: "https://wfs.test/wfs",
      linesUrl: "https://ftia.test/ows",
      bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
      dir,
      now: new Date("2026-10-18T07:00:00Z"),
      catzoc: 3
    };
    await expect(downloadWfsCell({ ...d, fetch: fetch("ok") })).resolves.toMatchObject({
      dredgedAreas: 1
    });
    const dredged = readCellDirectory(dir, 0).features.filter(
      (f) => f.role === "depth" && f.dredged
    );
    expect(dredged).toEqual([expect.objectContaining({ depth: 2.7, lnam: "FTIA-VA-1" })]);
    // Swept to that depth too: the guarantee is a sweep's (SWPARE beside the DRGARE).
    const sweeps = readCellDirectory(dir, 0).features.filter((f) => f.role === "swept");
    expect(sweeps).toEqual([expect.objectContaining({ depth: 2.7, lnam: "FTIA-VA-1" })]);
    // Without the FTIA's WFS the depth areas stand alone: never deeper.
    await expect(downloadWfsCell({ ...d, fetch: fetch("down") })).resolves.toMatchObject({
      depthAreas: 1,
      dredgedAreas: 0
    });
    // A download that asks for it tries a layer that broke off again, and keeps its sweeps.
    const limits = WFS_LIMITS as { retryPauseMs: number };
    const pause = limits.retryPauseMs;
    limits.retryPauseMs = 0;
    try {
      asked = new Map();
      await expect(
        downloadWfsCell({ ...d, fetch: fetch("breaks once"), retry: true })
      ).resolves.toMatchObject({ dredgedAreas: 1 });
      expect(asked.get(AREAS)).toBeGreaterThanOrEqual(2);
      expect(asked.get(LINES)).toBeGreaterThanOrEqual(2);
      // The swept depth of the area tried again is kept.
      const kept = readCellDirectory(dir, 0).features.filter((f) => f.role === "swept");
      expect(kept).toEqual([expect.objectContaining({ depth: 2.7, lnam: "FTIA-VA-1" })]);
      asked = new Map();
      await expect(downloadWfsCell({ ...d, fetch: fetch("breaks once") })).resolves.toMatchObject({
        dredgedAreas: 0
      });
      expect(asked.get(AREAS)).toBe(1);
    } finally {
      limits.retryPauseMs = pause;
    }
  });

  test("a fairway gap is bridged apart from the depths, and only where its line and areas state one reference level", async () => {
    const at = (x0: number, x1: number): number[][][] => [
      [
        [x0, 59.9998],
        [x1, 59.9998],
        [x1, 60.0002],
        [x0, 60.0002],
        [x0, 59.9998]
      ]
    ];
    // Two areas of a fairway about 80 m apart, and its line through both: as the FTIA sends them.
    const fairway = (id: number, x0: number, x1: number, vertaustaso: string) => ({
      type: "Feature",
      geometry: { type: "Polygon", coordinates: at(x0, x1) },
      properties: { id, haraussyvyys: 2.7, vertaustaso }
    });
    const line = {
      type: "Feature",
      geometry: {
        type: "LineString",
        coordinates: [
          [21.975, 60],
          [22.005, 60]
        ]
      },
      properties: {
        navigointilinjaid: 1,
        mitoitussyvays: 2.1,
        haraussyvyys: 2.7,
        vertaustaso: "MW2020"
      }
    };
    const fetch =
      (second: string): WfsFetch =>
      (url) => {
        const q = new URL(url).searchParams;
        const first = q.get("startIndex") === "0";
        if (url.startsWith("https://ftia.test/")) {
          const areas = q.get("typeNames") === "vesivaylatiedot:vaylaalueet_uusi";
          const sent = areas
            ? [fairway(1, 21.98, 21.99, "MW2020"), fairway(2, 21.9915, 22.0, second)]
            : [line];
          return Promise.resolve(reply(pageOf(url, sent)));
        }
        return Promise.resolve(reply(url.includes("DepthArea_A") && first ? [area] : []));
      };
    const dir = path.join(TMP, "FI1WFS01");
    const d = {
      url: "https://wfs.test/wfs",
      linesUrl: "https://ftia.test/ows",
      bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
      dir,
      now: new Date("2026-10-18T07:00:00Z")
    };
    const cell = () => readCellDirectory(dir, 0);
    const sweeps = () =>
      cell()
        .features.filter((f) => f.role === "swept" || (f.role === "depth" && f.dredged))
        .map((f) => `${f.objectClass} ${String(f.lnam)}`)
        .sort();
    const strips = () =>
      cell()
        .rules.filter((f) => f.objectClass === "FAIRWAYGAP")
        .map((f) => ({ lnam: f.lnam, depth: f.depth }));
    await downloadWfsCell({ ...d, fetch: fetch("MW2020") });
    // The strip is no depth of the cell: only a pilotage check reads it (`engine/gap-strips.ts`).
    const areas = ["DRGARE FTIA-VA-1", "DRGARE FTIA-VA-2", "SWPARE FTIA-VA-1", "SWPARE FTIA-VA-2"];
    expect(sweeps()).toEqual(areas);
    expect(strips()).toEqual([{ lnam: "FTIA-GAP-FTIA-VA-1-FTIA-VA-2", depth: 2.7 }]);
    await downloadWfsCell({ ...d, fetch: fetch("MW2005") });
    expect(sweeps()).toEqual(areas);
    expect(strips()).toEqual([]);
  });

  describe("with a count from a hits request, pages are read side by side", () => {
    const BOX: [number, number, number, number] = [21.95, 59.95, 22.05, 60.05];
    const numbered = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        ...sounding,
        id: `Sounding_P.${i}`,
        properties: { ...sounding.properties, IDENTIFIER: `S${i}` }
      }));
    /** A server holding `soundings` that answers hits, and pages by startIndex and count. */
    const server = (
      soundings: unknown[],
      o: { matched?: number; ignoreStart?: boolean; pageMatched?: number; countOnce?: boolean } = {}
    ) => {
      const log = { urls: [] as string[], inFlight: 0, maxInFlight: 0 };
      const fetch: WfsFetch = async (url) => {
        log.urls.push(url);
        log.inFlight++;
        log.maxInFlight = Math.max(log.maxInFlight, log.inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        log.inFlight--;
        const q = new URL(url).searchParams;
        const all = url.includes("Sounding_P") ? soundings : [];
        if (q.get("resultType") === "hits") {
          const text = `<wfs:FeatureCollection numberMatched="${url.includes("Sounding_P") ? (o.matched ?? all.length) : 0}" numberReturned="0"/>`;
          return { ok: true, status: 200, text: () => Promise.resolve(text) };
        }
        const start = o.ignoreStart ? 0 : Number(q.get("startIndex"));
        const page = all.slice(start, start + Number(q.get("count")));
        const counted = o.pageMatched !== undefined && (!o.countOnce || start === 0);
        return reply(page, counted ? { numberMatched: o.pageMatched } : {});
      };
      return { fetch, log };
    };
    const download = (fetch: WfsFetch, dir: string) =>
      downloadWfsCell({
        fetch,
        url: "https://wfs.test/wfs",
        bbox: BOX,
        dir: path.join(TMP, dir),
        now: new Date()
      });

    test("every feature is read once, in order, with at most `concurrency` requests at once", async () => {
      // Each of the four runs needs two pages.
      const n = 4 * WFS_LIMITS.pageSize + 7;
      const { fetch, log } = server(numbered(n));
      await expect(download(fetch, "counted")).resolves.toMatchObject({ soundings: n });
      expect(log.maxInFlight).toBeLessThanOrEqual(WFS_LIMITS.concurrency);
      const pages = log.urls
        .map((u) => new URL(u).searchParams)
        .filter((q) => q.get("typeNames") === "rajoitettu:Sounding_P" && q.has("startIndex"));
      expect(pages.every((q) => q.get("sortBy") === "IDENTIFIER")).toBe(true);
      expect(pages.every((q) => Number(q.get("count")) <= WFS_LIMITS.pageSize)).toBe(true);
      const written = JSON.parse(
        fs.readFileSync(path.join(TMP, "counted", "SOUNDG.geojson"), "utf8")
      ) as { features: { properties: { LNAM: string } }[] };
      expect(written.features.map((f) => f.properties.LNAM)).toEqual(
        Array.from({ length: n }, (_, i) => `S${i}`)
      );
    });

    test("a count above maxFeatures is refused before any page is fetched", async () => {
      const { fetch, log } = server([], { matched: WFS_LIMITS.maxFeatures + 1 });
      await expect(download(fetch, "too-many")).rejects.toThrow(
        `more than ${WFS_LIMITS.maxFeatures} features`
      );
      expect(log.urls.every((u) => new URL(u).searchParams.get("resultType") === "hits")).toBe(
        true
      );
    });

    test("fewer features than counted fail the download", async () => {
      const { fetch } = server(numbered(10), { matched: 12 });
      await expect(download(fetch, "short")).rejects.toThrow(
        "rajoitettu:Sounding_P: 10 features read, 12 matched"
      );
    });

    test("a server that ignores startIndex fails, its pages not joining", async () => {
      const { fetch } = server(numbered(400), { ignoreStart: true });
      await expect(download(fetch, "repeated")).rejects.toThrow(
        "rajoitettu:Sounding_P: the pages do not join"
      );
    });

    test("read page by page with no count from hits, repeated pages or a short count fail", async () => {
      // The hits answer has no number: the pages' own numberMatched is all there is.
      const n = WFS_LIMITS.pageSize;
      const repeating = server(numbered(n), {
        matched: NaN,
        ignoreStart: true,
        pageMatched: 3 * n
      });
      await expect(download(repeating.fetch, "sequential-repeated")).rejects.toThrow(
        "rajoitettu:Sounding_P: the pages do not join"
      );
      const short = server(numbered(n + 3), { matched: NaN, pageMatched: n + 5 });
      await expect(download(short.fetch, "sequential-short")).rejects.toThrow(
        `rajoitettu:Sounding_P: ${n + 3} features read, ${n + 5} matched`
      );
      // Only the first page reports the count: the pages after it, the empty one included, are
      // held to it all the same.
      const once = server(numbered(n + 3), { matched: NaN, pageMatched: n + 5, countOnce: true });
      await expect(download(once.fetch, "sequential-once")).rejects.toThrow(
        `rajoitettu:Sounding_P: ${n + 3} features read, ${n + 5} matched`
      );
      const whole = server(numbered(n + 3), { matched: NaN, pageMatched: n + 3 });
      await expect(download(whole.fetch, "sequential")).resolves.toMatchObject({
        soundings: n + 3
      });
    });
  });

  describe("page bodies are streamed with a byte cap and an idle timeout", () => {
    const BOX: [number, number, number, number] = [21.95, 59.95, 22.05, 60.05];
    const download = (fetch: WfsFetch, dir: string, signal?: AbortSignal) =>
      downloadWfsCell({
        fetch,
        url: "https://wfs.test/wfs",
        bbox: BOX,
        dir: path.join(TMP, dir),
        now: new Date(),
        signal
      });
    /** A body sending `chunks` pieces of `text`, each `everyMs` apart, then open or closed. */
    const streamed = (text: string, chunks: number, everyMs: number, close = true) => {
      const bytes = new TextEncoder().encode(text);
      let sent = 0;
      // A download that fails or stops cancels every layer's stream, some with a piece due.
      let cancelled = false;
      return new ReadableStream<Uint8Array>({
        pull: (c) =>
          new Promise<void>((resolve) => {
            if (sent === chunks) {
              if (close) {
                c.close();
              }
              return;
            }
            setTimeout(() => {
              if (!cancelled) {
                const step = Math.ceil(bytes.length / chunks);
                c.enqueue(bytes.subarray(sent * step, (sent + 1) * step));
                sent++;
              }
              resolve();
            }, everyMs);
          }),
        cancel: () => {
          cancelled = true;
        }
      });
    };
    const body = (stream: ReadableStream<Uint8Array>) => ({
      ok: true,
      status: 200,
      body: stream,
      text: () => Promise.reject(new Error("read the body stream instead"))
    });
    const empty = () => JSON.stringify({ type: "FeatureCollection", features: [] });

    afterEach(() => jest.useRealTimers());

    test("a page larger than the cap fails the download and leaves the previous cell", async () => {
      const dir = path.join(TMP, "capped-page");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "marker"), "old");
      // 1 MB chunks of one shared buffer, never closed: only the cap ends it.
      const mb = new Uint8Array(2 ** 20).fill(32);
      let cancelled = false;
      const huge = () =>
        new ReadableStream<Uint8Array>({
          pull: (c) => c.enqueue(mb),
          cancel: () => {
            cancelled = true;
          }
        });
      await expect(download(() => Promise.resolve(body(huge())), "capped-page")).rejects.toThrow(
        `rajoitettu:DepthArea_A: page larger than ${WFS_LIMITS.maxPageBytes / 2 ** 20} MB; use a smaller box`
      );
      expect(cancelled).toBe(true);
      expect(fs.readFileSync(path.join(dir, "marker"), "utf8")).toBe("old");
    });

    test("a body that stops sending fails after the idle timeout", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
      const running = download(
        () => Promise.resolve(body(streamed('{"type":"FeatureCollection",', 2, 10, false))),
        "idle"
      );
      const failed = expect(running).rejects.toThrow(
        `rajoitettu:DepthArea_A: no data for ${WFS_LIMITS.idleTimeoutMs / 1000} s`
      );
      await jest.advanceTimersByTimeAsync(WFS_LIMITS.idleTimeoutMs + 100);
      await failed;
    });

    test("a server that does not answer at all fails after the idle timeout", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
      // Ignores the signal, as a hung proxy might.
      const running = download(() => new Promise(() => undefined), "silent");
      const failed = expect(running).rejects.toThrow(
        `rajoitettu:DepthArea_A: no data for ${WFS_LIMITS.idleTimeoutMs / 1000} s`
      );
      await jest.advanceTimersByTimeAsync(WFS_LIMITS.idleTimeoutMs + 100);
      await failed;
    });

    test("a slow body that keeps sending is read to the end, however long it takes", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
      const text = JSON.stringify({ type: "FeatureCollection", features: [area] });
      // 12 pieces 20 s apart: 4 minutes for the page, never 30 s without data.
      const fetch: WfsFetch = (url) =>
        Promise.resolve(
          url.includes("DepthArea_A") && new URL(url).searchParams.get("startIndex") === "0"
            ? body(streamed(text, 12, 20_000))
            : body(streamed(empty(), 1, 0))
        );
      const running = download(fetch, "slow");
      // The page from index 0 twice: the first, and the one that confirms its lone feature.
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      await expect(running).resolves.toMatchObject({ depthAreas: 1 });
    });

    test("stop aborts a body being read without the idle reason", async () => {
      const stop = new AbortController();
      const running = download(
        () => Promise.resolve(body(streamed("{", 2, 5, false))),
        "stopped",
        stop.signal
      );
      setTimeout(() => stop.abort(new Error("aborted")), 30);
      await expect(running).rejects.toThrow("aborted");
    });
  });
});

describe("a layer read page by page, with no count from hits", () => {
  // Pages of 1 to 8 features: the request budget (tested above) is not what these read to.
  const limits = WFS_LIMITS as { minNewPerPage: number };
  const minNew = limits.minNewPerPage;
  beforeAll(() => {
    limits.minNewPerPage = 1;
  });
  afterAll(() => {
    limits.minNewPerPage = minNew;
  });
  /**
   * A server of `n` features that answers at most `perPage` to a page, numberMatched `count`
   * on the requests `reports` picks (cycled); `reported` records whether a page it served
   * carried the count.
   */
  const pager = (n: number, perPage: number, count: number, reports: boolean[]) => {
    let requests = 0;
    const seen = { reported: false };
    const fetch: WfsFetch = (url) => {
      const q = new URL(url).searchParams;
      if (q.get("resultType") === "hits") {
        const text = "<wfs:FeatureCollection/>";
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
      }
      const start = Number(q.get("startIndex"));
      const size = Math.max(0, Math.min(perPage, Number(q.get("count")), n - start));
      const page = Array.from({ length: size }, (_, i) => ({
        type: "Feature",
        id: `f${start + i}`,
        geometry: null,
        properties: null
      }));
      const counts = reports[requests++ % reports.length] === true;
      seen.reported ||= counts;
      return Promise.resolve(reply(page, counts ? { numberMatched: count } : {}));
    };
    return { fetch, seen };
  };
  const request = (fetch: WfsFetch) => ({
    fetch,
    base: "https://wfs.test/wfs",
    typeName: "rajoitettu:Sounding_P",
    bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
    limit: limiter(1)
  });
  /** The ids read, or the error's message. */
  const outcome = (p: Promise<WfsFeature[]>): Promise<string[] | string> =>
    p.then(
      (features) => features.map((f) => String(f.id)),
      (err: unknown) => (err instanceof Error ? err.message : String(err))
    );

  test("a stable layer of maxFeatures features is read whole under a 500-feature page cap", async () => {
    const n = WFS_LIMITS.maxFeatures;
    const ids = Array.from({ length: n }, (_, i) => `f${i}`);
    const capped =
      (counted: boolean): WfsFetch =>
      (url) => {
        const q = new URL(url).searchParams;
        const start = Number(q.get("startIndex"));
        const text =
          q.get("resultType") === "hits"
            ? `<wfs:FeatureCollection${counted ? ` numberMatched="${n}"` : ""}/>`
            : JSON.stringify({
                type: "FeatureCollection",
                numberMatched: n,
                features: ids
                  .slice(start, start + Math.min(500, Number(q.get("count"))))
                  .map((id) => ({ type: "Feature", id, geometry: null, properties: null }))
              });
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
      };
    for (const counted of [true, false]) {
      const got = await fetchLayer(request(capped(counted)));
      expect(got.length === n && got.every((f, i) => f.id === ids[i])).toBe(true);
    }
  });

  test("both paging paths read to a page with nothing new, held to the last count a page reported", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 1, max: 8 }),
        fc.integer({ min: 0, max: 45 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 4 }),
        async (n, perPage, count, reports) => {
          const one = pager(n, perPage, count, reports);
          const layer = await outcome(fetchLayer(request(one.fetch)));
          const two = pager(n, perPage, count, reports);
          const paged: WfsFeature[] = [];
          const each = await outcome(
            forEachPage(request(two.fetch), 100, (features) => paged.push(...features)).then(
              () => paged
            )
          );
          const ids = (k: number): string[] => Array.from({ length: k }, (_, i) => `f${i}`);
          const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
          let right: boolean;
          if (perPage === 1 && n > 1) {
            // A page of one feature repeats the last one read and holds nothing new: told from
            // the end by the index past it, never read as a layer of one.
            right = typeof layer === "string" && layer.includes("one feature a page");
          } else if (!one.seen.reported || count === n) {
            right = same(layer, ids(n));
          } else {
            // Short of the count or over it: failed, whichever pages reported it. Over it, the
            // features past the count are not dropped.
            right = layer === `rajoitettu:Sounding_P: ${n} features read, ${count} matched`;
          }
          return right && same(each, layer) && one.seen.reported === two.seen.reported;
        }
      ),
      { numRuns: 300 }
    );
  });
});
