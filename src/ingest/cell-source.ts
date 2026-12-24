import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import type { ReadCell } from "./cell-reader";
import { readCellDirectory, readCellInfo } from "./cell-reader";
import type { CellInfo } from "./cells";
import { usageBandFromName } from "./cells";
import { baseVersion, dsidVersion, encFiles, encStamp, isIso8211, readEncCell } from "./enc-wasm";
import { isOdcS101Cell, isS101File, readS101Cell } from "./s101-cell";
import { s101Readable, s101VersionRank } from "./s101-files";

/**
 * Where a cell is read from: an S-57 base cell (`.000`, its updates beside
 * it) read with gdal3.js, an S-101 base cell (`.000` named `101…`, its updates
 * beside it) read with `@dirkwa/s-100`, or a directory of GeoJSON layers, as
 * the plugin keeps the Traficom WFS cell. The cells directory holds S-57 and
 * S-101 cells.
 */

/** An S-57 base cell: a `.000` file that is not an S-101 cell. */
export const isEncFile = (source: string): boolean => /\.000$/i.test(source) && !isS101File(source);

/** A cell read from one base file and its updates: S-57 or S-101. */
export const isCellFile = (source: string): boolean =>
  isEncFile(source) || (isS101File(source) && s101Readable());

/** The cell's name: a cell file's from its file name, the DSID's for a directory. */
export function sourceName(source: string): string {
  return isCellFile(source)
    ? path.basename(source, path.extname(source))
    : readCellInfo(source).name;
}

/**
 * What tells whether the cell at `source` changed since an index was saved,
 * read without GDAL: a cell file's name and files' stamp, a directory's DSID
 * and datum areas.
 */
export function currentInfo(source: string): Partial<CellInfo> {
  return isCellFile(source)
    ? { name: sourceName(source), files: encStamp(source) }
    : readCellInfo(source);
}

/**
 * The content a build reads from the cell at `source`: an S-57 cell's name and files' stamp,
 * by which the cell cache keeps its layers, or a directory's name and a hash of its GeoJSON
 * layers' bytes, since a directory's DSID stays when the Traficom WFS cell is downloaded
 * again. Two builds that record the same identity read the same features from the cell.
 */
export const s101Identity = (source: string, files: string): string =>
  `s101 ${sourceName(source)} ${files}`;

export function sourceIdentity(source: string): string {
  if (isEncFile(source)) {
    return `s57 ${sourceName(source)} ${encStamp(source)}`;
  }
  if (isS101File(source)) {
    return s101Identity(source, encStamp(source));
  }
  const hash = createHash("sha256");
  for (const file of fs
    .readdirSync(source)
    .filter((f) => f.endsWith(".geojson"))
    .sort()) {
    const bytes = fs.readFileSync(path.join(source, file));
    hash.update(`${file} ${bytes.length}\n`);
    hash.update(bytes);
  }
  return `dir ${sourceName(source)} ${hash.digest("hex")}`;
}

export function readCell(source: string, cellRef: number): Promise<ReadCell> {
  if (isEncFile(source)) {
    return readEncCell(source, cellRef);
  }
  return new Promise((resolve) => {
    resolve(
      isS101File(source) ? readS101Cell(source, cellRef) : readCellDirectory(source, cellRef)
    );
  });
}

/**
 * A copy's edition and update as one comparable number, as GDAL's S-57 reader (3.8) applies
 * its updates: from `.001` on, one file after another until one is missing or does not open as
 * ISO 8211, whatever update the base cell's DSID carries. Each update's DSID must name the edition the
 * reader holds, or 0 (as NOAA's do), and the update after the one it holds; otherwise the
 * reader gives up on the whole cell, as it does on a cell re-issued at update 3 with a `.001`
 * beside it. -1 when the copy would not be read so, or its edition or files cannot be read.
 * An S-101 copy ranks by the edition and update `@dirkwa/s-100` reads it at (`s101VersionRank`).
 */
