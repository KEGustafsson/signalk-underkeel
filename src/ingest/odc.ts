import { append } from "../foundation/arrays";
import fs from "fs";
import type { Bbox } from "./wfs-fetch";
import type { GeoJsonFeature, GeoJsonFeatureCollection, GeoJsonGeometry } from "./s57-geojson";
import type { TileId } from "./mvt-decode";
import { decodeTile } from "./mvt-decode";
import { FAIRWAY_LINES } from "./fairway-centre";
import { odcLineLayers } from "./odc-gaps";
import { clipFeature } from "./odc-clip";
import { Repeats } from "./repeats";
import { chartedGaps, isFairwayLine, stitchLines, uncoveredAreas } from "./odc-lines";
import { FAIRWAY_GAP, RULE_LAYERS } from "./rule-features";
import { writeCell } from "./wfs";

/**
 * Optional depth source: Open Data Charts (github.com/dirkwa/open-data-charts), vector charts
 * built from open data (national surveys and models, EMODnet, OpenStreetMap) for waters
 * without free official ENC. signalk-charts-provider-simple downloads them as chart sets and
 * offers their tiles in-process (`charts-provider-tiles.ts`); the box service reads the tiles
 * of its box there, and the build process writes them as one cell directory in the GeoJSON
 * layer layout the cell reader parses. The charts are not for navigation, so the cell is
 * marked with `UK_SOURCE` and the index treats it as advisory, like the Traficom WFS cell
 * (plan §4.2): the look-ahead is never `normal` over it, route legs are never `ok` and the
 * overlay never draws `clear`.
 *
 * Its layers already carry S-57 object classes and attributes (`DEPARE` with `DRVAL1`,
 * `SOUNDG` with `DEPTH`, `OBSTRN` with `VALSOU`, `LNDARE`, `UNSARE`, …). Its coverage is the
 * tiles read, as the chart's own coverage gives them; its depths are below the chart datum of
 * each source, which the tiles do not state, so the cell states none and is read as on an
 * unknown datum (plan §4.5).
 */

export const ODC_SOURCE = "open-data-charts";
/** Named as band 1; advisory, so it ranks below every ENC band (`rank` in `pyramid-build.ts`). */
export const ODC_CELL_NAME = "OD1ODC01";
export const ODC_NOTICE =
  "depths from Open Data Charts: not for navigation; built from open data, no official survey quality";
/**
 * The zoom its tiles are read at. From z15 a unit holds every feature it draws deeper (the
 * soundings thinned per zoom keep the shoalest of each z15 square), its polygons are simplified
 * to well under a metre and none is dropped as tiny; a 10 km box at 50° reads about 700 tiles.
 */
export const ODC_ZOOM = 15;

/**
 * The widest gap between the cell's areas read as a seam, in steps of the coarsest grid its tiles
 * are drawn on (a tile's width over its layers' extent, Mercator metres): each tile's areas are
 * simplified on that grid apart, and where a depth area was cut along a fairway the two outlines
 * lie up to a few steps apart. In the swept fairway into Stenskär a sliver under 0.2 m wide made
 * a 5 m tile of land and closed it, where the Traficom WFS cell, whose depth areas are not cut so,
 * has none. The charts draw their land (LNDARE), so a hairline between two areas is no skerry.
 * The cell states its seam in its DSID (`UK_SEAM`), so the reader takes it from the cell.
 */
export const SEAM_STEPS = 5;

/** The seam of a cell whose coarsest tile grid step is `step` Mercator metres. */
export const seamOfGrid = (step: number): number => SEAM_STEPS * step;

/** A tile's grid step, Mercator metres: its width at zoom `z` over `extent` units. */
export const gridStep = (z: number, extent: number): number =>
  (2 * Math.PI * 6378137) / 2 ** z / extent;

