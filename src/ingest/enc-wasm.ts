import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import initGdalJs = require("gdal3.js/node.js");
import type { ReadCell } from "./cell-reader";
import { cellLayers, readCellLayers, UNITS_LAYER } from "./cell-reader";
import type { GeoJsonFeature, GeoJsonFeatureCollection } from "./s57-geojson";
import { RULE_LAYERS } from "./rule-features";
import { POSITION_LAYER, S57_LAYERS } from "./s57-geojson";

/**
 * Reads an S-57 cell straight from its `.000` and update files with GDAL
 * compiled to WebAssembly (gdal3.js): no export step, no container, nothing
 * written. Each layer the reader uses is converted by ogr2ogr to GeoJSON in
 * gdal3.js's in-memory file system and parsed by the same rules as the
 * plugin's own GeoJSON cells, primitives included for the cell's positional
 * quality. NOAA US5FL61M (1.5 MB, 10 000 features used) reads in
 * 1.7 s at 270 MB RSS; one `ogrinfo -json -features` of every layer took
 * 4.4 s at 510 MB (x86). The WebAssembly memory is never returned to the
 * system, so the index build runs this in a child process that exits once the cells are read
 * (`enc-read-process.ts`).
 */

const S57_OPTIONS = [
  "RETURN_PRIMITIVES=ON",
  "RETURN_LINKAGES=OFF",
  "LNAM_REFS=ON",
  "UPDATES=APPLY",
  "SPLIT_MULTIPOINT=ON",
  "ADD_SOUNDG_DEPTH=ON"
].join(",");

/** The export script's test for a spatial record whose position is not surveyed. */
const LOW_ACCURACY_WHERE =
  "(QUAPOS IS NOT NULL AND QUAPOS NOT IN (1, 10, 11)) OR POSACC IS NOT NULL";

/**
 * The layers read, with their ogr2ogr options: the object layers the reader parses, its rule
 * layers (`rule-features.ts`), the provenance layers, and the primitives QUAPOS is built from. Edges and isolated nodes are
 * filtered in GDAL (Edge on US5FL61M: 736 of 3 352, 147 ms instead of 439); connected nodes
 * are read whole, since the low-accuracy edges' end nodes come along.
 */
const LAYERS: [string, string[]][] = [
  ...["DSID", "M_SDAT", "M_VDAT", UNITS_LAYER].map((l): [string, string[]] => [l, []]),
  ...S57_LAYERS.filter((l) => l !== POSITION_LAYER).map((l): [string, string[]] => [l, []]),
  ...RULE_LAYERS.map((l): [string, string[]] => [l, []]),
  ["Edge", ["-where", LOW_ACCURACY_WHERE]],
  ["ConnectedNode", []],
  ["IsolatedNode", ["-where", LOW_ACCURACY_WHERE]]
];

type Gdal = Awaited<ReturnType<typeof initGdalJs>>;
type Dataset = Parameters<Gdal["close"]>[0];

let gdal: Promise<Gdal> | undefined;
/** One GDAL call at a time: the WebAssembly instance is single-threaded. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * gdal3.js looks for its `.wasm` and `.data` files under `node_modules/gdal3.js/dist/package/`
 * of the working directory unless given a path, and reads the `.data` file from `./` plus that
 * path, so the package's own directory is passed relative to the working directory.
 */
function gdalJs(): Promise<Gdal> {
  const dist = path.join(path.dirname(require.resolve("gdal3.js/node.js")), "dist", "package");
  gdal ??= initGdalJs({
    path: path.relative(process.cwd(), dist) || ".",
    env: { OGR_S57_OPTIONS: S57_OPTIONS },
    logHandler: () => undefined,
    errorHandler: () => undefined
  });
  return gdal;
}

function serial<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

/** gdal3.js rejects with GDAL error records, or an array of them; this makes them an Error. */
function gdalError(what: string, err: unknown): Error {
  const records = Array.isArray(err) ? (err as unknown[]) : [err];
  const messages = records.map((r) =>
    r && typeof r === "object" && "message" in r ? String(r.message) : String(r)
  );
  return new Error(`GDAL cannot read ${what}: ${messages.join("; ") || "no dataset"}`);
}

