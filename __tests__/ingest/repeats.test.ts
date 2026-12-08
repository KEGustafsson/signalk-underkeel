import { Repeats } from "../../src/ingest/repeats";
import type { GeoJsonFeature } from "../../src/ingest/s57-geojson";

const sounding = (x: number, y: number, RCID: number): GeoJsonFeature => ({
  type: "Feature",
  geometry: { type: "Point", coordinates: [x, y] },
  properties: { DEPTH: 1.2, RCID }
});

describe("repeats", () => {
  test("soundings of one depth at distinct positions are compared with nothing", () => {
    const r = new Repeats();
    const n = 20_000;
    const kept = Array.from({ length: n }, (_, i) =>
      r.once("SOUNDG", sounding(22 + i * 1e-5, 60, i))
    ).filter((f) => f !== null);
    // Each copy is compared with the one feature at its position.
    const copies = Array.from({ length: n }, (_, i) =>
      r.once("SOUNDG", sounding(22 + i * 1e-5, 60, n + i))
    ).filter((f) => f !== null);
    expect([kept.length, copies.length, r.count, r.compared]).toEqual([n, 0, n, n]);
  });

  test("a feature with no position is kept and compared with nothing", () => {
    const r = new Repeats();
    const bare: GeoJsonFeature = { type: "Feature", geometry: null, properties: { DEPTH: 1 } };
    expect([r.once("SOUNDG", bare), r.once("SOUNDG", bare), r.compared]).toEqual([bare, bare, 0]);
  });

  test("a MultiPoint loses the points seen before, and is left out when it has none left", () => {
    const r = new Repeats();
    const group = (coordinates: number[][], RCID: number): GeoJsonFeature => ({
      type: "Feature",
      geometry: { type: "MultiPoint", coordinates },
      properties: { DEPTH: 1.2, RCID }
    });
    const p = [22, 60];
    const q = [22.01, 60];
    expect(r.once("SOUNDG", group([q], 1))?.geometry?.coordinates).toEqual([q]);
    expect(r.once("SOUNDG", group([p, q], 2))?.geometry?.coordinates).toEqual([p]);
    expect(r.once("SOUNDG", group([q, p], 3))).toBeNull();
    // Another depth at the same point is another sounding.
    const deeper = { ...group([q], 4), properties: { DEPTH: 2.4, RCID: 4 } };
    expect(r.once("SOUNDG", deeper)).toBe(deeper);
  });
});