/**
 * How the cell is written from the tiles: raised whenever a change makes the cell of the same
 * tiles hold something else, so a box or planning index built with an earlier one is built
 * again rather than read back (`odc-box.ts`, `planning-restore.ts`). 2: areas overlap along tile
 * edges (SEAM_OVERLAP) and an authority's fairway is a dredged area. 3: the
 * centre lines of the dredged and swept areas (`ingest/fairway-centre.ts`): the charts carry no
 * navigation lines, and a swept fairway a few tens of metres wide is planned through only along one.
 * 4: the lines across a dredged fairway's gaps and their strips (`ingest/odc-gaps.ts`). 5: the
 * index reads gaps up to the cell's seam (SEAM_STEPS of its tiles' grid) between its areas as seams.
 * 6: a dredged or swept area is read as dredged by its class and stated depth (`readAsDredged`),
 * in any country's charts, no longer by a list of fairway authorities. 7: the charts' own rule
 * and line objects (bridges, overhead cables, restricted areas, traffic lanes, anchorages,
 * leading lines, tracks), a fairway authority's navigation lines among the tracks as `NAVLINE`
 * (`ingest/odc-lines.ts`), and centre lines derived only where none runs. 8: conveyors and
 * aerial cableways (`CONVYR`) among the overhead objects. 9: a feature that repeats another
 * (`repeats.ts`) is written once, a point on a tile's edge is kept when the tile beside it is
 * not read, and a tile of version 1, on fewer than 1024 units or with a polygon that begins
 * with an interior ring is refused (`mvt-decode.ts`). The rewrite also rebuilds the indexes
 * that read every track's FAIRWAY_CLASS on the FTIA's scale, now read on its own objects alone.
 */
export const ODC_READING = 9;

/**
 * The S-57 layers of a tile the index uses; coverage and quality come from the box. Besides the
 * depths and dangers, the objects a leg is held to or a planner keeps to (`rule-features.ts`):
 * the charts carry bridges and overhead cables with their clearances, restricted areas, traffic
 * lanes, anchorages, leading lines and tracks where their sources chart them.
 */
export const ODC_LAYERS: ReadonlySet<string> = new Set([
  ...RULE_LAYERS.filter((l) => l !== FAIRWAY_GAP && l !== "NAVLINE"),
  "DEPARE",
  "DRGARE",
  "SWPARE",
  "SOUNDG",
  "UWTROC",
  "WRECKS",
  "OBSTRN",
  "LNDARE",
  "COALNE",
  "SLCONS",
  "PONTON",
  "FLODOC",
  "HULKES",
  "UNSARE"
]);

/** The S-57 classes of dredged and swept areas: each written by `readAsDredged`. */
const AS_DEPTH_AREA: ReadonlySet<string> = new Set(["DRGARE", "SWPARE"]);

/**
 * Which of the charts' dredged and swept areas are read as dredged areas (plan §4.2, decision
 * 2026-12-02): every one with a stated depth (the default), or none.
 */
export type OdcDredged = "all" | "none";
export const DEFAULT_DREDGED: OdcDredged = "all";

/**
 * Whether `f`, of a dredged or swept area layer, is read as a dredged area under `mode`: by what
 * the charts state of it, in any country's charts, never by who published it. An area the
 * charts class as dredged or swept with a depth (DRVAL1) is maintained or swept to that depth,
 * which replaces the depth area under it, as on an ENC (`spatial/give-way.ts`): in the Turku
 * archipelago the charts lay a 0 m depth area over a channel swept to 3.2 m. It is not written
 * as a swept area, so it keeps the cell's assumed survey quality and not a sweep's σ: its depth
 * may be below another reference level than the cell's, which states none (plan §4.2). One with
 * no depth states no guarantee and is read as a plain depth area, as is every one under "none",
 * where they only add caution (the shallowest depth wins).
 */
export function readAsDredged(f: GeoJsonFeature, mode: OdcDredged): boolean {
  const depth = f.properties?.DRVAL1;
  return mode === "all" && typeof depth === "number" && depth > 0;
}

/**
 * The cell layer a decoded feature of tile layer `name` is written to: a track the charts lay
 * out for a draft or a fairway class is a fairway's navigation line (`NAVLINE`, as the Traficom
 * WFS cell holds the FTIA's).
 */
function cellLayer(name: string, f: GeoJsonFeature, mode: OdcDredged): string {
  if (name === "RECTRC" && isFairwayLine(f)) {
    return "NAVLINE";
  }
  if (!AS_DEPTH_AREA.has(name)) {
    return name;
  }
  return readAsDredged(f, mode) ? "DRGARE" : "DEPARE";
}

/** A tile as Charts Provider served it, and where it lies. */
export interface StagedTile extends TileId {
  data: Uint8Array;
}

/** What one Open Data Charts cell holds. */
export interface OdcCounts {
  tiles: number;
  features: number;
  /** Tiles that did not decode, left out of the cell and its coverage. */
  skipped: number;
  /** Why the first of them did not, or why no cell was written at all. */
  error?: string;
}

const lonOf = (x: number, z: number): number => (x / 2 ** z) * 360 - 180;

function latOf(y: number, z: number): number {
  const m = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (Math.atan(Math.sinh(m)) * 180) / Math.PI;
}

const tileX = (lon: number, z: number): number =>
  Math.min(2 ** z - 1, Math.max(0, Math.floor(((lon + 180) / 360) * 2 ** z)));