/** QUAPOS 1 (surveyed), 10 (precisely known) and 11 (calculated); absent means surveyed. */
const SURVEYED = new Set([1, 10, 11]);

const props = (f: GeoJsonFeature): Record<string, unknown> => f.properties ?? {};

function lowAccuracy(p: Record<string, unknown>): boolean {
  const q = p.QUAPOS;
  return (typeof q === "number" && !SURVEYED.has(q)) || typeof p.POSACC === "number";
}

/**
 * The positional quality layer as the export script writes it: edges not
 * surveyed, the connected nodes they end at, and nodes of their own low
 * accuracy, from GDAL's primitive layers.
 */
function positionLayer(layers: Map<string, GeoJsonFeature[]>): GeoJsonFeatureCollection {
  const edges = (layers.get("Edge") ?? []).filter((f) => lowAccuracy(props(f)));
  const ends = new Set(edges.flatMap((f) => [props(f).NAME_RCID_0, props(f).NAME_RCID_1]));
  const record = (prim: string, f: GeoJsonFeature, extra: Record<string, unknown> = {}) => ({
    ...f,
    properties: {
      PRIM: prim,
      RCID: props(f).RCID,
      QUAPOS: props(f).QUAPOS,
      POSACC: props(f).POSACC,
      ...extra
    }
  });
  return {
    type: "FeatureCollection",
    features: [
      ...edges.map((f) =>
        record("edge", f, { NODE0: props(f).NAME_RCID_0, NODE1: props(f).NAME_RCID_1 })
      ),
      ...(layers.get("ConnectedNode") ?? [])
        .filter((f) => lowAccuracy(props(f)) || ends.has(props(f).RCID))
        .map((f) => record("cnode", f)),
      ...(layers.get("IsolatedNode") ?? [])
        .filter((f) => lowAccuracy(props(f)))
        .map((f) => record("inode", f))
    ]
  };
}

/** One layer as GeoJSON bytes, written to and removed from gdal3.js's in-memory `/output`. */
async function readLayer(g: Gdal, ds: Dataset, layer: string, options: string[]): Promise<Buffer> {
  const out = await g.ogr2ogr(ds, ["-f", "GeoJSON", ...options, layer], layer);
  try {
    return Buffer.from(g.Module.FS.readFile(out.local));
  } finally {
    g.Module.FS.unlink(out.local);
  }
}

const PRIMITIVES = new Set(["Edge", "ConnectedNode", "IsolatedNode"]);

/**
 * A cell's layers as GeoJSON bytes by S-57 name, QUAPOS among them: one
 * SharedArrayBuffer per cell, so the index build's region threads read the
 * same bytes without a copy.
 */
export type EncLayers = Record<string, Uint8Array>;

/**
 * The cell's file stamp, kept with its layers. It is taken before GDAL opens
 * the cell, so an update added during the read leaves a stamp that differs.
 */
export const STAMP_LAYER = "_files";

let readerId: string | undefined;

/**
 * What decides a cell's layers besides its files: the plugin's and gdal3.js's versions, the
 * driver options and the layers read with their filters. The layer cache (`cell-cache.ts`)
 * files a cell's layers under it, so an upgrade or a changed option reads every cell again.
 */
export function encReaderId(): string {
  if (readerId === undefined) {
    const version = (file: string): unknown =>
      (JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown }).version;
    const gdalDir = path.dirname(require.resolve("gdal3.js/node.js"));
    const id = {
      plugin: version(path.join(__dirname, "..", "..", "package.json")),
      gdal: version(path.join(gdalDir, "package.json")),
      options: S57_OPTIONS,
      layers: LAYERS,
      stamp: STAMP_LAYER,
      position: POSITION_LAYER
    };
    readerId = createHash("sha256").update(JSON.stringify(id)).digest("hex");
  }
  return readerId;
}

const text = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");

const parse = (bytes: Uint8Array): GeoJsonFeatureCollection =>
  JSON.parse(text(bytes)) as GeoJsonFeatureCollection;

