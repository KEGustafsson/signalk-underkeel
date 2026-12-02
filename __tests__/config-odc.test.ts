import { parseConfig } from "../src/config";

describe("Open Data Charts configuration", () => {
  test("off until switched on, with survey quality C unless set", () => {
    expect(parseConfig({}).openDataCharts).toBeUndefined();
    expect(parseConfig({ openDataCharts: {} }).openDataCharts).toBeUndefined();
    expect(parseConfig({ openDataCharts: { catzoc: "U" } }).openDataCharts).toBeUndefined();
    expect(parseConfig({ openDataCharts: { enabled: true } }).openDataCharts).toEqual({
      catzoc: 4,
      dredged: "all"
    });
    expect(parseConfig({ openDataCharts: { enabled: true, catzoc: "U" } }).openDataCharts).toEqual({
      catzoc: 6,
      dredged: "all"
    });
    expect(
      parseConfig({ openDataCharts: { enabled: true, catzoc: "Z" } }).openDataCharts?.catzoc
    ).toBe(4);
    expect(parseConfig({ openDataCharts: { enabled: false } }).openDataCharts).toBeUndefined();
    expect(parseConfig({ openDataCharts: false }).openDataCharts).toBeUndefined();
    // A name the lookup object inherits is no quality.
    expect(
      parseConfig({ openDataCharts: { enabled: true, catzoc: "constructor" } }).openDataCharts
    ).toEqual({
      catzoc: 4,
      dredged: "all"
    });
    expect(parseConfig({ wfs: { enabled: true, catzoc: "toString" } }).wfs?.catzoc).toBe(3);
  });

  test("which dredged and swept areas are read as dredged: all with a depth unless set", () => {
    const dredged = (v: unknown) =>
      parseConfig({ openDataCharts: { enabled: true, dredgedAreas: v } }).openDataCharts?.dredged;
    expect(dredged(undefined)).toBe("all");
    expect(dredged("all")).toBe("all");
    expect(dredged("none")).toBe("none");
    expect(dredged("everything")).toBe("all");
    // The former default, a list of fairway authorities, is read as the default now is.
    expect(dredged("authorities")).toBe("all");
  });
});
