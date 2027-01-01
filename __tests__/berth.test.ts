import fs from "fs";
import os from "os";
import path from "path";
import underkeel = require("../src/index");
import { haversine } from "../src/foundation/geo";
import type { LonLat } from "../src/foundation/geo";
import { CHARTS_PROVIDER_ID } from "../src/shared-enc";
import { installChartsProvider } from "./helpers/charts-provider";
import { CELLS, LAND, prepareFixtureIndex, seedFixtureIndex } from "./helpers/fixture-index";
import { fakeApp, fakeClock, fakeRouter, lastValue, navDelta, T0 } from "./helpers/plugin-harness";

/** `/berth`, the panel's "This is my berth" and "Remove my berth", from alarm to silence and back. */

beforeAll(prepareFixtureIndex);

interface ZoneStatus {
  offer: boolean;
  errors: string[];
  berth: string | null;
}

interface Region {
  name: string;
  description?: string;
  feature: { geometry: { type: string; coordinates: LonLat[][] } };
}

const box = (half: number, lon = LAND[0]): LonLat[] =>
  [-1, 1, 1, -1, -1].map((x, i): LonLat => [
    lon + x * half,
    LAND[1] + ([-1, -1, 1, 1, -1][i] ?? 0) * half
  ]);
const regionOf = (coordinates: LonLat[][]): Region => ({
  name: "Harbour",
  feature: { geometry: { type: "Polygon", coordinates } }
});