/** A cell's layers copied into one SharedArrayBuffer. */
export function sharedLayers(parts: Map<string, Uint8Array>): EncLayers {
  let size = 0;
  parts.forEach((b) => (size += b.byteLength));
  const buffer = new SharedArrayBuffer(size);
  const out: EncLayers = {};
  let at = 0;
  for (const [layer, b] of parts) {
    const view = new Uint8Array(buffer, at, b.byteLength);
    view.set(b);
    out[layer] = view;
    at += b.byteLength;
  }
  return out;
}

/** The layers the index reads from a `.000` cell and its updates, each read once. */
export async function readEncLayers(file: string): Promise<EncLayers> {
  return sharedLayers(await readEncParts(file));
}

/** `readEncLayers` with each layer in a buffer of its own, as a message carries them. */
export async function readEncParts(file: string): Promise<Map<string, Uint8Array>> {
  const g = await gdalJs();
  const read = await serial(async () => {
    const stamp = encStamp(file);
    // Update files beside the base cell are found and applied by the driver (UPDATES=APPLY).
    // gdal3.js mounts the cell's folder, and Emscripten's NODEFS cannot mount a symlink.
    const { datasets, errors } = await g.open(fs.realpathSync(file)).catch((err: unknown) => {
      throw gdalError(file, err);
    });
    const ds = datasets[0];
    if (!ds) {
      throw gdalError(file, errors);
    }
    try {
      // ogr2ogr fails on a layer the cell lacks; open() has listed the cell's layers.
      const present = new Set((ds.info?.layers ?? []).map((l) => l.name));
      const out = new Map<string, Buffer>();
      for (const [layer, options] of LAYERS) {
        if (present.has(layer)) {
          const bytes = await readLayer(g, ds, layer, options).catch((err: unknown) => {
            throw gdalError(`${file} layer ${layer}`, err);
          });
          out.set(layer, bytes);
        }
      }
      out.set(STAMP_LAYER, Buffer.from(stamp));
      return out;
    } finally {
      await g.close(ds);
    }
  });
  const primitives = new Map<string, GeoJsonFeature[]>();
  const parts = new Map<string, Uint8Array>();
  for (const [layer, bytes] of read) {
    if (PRIMITIVES.has(layer)) {
      primitives.set(layer, parse(bytes).features);
    } else {
      parts.set(layer, bytes);
    }
  }
  parts.set(POSITION_LAYER, Buffer.from(JSON.stringify(positionLayer(primitives))));
  return parts;
}

/** The highest edition and update numbers read as known: an update has a 3-digit file. */
const MAX_EDITION = 9_999;
const MAX_UPDATE = 999;

/**
 * The EDTN and UPDN fields of a cell file's DSID record, read from the ISO 8211 file itself;
 * each undefined when it is missing, not all digits, or out of range, and both when the record
 * is not laid out as S-57 sets it, as a separator lost or misplaced leaves it. EDTN may be 0,
 * as NOAA update files carry it.
 */
