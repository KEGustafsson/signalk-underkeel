import { loadZones, READ_ZONES_MS, watchZones, zonesFromRegion } from "../src/zones";

describe("mooring zones from Signal K regions", () => {
  const square = [
    [22, 60],
    [22.01, 60],
    [22.01, 60.01],
    [22, 60.01],
    [22, 60]
  ];

  test("a Polygon or MultiPolygon region gives one zone per outer ring", () => {
    expect(
      zonesFromRegion("r1", {
        name: "home",
        feature: { geometry: { type: "Polygon", coordinates: [square] } }
      })
    ).toEqual([{ name: "home", polygon: square.slice(0, -1), holes: [] }]);
    const multi = zonesFromRegion("r2", {
      feature: { geometry: { type: "MultiPolygon", coordinates: [[square], [square]] } }
    });
    expect(multi.map((z) => z.name)).toEqual(["r2", "r2"]);
  });

  test("holes cut out of a region are kept", () => {
    const hole = [
      [22.004, 60.004],
      [22.006, 60.004],
      [22.006, 60.006],
      [22.004, 60.004]
    ];
    const [zone] = zonesFromRegion("r3", {
      feature: { geometry: { type: "Polygon", coordinates: [square, hole] } }
    });
    expect(zone?.holes).toEqual([hole.slice(0, -1)]);
    expect(() =>
      zonesFromRegion("r4", {
        feature: { geometry: { type: "Polygon", coordinates: [square, [[22, 60]]] } }
      })
    ).toThrow(/no valid Polygon/);
  });

  test("a ring that is not closed is rejected, not cut short by a vertex", () => {
    // A square notched in to its centre: dropping the last point would fill the notch.
    const notched = [
      [22, 60],
      [22.02, 60],
      [22.02, 60.02],
      [22, 60.02],
      [22.01, 60.01]
    ];
    expect(() =>
      zonesFromRegion("r5", {
        feature: { geometry: { type: "Polygon", coordinates: [notched] } }
      })
    ).toThrow(/no valid Polygon/);
  });

  test("a region that cannot be read is reported, not skipped; one not there is no error", async () => {
    const polygon = { feature: { geometry: { type: "Polygon", coordinates: [square] } } };
    const point = { feature: { geometry: { type: "Point", coordinates: [22, 60] } } };
    const { zones, errors, missing } = await loadZones(["ok", "bad", "gone"], () =>
      Promise.resolve({ ok: polygon, bad: point, other: polygon })
    );
    expect(zones).toHaveLength(1);
    expect(errors).toEqual([
      "mooring zone bad: region bad has no valid Polygon or MultiPolygon geometry"
    ]);
    expect(missing).toEqual(["gone"]);
  });

  test("a server that gives no regions is an error, unless none is chosen", async () => {
    const down = () => Promise.reject(new Error("No provider for regions"));
    const nothing = { zones: [], missing: [] };
    const errors = ["mooring zones not read: No provider for regions"];
    expect(await loadZones(["home"], down)).toEqual({ ...nothing, errors });
    expect(await loadZones([], down)).toEqual({ ...nothing, errors: [] });
  });

  test("a region missing at two reads in a row was deleted; at one, its storage may be late", async () => {
    const home = { feature: { geometry: { type: "Polygon", coordinates: [square] } } };
    let regions: Record<string, unknown> = {};
    const seen: string[][] = [];
    const watch = watchZones(
      () => ["home"],
      () => Promise.resolve(regions),
      { setInterval: () => 1, clearInterval: () => undefined },
      ({ deleted }) => seen.push(deleted)
    );
    await new Promise((r) => setImmediate(r));
    for (regions of [{ home }, {}, {}]) {
      await watch.read();
    }
    expect(seen).toEqual([[], [], [], ["home"]]);
    watch.stop();
  });

  test("a slow read never brings back the zones of before a later one", async () => {
    const region = { feature: { geometry: { type: "Polygon", coordinates: [square] } } };
    const regions = { home: region, Nauvo: region };
    let answer: (regions: Record<string, unknown>) => void = () => undefined;
    const slow = new Promise<Record<string, unknown>>((resolve) => (answer = resolve));
    const chosen = ["home"];
    const seen: number[] = [];
    const watch = watchZones(
      () => chosen,
      () => (chosen.length === 1 ? slow : Promise.resolve(regions)),
      { setInterval: () => 1, clearInterval: () => undefined },
      ({ zones }) => seen.push(zones.length)
    );
    chosen.push("Nauvo");
    await watch.read();
    answer(regions);
    await new Promise((r) => setImmediate(r));
    expect(seen).toEqual([2]);
    watch.stop();
  });

  test("a region chosen or moved later counts at the next read, and none after the stop", async () => {
    const region = (name: string) => ({
      name,
      feature: { geometry: { type: "Polygon", coordinates: [square] } }
    });
    const regions: Record<string, unknown> = { a: region("home"), b: region("Nauvo") };
    const chosen = ["a"];
    const seen: string[][] = [];
    let tick: () => void = () => undefined;
    const clock = {
      setInterval: (fn: () => void, ms: number) => {
        expect(ms).toBe(READ_ZONES_MS);
        tick = fn;
        return 1;
      },
      clearInterval: jest.fn()
    };
    const flush = () => new Promise((r) => setImmediate(r));
    const watch = watchZones(
      () => chosen,
      () => Promise.resolve(regions),
      clock,
      ({ zones }) => seen.push(zones.map((z) => z.name))
    );
    await flush();
    chosen.push("b");
    await watch.read();
    regions.a = region("home, moved");
    tick();
    await flush();
    tick();
    watch.stop();
    await flush();
    expect(seen).toEqual([["home"], ["home", "Nauvo"], ["home, moved", "Nauvo"]]);
    expect(clock.clearInterval).toHaveBeenCalledWith(1);
  });
});