let dataDir: string;
beforeEach(() => (dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-berth-"))));
afterEach(() => fs.rmSync(dataDir, { recursive: true, force: true }));

/** The plugin started for a boat of 12 m lying on charted land, with `navigation.state`. */
function berthed(
  state: string | undefined,
  broken: { region?: true; save?: true; stopped?: true; remove?: true } = {}
) {
  const f = fakeApp(dataDir, {
    "design.draft": { value: { maximum: 2 } },
    "design.length": { value: { overall: 12 } }
  });
  /** A harbour the skipper chose before, a degree away. */
  const regions = new Map<string, Region>([["elsewhere", regionOf([box(0.004, LAND[0] + 1)])]]);
  const app = f.app as unknown as Record<string, unknown>;
  app.resourcesApi = {
    listResources: async () => Object.fromEntries(regions),
    setResource: async (_type: string, id: string, region: Region) => {
      if (broken.region) {
        throw new Error("no provider");
      }
      if (broken.stopped) {
        plugin.stop();
      }
      regions.set(id, region);
    },
    deleteResource: async (_type: string, id: string) => {
      if (broken.remove) {
        throw new Error("read-only");
      }
      regions.delete(id);
    }
  };
  if (broken.save) {
    app.savePluginOptions = (_c: object, cb: (err: Error | null) => void) => cb(new Error("full"));
  }
  const clock = fakeClock(T0);
  const plugin = underkeel(f.app, clock);
  const { router, call, post, del, levels } = fakeRouter();
  plugin.registerWithRouter?.(router as never);
  seedFixtureIndex(dataDir);
  const provider = installChartsProvider(CELLS);
  const settings = { chartsProvider: CHARTS_PROVIDER_ID, boxRadiusKm: 0, leafZoom: 18 };
  const restarts: object[] = [];
  plugin.start({ ...settings, mooringZones: ["elsewhere"] }, (c) => restarts.push(c));
  /** The charts change, which restarts the plugin with the settings it passes on to be saved. */
  const newCharts = (): object | undefined => {
    provider.emit("Test_Set");
    clock.advance(15_000);
    return restarts.at(-1);
  };
  const lie = (said = state, sog = 0): unknown => {
    clock.advance(1000);
    const nav = navDelta(LAND[0], LAND[1], sog, clock.now());
    const values = [
      ...(nav.updates[0]?.values ?? []),
      ...(said === undefined ? [] : [{ path: "navigation.state", value: said }])
    ];
    f.send({ ...nav, updates: [{ values }] } as never);
    clock.advance(1000);
    const n = lastValue(f.deltas, "notifications.navigation.underKeel") as Record<string, unknown>;
    return [n.state, ...(n.method as string[])];
  };
  const zones = () => (call("/v1/status").body as { mooringZones: ZoneStatus }).mooringZones;
  const offer = (): unknown => zones().offer;
  /** A minute later, the regions read again. */
  const minute = (): Promise<void> => {
    clock.advance(60_000);
    return new Promise((r) => setImmediate(r));
  };
  return { f, plugin, call, post, del, lie, offer, zones, newCharts, minute, regions, levels };
}

const ALARM = ["alarm", "visual", "sound"];
const SILENT = ["alert", "visual"];

test("marking the berth silences the alarm at once, is saved and drawn, and ends under way", async () => {
  const b = berthed("moored");
  expect([b.lie(), b.offer()]).toEqual([ALARM, true]);
  const { code, body } = await b.post("/v1/berth", {});
  expect(code).toBe(201);
  const { id, name } = body as { id: string; name: string };
  expect(name).toBe("Berth 2026-10-17");
  expect([b.lie(), b.offer()]).toEqual([SILENT, false]);
  expect(b.f.savedOptions.at(-1)).toMatchObject({ mooringZones: ["elsewhere", id] });
  // Asked for again, as by a double tap, it is the same area.
  expect(await b.post("/v1/berth", {})).toMatchObject({
    code: 409,
    body: { errors: ["the boat is in a silent area already"] }
  });
  expect(b.regions.size).toBe(2);
  // A closed ring 20 m past the 12 m hull on every side.
  const ring = b.regions.get(id)?.feature.geometry.coordinates[0] ?? [];
  expect(ring[0]).toEqual(ring.at(-1));
  expect(new Set(ring.map((c) => Math.round(haversine(LAND, c))))).toEqual(new Set([26]));
  expect(b.lie("motoring", 1.5)).toEqual(ALARM);
  expect(b.levels.get("POST /v1/berth")).toBe("readwrite");
  b.plugin.stop();
});

test("a marked berth outlives the restart that new charts bring", async () => {
  const b = berthed("moored");
  b.lie();
  const { id } = (await b.post("/v1/berth", {})).body as { id: string };
  expect(b.newCharts()).toMatchObject({ mooringZones: ["elsewhere", id] });
  b.plugin.stop();
});

test("a berth is removed where it was marked, and the alarm sounds again at once", async () => {
  const b = berthed("moored");
  b.lie();
  expect(b.zones().berth).toBeNull();
  const { id, name } = (await b.post("/v1/berth", {})).body as { id: string; name: string };
  expect([b.lie(), b.zones().berth]).toEqual([SILENT, name]);
  expect(await b.del("/v1/berth")).toEqual({ code: 200, body: { name } });
  expect([b.lie(), b.zones().berth, b.offer()]).toEqual([ALARM, null, true]);
  expect(b.regions.has(id)).toBe(false);
  expect(b.f.savedOptions.at(-1)).toMatchObject({ mooringZones: ["elsewhere"] });
  expect(b.f.errors).toEqual([]);
  expect((await b.del("/v1/berth")).code).toBe(409);
  expect(b.levels.get("DELETE /v1/berth")).toBe("readwrite");
  b.plugin.stop();
});

test("an area the skipper drew is not a berth to remove", async () => {
  const b = berthed("moored");
  b.regions.set("elsewhere", regionOf([box(0.004)]));
  await b.minute();
  expect([b.lie(), b.zones().berth]).toEqual([SILENT, null]);
  expect((await b.del("/v1/berth")).code).toBe(409);
  expect(b.regions.has("elsewhere")).toBe(true);
  b.plugin.stop();
});

test("a berth the server will not delete is silent no more, and the reply says why", async () => {
  const b = berthed("moored", { remove: true });
  b.lie();
  await b.post("/v1/berth", {});
  expect(await b.del("/v1/berth")).toEqual({
    code: 500,
    body: { errors: ["berth not removed: read-only"] }
  });
  expect(b.lie()).toEqual(ALARM);
  b.plugin.stop();
});

test("a berth whose removal cannot be saved is left as it was", async () => {
  const b = berthed("moored");
  b.lie();
  const { id } = (await b.post("/v1/berth", {})).body as { id: string };
  (b.f.app as { savePluginOptions: unknown }).savePluginOptions = (
    _c: object,
    cb: (err: Error) => void
  ) => cb(new Error("full"));
  expect(await b.del("/v1/berth")).toMatchObject({ code: 500 });
  expect([b.lie(), b.regions.has(id)]).toEqual([SILENT, true]);
  b.plugin.stop();
});

test("an area deleted on the plotter brings the alarm back and is forgotten, with no error", async () => {
  const b = berthed("moored");
  b.lie();
  const { id } = (await b.post("/v1/berth", {})).body as { id: string };
  expect(b.lie()).toEqual(SILENT);
  b.regions.delete(id);
  const saves = b.f.savedOptions.length;
  await b.minute();
  expect(b.lie()).toEqual(ALARM);
  await b.minute();
  expect([b.zones().errors, b.f.errors]).toEqual([[], []]);
  // The next save leaves it out, here the one new charts bring. The plugin makes none of its own.
  expect(b.f.savedOptions).toHaveLength(saves);
  expect(b.newCharts()).toMatchObject({ mooringZones: ["elsewhere"] });
  b.plugin.stop();
});

test("a boat in a hole cut out of a silent area has a berth of its own to mark", async () => {
  const b = berthed("moored");
  b.regions.set("elsewhere", regionOf([box(0.004), box(0.002)]));
  await b.minute();
  expect([b.lie(), b.offer()]).toEqual([ALARM, true]);
  expect((await b.post("/v1/berth", {})).code).toBe(201);
  b.plugin.stop();
});

test.each([
  ["under way", "motoring"],
  ["of no known state", undefined]
])("a boat %s has no berth to mark", async (_what, state) => {
  const b = berthed(state);
  expect([b.lie(), b.offer()]).toEqual([ALARM, false]);
  expect(await b.post("/v1/berth", {})).toMatchObject({
    code: 409,
    body: { errors: ["navigation.state is not moored"] }
  });
  expect(b.regions.size).toBe(1);
  expect(b.f.savedOptions.at(-1)).toMatchObject({ mooringZones: ["elsewhere"] });
  b.plugin.stop();
});

test.each([
  ["the server takes no region", { region: true } as const, "no provider"],
  ["the settings cannot be saved", { save: true } as const, "full"]
])("the alarm goes on when %s, and the reply says why", async (_what, broken, why) => {
  const b = berthed("moored", broken);
  b.lie();
  expect(await b.post("/v1/berth", {})).toMatchObject({
    code: 500,
    body: { errors: [`berth not saved: ${why}`] }
  });
  expect([b.lie(), b.offer()]).toEqual([ALARM, true]);
  b.plugin.stop();
});

test("with no position there is no berth to mark, and a body that is not JSON is refused", async () => {
  const b = berthed("moored");
  expect(await b.post("/v1/berth", {})).toMatchObject({
    code: 409,
    body: { errors: ["no position"] }
  });
  const form = { "content-type": "application/x-www-form-urlencoded" };
  expect((await b.post("/v1/berth", {}, form)).code).toBe(415);
  b.plugin.stop();
});

test("a plugin stopped while a berth is marked leaves the saved settings alone", async () => {
  const b = berthed("moored", { stopped: true });
  b.lie();
  const before = b.f.savedOptions.length;
  expect(await b.post("/v1/berth", {})).toMatchObject({ code: 500 });
  expect(b.f.savedOptions).toHaveLength(before);
});

test("a plugin stopped while its settings are being saved does not get them back", async () => {
  const b = berthed("moored");
  b.lie();
  (b.f.app as { savePluginOptions: unknown }).savePluginOptions = (_c: object, cb: () => void) => {
    b.plugin.stop();
    cb();
  };
  await b.post("/v1/berth", {});
  expect(b.call("/v1/settings").code).toBe(503);
});

test("a plugin that is not started has nothing to mark or remove", async () => {
  const { router, post, del } = fakeRouter();
  underkeel(fakeApp(dataDir).app, fakeClock(T0)).registerWithRouter?.(router as never);
  expect((await post("/v1/berth", {})).code).toBe(503);
  expect((await del("/v1/berth")).code).toBe(503);
});