function tileY(lat: number, z: number): number {
  const r = (Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180;
  const y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
  return Math.min(2 ** z - 1, Math.max(0, Math.floor(y)));
}

/** The tile's west, south, east and north. */
export function tileBbox({ z, x, y }: TileId): Bbox {
  return [lonOf(x, z), latOf(y + 1, z), lonOf(x + 1, z), latOf(y, z)];
}

/** Where `a` and `b` overlap, or undefined where they only touch or miss. */
export function intersect(a: Bbox, b: Bbox): Bbox | undefined {
  const w = Math.max(a[0], b[0]);
  const s = Math.max(a[1], b[1]);
  const e = Math.min(a[2], b[2]);
  const n = Math.min(a[3], b[3]);
  return w < e && s < n ? [w, s, e, n] : undefined;
}

/** The z/x/y tiles a chart's `coverage` entries name, as Charts Provider lists them. */
export function coverageTiles(coverage: unknown): TileId[] {
  if (!Array.isArray(coverage)) {
    return [];
  }
  const out: TileId[] = [];
  for (const entry of coverage) {
    const tiles = (entry as { tiles?: unknown } | null)?.tiles;
    if (!Array.isArray(tiles)) {
      continue;
    }
    for (const t of tiles) {
      const m = typeof t === "string" ? /^(\d{1,2})\/(\d{1,10})\/(\d{1,10})$/.exec(t) : null;
      if (m) {
        out.push({ z: Number(m[1]), x: Number(m[2]), y: Number(m[3]) });
      }
    }
  }
  return out;
}

/**
 * The ODC_ZOOM tiles meeting `bbox` that lie in one of `covered`, the tiles a chart fills
 * entirely: only there does a tile read stand for the chart's data. Past them Charts Provider
 * answers a missing tile from its nearest ancestor, a region overview at a smaller scale.
 */
export function tilesToRead(bbox: Bbox, covered: readonly TileId[], z = ODC_ZOOM): TileId[] {
  const byZoom = new Map<number, Set<string>>();
  for (const c of covered) {
    if (c.z <= z) {
      byZoom.set(c.z, (byZoom.get(c.z) ?? new Set()).add(`${c.x}/${c.y}`));
    }
  }
  const inside = (x: number, y: number): boolean =>
    [...byZoom].some(([cz, set]) => set.has(`${x >> (z - cz)}/${y >> (z - cz)}`));
  const out: TileId[] = [];
  const [w, s, e, n] = bbox;
  for (let y = tileY(n, z); y <= tileY(s, z); y++) {
    for (let x = tileX(w, z); x <= tileX(e, z); x++) {
      if (inside(x, y) && intersect(tileBbox({ z, x, y }), bbox)) {
        out.push({ z, x, y });
      }
    }
  }
  return out;
}

/** A staged tile's header: zoom, x, y and the body's length, little-endian. */
const HEADER_BYTES = 13;

/** Appends `tile` to the staging file open as `fd`. */
export function writeStagedTile(fd: number, tile: StagedTile): void {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(tile.z, 0);
  header.writeUInt32LE(tile.x, 1);
  header.writeUInt32LE(tile.y, 5);
  header.writeUInt32LE(tile.data.length, 9);
  fs.writevSync(fd, [header, tile.data]);
}

/** The tiles in the staging file `file`, in the order they were written. */
export function readStagedTiles(file: string): StagedTile[] {
  const buf = fs.readFileSync(file);
  const out: StagedTile[] = [];
  let pos = 0;
  while (pos < buf.length) {
    if (pos + HEADER_BYTES > buf.length) {
      throw new Error(`${file}: truncated tile header`);
    }
    const length = buf.readUInt32LE(pos + 9);
    const start = pos + HEADER_BYTES;
    if (start + length > buf.length) {
      throw new Error(`${file}: truncated tile`);
    }
    out.push({
      z: buf.readUInt8(pos),
      x: buf.readUInt32LE(pos + 1),
      y: buf.readUInt32LE(pos + 5),
      data: buf.subarray(start, start + length)
    });
    pos = start + length;
  }
  return out;
}

/**
 * How far past its tile a tile's lines and areas are kept, degrees: about 0.1 m. Cut exactly
 * at the tile, the depth areas of two tiles met along the edge they share, and the edge in
 * Web Mercator metres fell a few nanometres from the index's own tile edge. A leaf beside it
 * whose build had kept only its own side's area (`forChildren` in `spatial/pyramid-build.ts`
 * drops the other where it adds nothing to the parent) found that sliver open, and a cell that
 * charts no land reads open water as land (`spatial/shore.ts`): in the Turku archipelago a
 * line of land along tile edges across open water, which closed passages to the planner.
 * Overlapping, each area reaches past the edge; the shallower depth holds where they overlap.
 */
export const SEAM_OVERLAP = 1e-6;

/** `box` grown by SEAM_OVERLAP on every side, within `limit`. */
function grown([w, s, e, n]: Bbox, limit: Bbox): Bbox {
  return [
    Math.max(w - SEAM_OVERLAP, limit[0]),
    Math.max(s - SEAM_OVERLAP, limit[1]),
    Math.min(e + SEAM_OVERLAP, limit[2]),
    Math.min(n + SEAM_OVERLAP, limit[3])
  ];
}

/** The tiles read, merged into one rectangle per run of tiles along each row, cut to `bbox`. */
export function coverageParts(tiles: readonly TileId[], bbox: Bbox): Bbox[] {
  const rows = new Map<string, number[]>();
  for (const t of tiles) {
    const key = `${t.z}/${t.y}`;
    const xs = rows.get(key) ?? [];
    xs.push(t.x);
    rows.set(key, xs);
  }
  const out: Bbox[] = [];
  for (const [key, xs] of rows) {
    const [z, y] = key.split("/").map(Number) as [number, number];
    const sorted = [...new Set(xs)].sort((a, b) => a - b);
    let start = sorted[0] as number;
    for (let i = 1; i <= sorted.length; i++) {
      const x = sorted[i];
      if (x === undefined || x !== (sorted[i - 1] as number) + 1) {
        const run: Bbox = [
          lonOf(start, z),
          latOf(y + 1, z),
          lonOf((sorted[i - 1] as number) + 1, z),
          latOf(y, z)
        ];
        const part = intersect(run, bbox);
        if (part) {
          out.push(part);
        }
        if (x !== undefined) {
          start = x;
        }
      }
    }
  }
  return out;
}

const collection = (features: unknown[]): GeoJsonFeatureCollection =>
  ({ type: "FeatureCollection", features }) as GeoJsonFeatureCollection;

const ring = ([w, s, e, n]: Bbox): number[][][] => [
  [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s]
  ]
];