export function cellVersionRank(file: string): number {
  if (isS101File(file)) {
    return s101VersionRank(file);
  }
  try {
    const version = baseVersion(file);
    if (version === undefined) {
      return -1;
    }
    const updates = new Map(
      encFiles(file)
        .slice(1)
        .map((f) => [Number(path.extname(f).slice(1)), f] as const)
    );
    let { edition, update } = version;
    for (let n = 1; ; n++) {
      const f = updates.get(n);
      // A file missing, or one that does not open as ISO 8211, ends the updates GDAL applies.
      if (f === undefined || !isIso8211(f)) {
        break;
      }
      // One that opens but whose DSID gives no edition and update in step makes it give up.
      const own = dsidVersion(f);
      if (
        own.edition === undefined ||
        own.update !== update + 1 ||
        (own.edition !== 0 && own.edition !== edition)
      ) {
        return -1;
      }
      edition = own.edition;
      update = own.update;
    }
    return version.edition * 100_000 + update;
  } catch {
    return -1;
  }
}

/**
 * What the scan makes of a file: a cell, an S-101 cell this Node cannot read, or neither. Open
 * Data Charts S-101 cells come only from the offer, which keeps to their setting.
 */
function scanned(name: string): "cell" | "unreadable" | undefined {
  if (isOdcS101Cell(name)) {
    return undefined;
  }
  if (isS101File(name) && !s101Readable()) {
    return "unreadable";
  }
  return isCellFile(name) ? "cell" : undefined;
}

export interface CellScan {
  /** S-57 and S-101 base cells in path order. */
  sources: string[];
  /** Entries named like a cell that hold none the scan read, or an older copy of a cell. */
  skipped: string[];
  /** S-101 cells this Node cannot read: `@dirkwa/s-100` needs Node 22.18 or newer. */
  unreadable?: string[];
  /** Older copies of S-101 cells in `sources`, which a build ranks again as it reads them. */
  rivals?: string[];
}

/** How deep below the cells directory S-57 cells are looked for: ENC_ROOT/<cell>/<cell>.000. */
const MAX_DEPTH = 4;

/**
 * How many folders below an exchange set's root, the directory holding its
 * CATALOG.031, a cell may sit (as MAX_DEPTH − 1 below the cells directory).
 * S-57 leaves the layout under it to the producer: Rijkswaterstaat's Inland
 * ENC sets hold ENC_ROOT/1R/7/1R7WAD07/1R7WAD07.000, three folders down.
 */
const EXCHANGE_SET_DEPTH = 6;

const isCatalogue = (name: string): boolean => /^catalog\.031$/i.test(name);

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The S-57 and S-101 cells under `cellsDir`: every `.000` file down to MAX_DEPTH, such
 * as in an ENC_ROOT exchange set, and down to EXCHANGE_SET_DEPTH below any
 * directory holding a CATALOG.031 within it. A name met twice, as one cell in two charts
 * provider collections, keeps the copy of the newest edition and update; between copies of
 * the same version, or whose edition cannot be read, the first in path order. One file met
 * again through a link counts once. A
 * directory is read again only when reached with more depth left than
 * before, and never from within itself, so a linked loop ends where it comes
 * back.
 */
