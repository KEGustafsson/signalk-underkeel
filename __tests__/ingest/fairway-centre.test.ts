import fs from "fs";
import os from "os";
import path from "path";
import { readCellDirectory } from "../../src/ingest/cell-reader";
import {
  CENTRE_CELL,
  FAIRWAY_LINE_INFORM,
  FAIRWAY_LINES,
  fairwayCentreLines,
  simplify
} from "../../src/ingest/fairway-centre";
import { extent } from "../../src/ingest/fairway-grid";
import {
  ODC_CELL_NAME,
  odcCellLayers,
  tileBbox,
  writeOdcCell,
  writeStagedTile
} from "../../src/ingest/odc";
import type { Bbox } from "../../src/ingest/wfs";
import type { LonLatPoint } from "../helpers/mvt-encode";
import { encodeTile } from "../helpers/mvt-encode";

/**
 * The centre lines of a cell's fairway areas (`ingest/fairway-centre.ts`): Open Data Charts carry
 * the areas but no navigation lines, and a planner threads a fairway a few tens of metres wide
 * only along a line. Distances in a local plane: metres east and north of LAT0, LON0.
 */

const LON0 = 22.2;
const LAT0 = 60.25;
const KX = 111_320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 111_320;
const ll = (x: number, y: number): number[] => [LON0 + x / KX, LAT0 + y / KY];
const xy = (p: readonly number[]): [number, number] => [
  ((p[0] as number) - LON0) * KX,
  ((p[1] as number) - LAT0) * KY
];
const rect = (x0: number, y0: number, x1: number, y1: number): number[][][] => [
  [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)]
];
const BOX: Bbox = [LON0 - 0.05, LAT0 - 0.05, LON0 + 0.05, LAT0 + 0.05];

/** Distance from p to segment a–b, metres. */
function toSegment(p: [number, number], a: [number, number], b: [number, number]): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l2 = dx * dx + dy * dy;
  const t = l2 === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2));
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

describe("fairway centre lines", () => {
  test("an L-shaped channel 22 m wide, cut in two pieces that overlap, has one line down its middle", () => {
    // East along y = 0 from x = 0 to 1000, then north along x = 1000 to y = 800; 22 m wide.
    const east = rect(0, -11, 1011, 11);
    const north = rect(989, -11, 1011, 800);
    const lines = fairwayCentreLines([east, north], BOX).map((l) => l.map(xy));
    // One line, or lines meeting end to end: every end but two is shared.
    const ends = lines.flatMap((l) => [l[0], l[l.length - 1]]).map((p) => (p as number[]).join());
    const once = ends.filter((e) => ends.indexOf(e) === ends.lastIndexOf(e));
    expect(once).toHaveLength(2);
    // Every point within a metre of the middle, away from the corner the line cuts.
    const off = lines
      .flat()
      .filter(([x, y]) => !(x > 960 && y < 40))
      .map(([x, y]) => (y < 40 ? Math.abs(y) : Math.abs(x - 1000)))
      .filter((d) => d > 1);
    expect(off).toEqual([]);
    // From near one end of the channel to near the other.
    const pts = lines.flat();
    expect(Math.min(...pts.map(([x]) => x))).toBeLessThan(3 * CENTRE_CELL);
    expect(Math.max(...pts.map(([, y]) => y))).toBeGreaterThan(800 - 3 * CENTRE_CELL);
  });

  test("three channels meeting share one point, and a spur the thinning leaves is pruned", () => {
    const lines = fairwayCentreLines([rect(-600, -15, 600, 15), rect(-15, 0, 15, 500)], BOX).map(
      (l) => l.map(xy)
    );
    expect(lines).toHaveLength(3);
    const ends = lines.flatMap((l) => [l[0], l[l.length - 1]]).map((p) => (p as number[]).join());
    const shared = ends.filter((e) => ends.filter((f) => f === e).length === 3);
    expect(new Set(shared).size).toBe(1);
    // Each line runs within 2 m of a channel's middle, but by the junction, which is left
    // where the thinning put it: within a square or so of the axes.
    const far = lines
      .flat()
      .filter(([x, y]) => Math.hypot(x, y) > 2 * CENTRE_CELL)
      .filter(
        (p) => Math.min(toSegment(p, [-600, 0], [600, 0]), toSegment(p, [0, 0], [0, 500])) > 2
      );
    expect(far).toEqual([]);
  });

  test("a channel round an island, an area with a hole, has a closed line round the hole", () => {
    // A square 400 m across with a hole 340 m across: a channel 30 m wide all round.
    const ring = [
      ...rect(0, 0, 400, 400),
      [ll(30, 30), ll(30, 370), ll(370, 370), ll(370, 30), ll(30, 30)]
    ];
    const lines = fairwayCentreLines([ring], BOX).map((l) => l.map(xy));
    expect(lines.length).toBeGreaterThan(0);
    // No end left alone: the lines close on themselves.
    const ends = lines.flatMap((l) => [l[0], l[l.length - 1]]).map((p) => (p as number[]).join());
    expect(ends.filter((e) => ends.indexOf(e) === ends.lastIndexOf(e))).toEqual([]);
    // Every point within 2 m of the channel's middle, the square 15–385, cut corners aside.
    const middle: [number, number][] = [
      [15, 15],
      [385, 15],
      [385, 385],
      [15, 385]
    ];
    const toMiddle = (p: [number, number]): number =>
      Math.min(...middle.map((a, i) => toSegment(p, a, middle[(i + 1) % 4] as [number, number])));
    const corner = ([x, y]: [number, number]): boolean =>
      Math.min(x, 400 - x) < 40 && Math.min(y, 400 - y) < 40;
    expect(lines.flat().filter((p) => !corner(p) && toMiddle(p) > 2)).toEqual([]);
    // And all the way round: each side's middle has a line within 2 m of it, so the hole lies
    // inside the closed line.
    const legs = lines.flatMap((l) => l.slice(1).map((b, i) => [l[i], b] as [number, number][]));
    const reached = ([x, y]: [number, number]): boolean =>
      legs.some(([a, b]) => toSegment([x, y], a as [number, number], b as [number, number]) < 2);
    expect(
      [
        [200, 15],
        [385, 200],
        [200, 385],
        [15, 200]
      ].every((p) => reached(p as [number, number]))
    ).toBe(true);
  });

  test("no areas, no lines", () => {
    expect(fairwayCentreLines([], BOX)).toEqual([]);
  });
});