/**
 * A staged tile's layers and its grid step, Mercator metres (`gridStep`); undefined, counted as
 * skipped with the first error, for a tile that does not decode: left out with no coverage, so
 * one bad tile never holds up the rest of the box.
 */
function decodedTile(
  tile: StagedTile,
  counts: OdcCounts
): { layers: Map<string, GeoJsonFeature[]>; step: number } | undefined {
  try {
    const grid: { extent?: number } = {};
    const layers = decodeTile(tile.data, tile, ODC_LAYERS, grid);
    return { layers, step: grid.extent === undefined ? 0 : gridStep(tile.z, grid.extent) };
  } catch (err) {
    counts.skipped++;
    counts.error ??= `Open Data Charts tile ${tile.z}/${tile.x}/${tile.y}: ${(err as Error).message}`;
    return undefined;
  }
}

/**
 * Each tile's features cut to the tile and `bbox`, its lines and areas SEAM_OVERLAP past the
 * tile, by layer, each once (`Repeats`); a tile that does not decode is left out.
 */
function readTiles(tiles: readonly StagedTile[], bbox: Bbox, dredged: OdcDredged) {
  const byLayer = new Map<string, GeoJsonFeature[]>();
  const read: TileId[] = [];
  const counts: OdcCounts = { tiles: 0, features: 0, skipped: 0 };
  // Every dredged and swept area's polygons, however written, for the centre lines.
  const fairways: number[][][][] = [];
  // The coarsest grid step of the tiles read, Mercator metres (`SEAM_STEPS`).
  let step = 0;
  const repeats = new Repeats();
  for (const tile of tiles) {
    const box = intersect(tileBbox(tile), bbox);
    if (!box) {
      continue;
    }
    const decoded = decodedTile(tile, counts);
    if (!decoded) {
      continue;
    }
    step = Math.max(step, decoded.step);
    read.push(tile);
    const reach = grown(box, bbox);
    for (const [name, list] of decoded.layers) {
      for (const f of list) {
        const clipped = clipFeature(f, box, reach);
        const layer = clipped && cellLayer(name, f, dredged);
        if (clipped && layer && !repeats.repeats(layer, clipped)) {
          if (AS_DEPTH_AREA.has(name) && clipped.geometry?.type === "MultiPolygon") {
            append(fairways, clipped.geometry.coordinates as number[][][][]);
          }
          const out = byLayer.get(layer);
          if (out) {
            out.push(clipped);
          } else {
            byLayer.set(layer, [clipped]);
          }
          counts.features++;
        }
      }
    }
  }
  counts.tiles = read.length;
  return { byLayer, read, counts, fairways, step };
}