export function scanCellSources(cellsDir: string | undefined): CellScan {
  const scan: CellScan = { sources: [], skipped: [] };
  if (!cellsDir) {
    return scan;
  }
  /** Each cell name's index in `scan.sources`, and the version of the copy kept there. */
  const seen = new Map<string, { at: number; rank?: number }>();
  const files = new Set<string>();
  /** Folders named like a cell, by real path: skipped unless a cell is read from under one. */
  const named = new Map<string, string>();
  /** Real paths of the folders a `.000` was met in; a linked file's target may lie elsewhere. */
  const holding = new Set<string>();
  const add = (source: string): void => {
    holding.add(fs.realpathSync(path.dirname(source)));
    const real = fs.realpathSync(source);
    if (files.has(real)) {
      return;
    }
    files.add(real);
    const name = sourceName(source);
    const kept = seen.get(name);
    if (kept) {
      keepNewer(scan, kept, source, cellsDir);
      return;
    }
    seen.set(name, { at: scan.sources.length });
    scan.sources.push(source);
  };
  /** Depth left when each real directory was read, and those being read now. */
  const left = new Map<string, number>();
  const open = new Set<string>();
  const take = (dir: string, e: fs.Dirent, depth: number, limit: number): void => {
    const full = path.join(dir, e.name);
    const directory = e.isDirectory() || (e.isSymbolicLink() && isDirectory(full));
    if (directory) {
      if (usageBandFromName(e.name) !== undefined) {
        named.set(path.relative(cellsDir, full), fs.realpathSync(full));
        scan.skipped.push(path.relative(cellsDir, full));
      }
      if (depth < limit) {
        walk(full, depth + 1, limit);
      }
    } else if (scanned(e.name) === "cell" && fs.existsSync(full)) {
      add(full);
    } else if (scanned(e.name) === "unreadable") {
      // Its folder holds a cell, which the note on unreadable cells names.
      holding.add(fs.realpathSync(dir));
      (scan.unreadable ??= []).push(path.relative(cellsDir, full));
    } else if (e.isSymbolicLink() && !fs.existsSync(full)) {
      // A dangling link is most likely a cell the user expects read.
      scan.skipped.push(path.relative(cellsDir, full));
    }
  };
  /** Reads the entries of `dir`, at `depth`, and its directories down to `deepest` (deeper below a CATALOG.031). */
  function walk(dir: string, depth: number, deepest: number): void {
    // A link back up an exchange set would otherwise raise the limit at every turn.
    const real = fs.realpathSync(dir);
    if (open.has(real) || (left.get(real) ?? -1) >= deepest - depth) {
      return;
    }
    left.set(real, deepest - depth);
    open.add(real);
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    const limit = entries.some((e) => isCatalogue(e.name))
      ? Math.max(deepest, depth + EXCHANGE_SET_DEPTH)
      : deepest;
    for (const e of entries) {
      if (!e.name.startsWith(".")) {
        take(dir, e, depth, limit);
      }
    }
    open.delete(real);
  }
  walk(cellsDir, 1, MAX_DEPTH);
  scan.skipped = scan.skipped.filter((entry) => !holdsCell(named.get(entry), holding));
  return scan;
}

/**
 * Whether the folder named like a cell, at real path `dir`, holds a folder a cell was read
 * from. Decided once every path is read: a folder reached too deep by one path may be read by
 * another.
 */
function holdsCell(dir: string | undefined, holding: ReadonlySet<string>): boolean {
  return dir !== undefined && [...holding].some((d) => d === dir || d.startsWith(dir + path.sep));
}

/**
 * `sources` with one copy of each cell name, the newer edition or update where two copies
 * meet (the first on a tie), in the order of the copies kept: a cell in the cells directory
 * and the same cell in Charts Provider's offer are one cell.
 */
/** `source` in place of the copy `kept` names when it is newer; the older one skipped. */
function keepNewer(
  scan: CellScan,
  kept: { at: number; rank?: number },
  source: string,
  cellsDir: string
): void {
  // Versions are read only for a name met twice: one header each, not a scan of every cell.
  // A copy that cannot be read ranks -1 and never displaces one that can.
  kept.rank ??= cellVersionRank(scan.sources[kept.at] as string);
  const rank = cellVersionRank(source);
  const older = rank > kept.rank ? (scan.sources[kept.at] as string) : source;
  if (older !== source) {
    scan.sources[kept.at] = source;
    kept.rank = rank;
  }
  scan.skipped.push(path.relative(cellsDir, older));
  if (isS101File(older)) {
    (scan.rivals ??= []).push(older);
  }
}

export function newestByName(sources: readonly string[]): string[] {
  return newestCopies(sources).cells;
}

/**
 * `newestByName`'s `cells`, and the copies it left out (`rivals`), which a build ranks again
 * as it reads them.
 */
export function newestCopies(sources: readonly string[]): { cells: string[]; rivals: string[] } {
  const kept = new Map<string, { at: number; rank?: number }>();
  const cells: string[] = [];
  const rivals: string[] = [];
  for (const source of new Set(sources)) {
    const name = sourceName(source);
    const was = kept.get(name);
    if (!was) {
      kept.set(name, { at: cells.length });
      cells.push(source);
      continue;
    }
    was.rank ??= cellVersionRank(cells[was.at] as string);
    const rank = cellVersionRank(source);
    if (rank > was.rank) {
      rivals.push(cells[was.at] as string);
      cells[was.at] = source;
      was.rank = rank;
    } else {
      rivals.push(source);
    }
  }
  return { cells, rivals };
}
