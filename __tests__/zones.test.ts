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

  test("a region that cannot be read is reported, not skipped", async () => {
    const { zones, errors } = await loadZones(["ok", "bad", "missing"], (id) =>
      id === "ok"
        ? Promise.resolve({ feature: { geometry: { type: "Polygon", coordinates: [square] } } })
        : id === "bad"
          ? Promise.resolve({ feature: { geometry: { type: "Point", coordinates: [22, 60] } } })
          : Promise.reject(new Error("not found"))
    );
    expect(zones).toHaveLength(1);
    expect(errors).toEqual([
      "mooring zone bad: region bad has no valid Polygon or MultiPolygon geometry",
      "mooring zone missing: not found"
    ]);
  });

  test("a slow read never brings back the zones of before a later one", async () => {
    const region = { feature: { geometry: { type: "Polygon", coordinates: [square] } } };
    let answer: (region: unknown) => void = () => undefined;
    const slow = new Promise((resolve) => (answer = resolve));
    const chosen = ["home"];
    const seen: number[] = [];
    const watch = watchZones(
      () => chosen,
      () => (seen.length === 0 && chosen.length === 1 ? slow : Promise.resolve(region)),
      { setInterval: () => 1, clearInterval: () => undefined },
      ({ zones }) => seen.push(zones.length)
    );
    chosen.push("Nauvo");
    await watch.read();
    answer(region);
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
      (id) => Promise.resolve(regions[id]),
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