describe("an Open Data Charts cell's fairway lines", () => {
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-fairway-centre-"));
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));
  const T = { z: 15, x: 18393, y: 9464 };
  const [w, s, e, n] = tileBbox(T);
  const at = (fx: number, fy: number): LonLatPoint => [w + (e - w) * fx, s + (n - s) * fy];
  const channel: LonLatPoint[] = [
    at(0.1, 0.48),
    at(0.9, 0.48),
    at(0.9, 0.52),
    at(0.1, 0.52),
    at(0.1, 0.48)
  ];
  const tile = {
    ...T,
    data: encodeTile(T, {
      DEPARE: [
        {
          polygon: [[[at(0, 0), at(1, 0), at(1, 1), at(0, 1), at(0, 0)]]],
          properties: { DRVAL1: 0, DRVAL2: 3 }
        }
      ],
      DRGARE: [{ polygon: [[channel]], properties: { DRVAL1: 2.7, LNAM: "ftia-fairway.1-e22n60" } }]
    })
  };

  test("are written as a recommended track that says it is derived", () => {
    const { layers } = odcCellLayers([tile], [w, s, e, n], new Date(0), 1);
    const lines = layers[FAIRWAY_LINES]?.features ?? [];
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((f) => f.geometry?.type === "LineString")).toBe(true);
    expect(lines[0]?.properties).toEqual({ INFORM: FAIRWAY_LINE_INFORM });
  });

  test("are read as one-way preference lines with no design draft", () => {
    const tiles = path.join(TMP, "tiles.bin");
    const fd = fs.openSync(tiles, "w");
    writeStagedTile(fd, tile);
    fs.closeSync(fd);
    const dir = path.join(TMP, ODC_CELL_NAME);
    writeOdcCell({ tiles, dir, bbox: [w, s, e, n], now: new Date(0).toISOString(), catzoc: 1 });
    const tracks = readCellDirectory(dir, 0).rules.filter((r) => r.objectClass === "RECTRC");
    expect(tracks.length).toBeGreaterThan(0);
    expect(tracks.every((r) => r.twoWay === undefined && r.designDraft === undefined)).toBe(true);
  });
});

describe("fairway centre line geometry", () => {
  test("the bounds of more vertices than a call takes as arguments", () => {
    const many: [number, number][] = Array.from({ length: 300_000 }, (_, i) => [i % 1000, i]);
    expect(extent(many)).toEqual([0, 0, 999, 299_999]);
  });

  test("a closed line keeps its shape when simplified, not a line of no length", () => {
    const loop: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
      [0, 100],
      [0, 0]
    ];
    const out = simplify(loop, 1);
    expect(out[0]).toEqual([0, 0]);
    expect(out[out.length - 1]).toEqual([0, 0]);
    expect(out).toEqual(
      expect.arrayContaining([
        [100, 0],
        [100, 100],
        [0, 100]
      ])
    );
  });
});