/**
 * The cell's line layers: the charts' navigation lines whole again (`NAVLINE`), their tracks with
 * the centre lines derived for the swept areas no navigation line runs through (`RECTRC`), and
 * the strips through the gaps in the swept areas along both (`FAIRWAYGAP`).
 */
function lineLayers(
  byLayer: ReadonlyMap<string, GeoJsonFeature[]>,
  fairways: readonly number[][][][],
  bbox: Bbox
): Record<string, GeoJsonFeatureCollection> {
  const dredgedAreas = byLayer.get("DRGARE") ?? [];
  const navigation = stitchLines(byLayer.get("NAVLINE") ?? []);
  const derived = odcLineLayers(uncoveredAreas(fairways, navigation), dredgedAreas, bbox);
  const tracks = [
    ...(byLayer.get(FAIRWAY_LINES) ?? []),
    ...(derived[FAIRWAY_LINES]?.features ?? [])
  ];
  const strips = [
    ...(derived[FAIRWAY_GAP]?.features ?? []),
    ...chartedGaps(navigation, dredgedAreas)
  ];
  const out: Record<string, GeoJsonFeatureCollection> = {};
  if (navigation.length > 0) {
    out.NAVLINE = collection(navigation);
  }
  if (tracks.length > 0) {
    out[FAIRWAY_LINES] = collection(tracks);
  }
  if (strips.length > 0) {
    out[FAIRWAY_GAP] = collection(strips);
  }
  return out;
}

/**
 * The cell's GeoJSON layers from `tiles`, each tile's features cut to the tile and `bbox`, so
 * the buffer a tile carries past its edge is read once, from the tile it belongs to, but for
 * the SEAM_OVERLAP its lines and areas keep past it. With
 * `catzoc` other than 6 (U) the coverage carries it as an assumed M_QUAL zone, as the
 * Traficom WFS cell does; the tiles state none.
 */
export function odcCellLayers(
  tiles: readonly StagedTile[],
  bbox: Bbox,
  fetchedAt: Date,
  catzoc = 6,
  dredged: OdcDredged = DEFAULT_DREDGED
): { layers: Record<string, GeoJsonFeatureCollection>; counts: OdcCounts } {
  const { byLayer, read, counts, fairways, step } = readTiles(tiles, bbox, dredged);
  const parts = coverageParts(read, bbox);
  const layers: Record<string, GeoJsonFeatureCollection> = {
    DSID: collection([
      {
        type: "Feature",
        geometry: null,
        properties: {
          DSID_DSNM: `${ODC_CELL_NAME}.000`,
          DSID_EDTN: "1",
          DSID_UPDN: "0",
          DSID_ISDT: fetchedAt.toISOString().slice(0, 10).replace(/-/g, ""),
          UK_SOURCE: ODC_SOURCE,
          ...(step > 0 && { UK_SEAM: seamOfGrid(step) })
        }
      }
    ]),
    M_COVR: collection(
      parts.map((p, i) => ({
        type: "Feature",
        geometry: { type: "Polygon", coordinates: ring(p) },
        properties: { CATCOV: 1, LNAM: `ODC-COVR-${i}` }
      }))
    ),
    M_QUAL: collection(
      catzoc === 6
        ? []
        : parts.map((p, i) => ({
            type: "Feature",
            geometry: { type: "Polygon", coordinates: ring(p) },
            properties: { CATZOC: catzoc, LNAM: `ODC-QUAL-ASSUMED-${i}` }
          }))
    )
  };
  for (const [layer, list] of byLayer) {
    layers[layer] = collection(list);
  }
  Object.assign(layers, lineLayers(byLayer, fairways, bbox));
  return { layers, counts };
}

/** What the build process needs to write the cell: the staged tiles and where the cell goes. */
export interface OdcCellJob {
  /** The staging file of the tiles read (`writeStagedTile`). */
  tiles: string;
  dir: string;
  bbox: Bbox;
  /** ISO time the tiles were read. */
  now: string;
  catzoc?: number;
  /** Which dredged and swept areas are read as dredged; absent, DEFAULT_DREDGED. */
  dredged?: OdcDredged;
}

/** Writes the cell of `job`'s tiles; it holds coverage only where a tile was read. */
export function writeOdcCell(job: OdcCellJob): OdcCounts {
  const { layers, counts } = odcCellLayers(
    readStagedTiles(job.tiles),
    job.bbox,
    new Date(job.now),
    job.catzoc,
    job.dredged
  );
  writeCell(job.dir, layers);
  return counts;
}