function dsidFields(file: string): { edition?: number; update?: number } {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(65_536);
    const size = fs.readSync(fd, head, 0, head.length, 0);
    const num = (at: number, len: number): number => Number(head.toString("latin1", at, at + len));
    // The data descriptive record comes first; the DSID is in the first data record after it.
    const dr = num(0, 5);
    if (!(dr > 0) || dr + 24 > size) {
      return {};
    }
    const base = dr + num(dr + 12, 5);
    const [lenSize, posSize, tagSize] = [num(dr + 20, 1), num(dr + 21, 1), num(dr + 23, 1)];
    // A size of 0, or not a digit, would leave the directory walk where it is.
    if (![lenSize, posSize, tagSize].every((n) => Number.isInteger(n) && n > 0)) {
      return {};
    }
    const entry = tagSize + lenSize + posSize;
    for (let e = dr + 24; head[e] !== 0x1e && e < base; e += entry) {
      if (head.toString("latin1", e, e + tagSize) === "DSID") {
        // RCNM (1 byte), RCID (4), EXPP (1), INTU (1), then DSNM, EDTN and UPDN, each ended by
        // 0x1f, then UADT and ISDT, 8 characters each with no separator, all within the field.
        const start = base + num(e + tagSize + lenSize, posSize);
        const stop = Math.min(size, start + num(e + tagSize, lenSize));
        const after = (from: number): number => {
          const at = head.indexOf(0x1f, from);
          return at >= 0 && at < stop ? at : -1;
        };
        const dsnmEnd = after(start + 7);
        const edtnEnd = dsnmEnd < 0 ? -1 : after(dsnmEnd + 1);
        const updnEnd = edtnEnd < 0 ? -1 : after(edtnEnd + 1);
        // A separator lost or misplaced leaves no two dates where they belong.
        const dates = head.toString("latin1", updnEnd + 1, updnEnd + 17);
        if (updnEnd < 0 || updnEnd + 17 > stop || !/^[\d ]{16}$/.test(dates)) {
          return {};
        }
        const field = (from: number, to: number, max: number): number | undefined => {
          const text = head.toString("latin1", from, to);
          const n = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
          return n <= max ? n : undefined;
        };
        const edition = field(dsnmEnd + 1, edtnEnd, MAX_EDITION);
        const update = field(edtnEnd + 1, updnEnd, MAX_UPDATE);
        return {
          ...(edition === undefined ? {} : { edition }),
          ...(update === undefined ? {} : { update })
        };
      }
    }
    return {};
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The edition and update numbers in the base cell's DSID record. GDAL reports the last
 * update's DSID_EDTN once updates are applied, and NOAA updates carry 0 there: US5FL65M,
 * edition 38, read as edition 0 with its three updates. A base cell re-issued with its updates
 * applied carries their number in UPDN. Undefined unless both read as numbers in range, as a
 * version that cannot be read is not known.
 */
export function baseVersion(file: string): { edition: number; update: number } | undefined {
  const { edition, update } = dsidFields(file);
  return edition !== undefined && edition > 0 && update !== undefined
    ? { edition, update }
    : undefined;
}

/** The edition number in the base cell's DSID record, whatever its UPDN holds. */
export function baseEdition(file: string): number | undefined {
  const { edition } = dsidFields(file);
  return edition !== undefined && edition > 0 ? edition : undefined;
}

/**
 * Whether `file` opens as ISO 8211 as GDAL's `DDFModule::Open` (3.8) checks it: a 24-byte
 * leader of printable characters with an interchange level of 1 to 3, the leader identifier L,
 * a version of 1 or blank, and sizes in range; then the whole data descriptive record, each of
 * its directory entries naming a field that lies within it. GDAL stops looking for updates at
 * a file that does not open.
 */
export function isIso8211(file: string): boolean {
  let fd: number;
  try {
    // GDAL's Open refuses a directory, and a file it cannot open ends the updates too.
    if (!fs.statSync(file).isFile()) {
      return false;
    }
    fd = fs.openSync(file, "r");
  } catch {
    return false;
  }
  try {
    const leader = Buffer.alloc(LEADER);
    const sizes =
      fs.readSync(fd, leader, 0, LEADER, 0) === LEADER ? leaderSizes(leader) : undefined;
    if (!sizes) {
      return false;
    }
    const record = Buffer.alloc(sizes.recLength);
    return (
      fs.readSync(fd, record, 0, sizes.recLength, 0) === sizes.recLength &&
      directoryFits(record, sizes)
    );
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

const LEADER = 24;

interface LeaderSizes {
  recLength: number;
  areaStart: number;
  lenSize: number;
  posSize: number;
  tagSize: number;
}

/** DDFScanInt: atoi over a fixed width, 0 where no digits lead. */
const scanInt = (bytes: Buffer, at: number, len: number): number =>
  Number.parseInt(bytes.toString("latin1", at, at + len), 10) || 0;

/** The record and entry sizes a leader gives, or undefined where GDAL refuses it. */
function leaderSizes(leader: Buffer): LeaderSizes | undefined {
  const char = (at: number): string => String.fromCharCode(leader[at] as number);
  const valid =
    leader.every((b) => b >= 32 && b <= 126) &&
    "123".includes(char(5)) &&
    char(6) === "L" &&
    "1 ".includes(char(8));
  if (!valid) {
    return undefined;
  }
  const sizes = {
    recLength: scanInt(leader, 0, 5),
    areaStart: scanInt(leader, 12, 5),
    lenSize: scanInt(leader, 20, 1),
    posSize: scanInt(leader, 21, 1),
    tagSize: scanInt(leader, 23, 1)
  };
  const inRange =
    sizes.recLength >= LEADER &&
    scanInt(leader, 10, 2) > 0 &&
    sizes.areaStart >= LEADER &&
    sizes.lenSize > 0 &&
    sizes.posSize > 0 &&
    sizes.tagSize > 0;
  return inRange ? sizes : undefined;
}

/** Whether every directory entry of the data descriptive record names a field within it. */
function directoryFits(record: Buffer, s: LeaderSizes): boolean {
  const width = s.lenSize + s.posSize + s.tagSize;
  for (let e = LEADER; e + width <= s.recLength && record[e] !== 0x1e; e += width) {
    const length = scanInt(record, e + s.tagSize, s.lenSize);
    const position = scanInt(record, e + s.tagSize + s.lenSize, s.posSize);
    if (position < 0 || length < 2 || s.recLength - (s.areaStart + position) < length) {
      return false;
    }
  }
  return true;
}

/** The EDTN and UPDN of any cell file's DSID record, an update file's among them; EDTN may be 0. */
export function dsidVersion(file: string): { edition?: number; update?: number } {
  return dsidFields(file);
}

/** The cell `readEncLayers` read from `file`, parsed as `readCellDirectory` parses an export. */
export function encCell(
  file: string,
  layers: EncLayers,
  cellRef: number,
  bandOverride?: number
): ReadCell {
  const name = path.basename(file, path.extname(file));
  const byName = cellLayers(
    (layer) => {
      const bytes = layers[layer];
      return bytes && parse(bytes);
    },
    (layer) => layers[layer] !== undefined
  );
  const cell = readCellLayers(byName, name, cellRef, bandOverride, file);
  const edition = cell.info.update > 0 ? baseEdition(file) : undefined;
  const stamp = layers[STAMP_LAYER];
  return {
    ...cell,
    // Named by its file, as discovery and the saved index's check name it, whatever DSID_DSNM says.
    info: {
      ...cell.info,
      name,
      edition: edition ?? cell.info.edition,
      files: stamp ? text(stamp) : encStamp(file)
    }
  };
}

/** A cell read from its `.000` and updates. */
export async function readEncCell(
  file: string,
  cellRef: number,
  bandOverride?: number
): Promise<ReadCell> {
  return encCell(file, await readEncLayers(file), cellRef, bandOverride);
}

/**
 * The base cell and its updates (`.001`, `.002`, …) beside it, in order. A
 * linked `.000` has its updates beside the link's target and named after
 * it, where GDAL reads them: it opens the target (`readEncLayers`).
 */
export function encFiles(file: string): string[] {
  const real = fs.realpathSync(file);
  const dir = path.dirname(real);
  const base = path.basename(real, path.extname(real));
  const updates = fs
    .readdirSync(dir)
    .filter(
      (f) => path.basename(f, path.extname(f)) === base && /^\.(?!000)\d{3}$/.test(path.extname(f))
    )
    .sort();
  return [file, ...updates.map((f) => path.join(dir, f))];
}

/**
 * The names, sizes and modification times of a cell's files, hashed: a new
 * edition, an update added or a file replaced changes it, without reading the cell.
 */
export function encStamp(file: string): string {
  return filesStamp(encFiles(file));
}

/** `encStamp` of the files `encFiles` listed. */
export function filesStamp(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const f of files) {
    const st = fs.statSync(f);
    hash.update(`${path.basename(f)} ${st.size} ${st.mtimeMs}\n`);
  }
  return hash.digest("hex").slice(0, 16);
}
