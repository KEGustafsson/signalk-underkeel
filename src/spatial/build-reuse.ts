import fs from "fs";
import path from "path";
import { writeFileDurable } from "../foundation/durable-file";
import type { Rect } from "../foundation/geo";
import { emptyRect } from "../foundation/geo";
import { currentInfo, sourceName } from "../ingest/cell-source";
import { boxRect, readBox } from "./build-box";
import type { CellInfo } from "../ingest/cells";
import type { DepthFeature } from "../ingest/features";
import type { RuleFeature } from "../ingest/rule-features";
import type { CellReach } from "./build-items";
import { DEFAULT_BUILD, edgeZoomFor } from "./build-items";
import { loadChartIndex, savedIndexIsCurrent } from "./chart-index";
import type { NodeColumns, NodeStore } from "./node-store";
import type { RootRange } from "./pyramid-build";
import { cellsReaching } from "./pyramid-regions";
import type { RegionSaved, SavedTiles, TileDigest } from "./tile-reuse";
import { boxReuse, readTiles, rootColumns } from "./tile-reuse";

/**
 * Reuse of a saved index's roots when only some cells changed (plan §4.3). A
 * root depends only on the cells that reach it, so a root that no changed
 * cell reaches, in the saved build or now, comes out of a new build as it is
 * saved, and its nodes are copied instead. A Traficom WFS refresh then
 * builds the roots around the old and new boxes, not every ENC cell's.
 */

/**
 * Each cell's reach, beside the catalogue: the saved build's reach of a cell that has changed.
 * With the leaf zoom the build was asked for, which its pyramid's deepest zoom does not tell
 * apart: leaf zooms 20 to 22 all reach the edge zoom 22 (`edgeZoomFor`).
 */
export const REACH_FILE = "reach.json";

export function writeReach(staging: string, reaches: readonly CellReach[], leafZoom: number): void {
  writeFileDurable(
    path.join(staging, REACH_FILE),
    JSON.stringify({ version: 1, leafZoom, cells: reaches })
  );
}

const isRect = (r: unknown): r is Rect =>
  typeof r === "object" &&
  r !== null &&
  ["minX", "minY", "maxX", "maxY"].every((k) => Number.isFinite((r as Record<string, unknown>)[k]));

/** An overlay's reach (`CellInfo.overlay`): JSON keeps no infinities, so an empty box is not saved. */
const NOWHERE: CellReach = { box: emptyRect(), radius: 0, coverage: emptyRect() };

/** The reaches saved in `dir` of the cells of its catalogue. */
function readReach(
  dir: string,
  catalogue: readonly CellInfo[]
): { cells: CellReach[]; leafZoom: number | undefined } {
  const json = JSON.parse(fs.readFileSync(path.join(dir, REACH_FILE), "utf8")) as {
    version?: unknown;
    leafZoom?: unknown;
    cells?: unknown;
  };
  const saved = Array.isArray(json.cells) ? (json.cells as CellReach[]) : [];
  const cells = saved.map((c, i) => (catalogue[i]?.overlay ? NOWHERE : c));
  const reaches = (c: CellReach): boolean =>
    c === NOWHERE || (isRect(c.box) && isRect(c.coverage) && Number.isFinite(c.radius));
  if (json.version !== 1 || cells.length !== catalogue.length || !cells.every(reaches)) {
    throw new Error(`${REACH_FILE} does not match the catalogue`);
  }
  return { cells, leafZoom: typeof json.leafZoom === "number" ? json.leafZoom : undefined };
}

/** The saved index a build can take roots from. */
export interface SavedIndex {
  cells: CellInfo[];
  reaches: CellReach[];
  /** The leaf zoom the saved build was asked for; none in a reach file older than it. */
  leafZoom: number | undefined;
  /** Named hazards by catalogue index, in feature order. */
  hazards: Map<number, DepthFeature[]>;
  /** Rule features by catalogue index, in feature order. */
  rules: Map<number, RuleFeature[]>;
  pyramid: NodeStore;
  /** For each source of the build, the saved catalogue index of the cell of its name. */
  refs: (number | undefined)[];
  /** A box index's tiles file (`tile-reuse.ts`). */
  tiles?: SavedTiles;
}

/** JSON drops undefined fields, and a parsed catalogue spells out some a cell's DSID leaves out. */
const canonical = (info: object): string =>
  JSON.stringify(
    Object.entries(info)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
  );

/**
 * The provenance of the cell at `source` when it is what `saved` records, else undefined:
 * an S-57 cell's files unchanged since, or a directory's DSID and datum areas.
 */
export function unchangedInfo(source: string, saved: CellInfo): CellInfo | undefined {
  const now = currentInfo(source);
  if (now.files !== undefined) {
    return now.name === saved.name && now.files === saved.files ? saved : undefined;
  }
  return canonical(now) === canonical(saved) ? (now as CellInfo) : undefined;
}

/**
 * The index saved in `indexDir` when it holds the cells of `dirs` by name in
 * the same order, at `leafZoom`, with each cell's reach; otherwise undefined
 * and the build starts afresh. A catalogue index names the same cell in both
 * builds, so the copied nodes' cell references stay right.
 */
export function savedIndex(
  indexDir: string,
  dirs: readonly string[],
  leafZoom: number
): SavedIndex | undefined {
  const saved = loadSaved(indexDir, leafZoom);
  const names = dirs.map(sourceName);
  if (
    !saved ||
    saved.leafZoom !== leafZoom ||
    names.join("\n") !== saved.cells.map((c) => c.name).join("\n")
  ) {
    return undefined;
  }
  return { ...saved, refs: dirs.map((_, i) => i) };
}

/**
 * The index saved in `indexDir` when it was built in a box at `leafZoom` and
 * its tiles file belongs to it (`readTiles`); otherwise undefined and nothing
 * is reused. Its cells are matched to `dirs` by name.
 */
export function savedBoxIndex(
  indexDir: string,
  dirs: readonly string[],
  leafZoom: number
): SavedIndex | undefined {
  const box = readBox(indexDir);
  const saved = box?.leafZoom === leafZoom ? loadSaved(indexDir, leafZoom) : undefined;
  const tiles =
    saved &&
    readTiles(
      indexDir,
      { minZoom: saved.pyramid.minZoom, leafZoom: saved.pyramid.leafZoom },
      saved.cells.length
    );
  if (!box || !saved || !tiles || !rectsEqual(tiles.box, boxRect(box.bbox))) {
    return undefined;
  }
  const at = new Map(saved.cells.map((c, j) => [c.name, j]));
  return { ...saved, refs: dirs.map((d) => at.get(sourceName(d))), tiles };
}

const rectsEqual = (a: Rect, b: Rect): boolean =>
  a.minX === b.minX && a.minY === b.minY && a.maxX === b.maxX && a.maxY === b.maxY;

/**
 * The index saved in `indexDir` with each cell's reach, when built at `leafZoom` by this index
 * version. One of an older version, which `loadChartIndex` still reads while the charts are away,
 * is not reused: its cells were read under older rules or without the unit conversion, and are
 * read again.
 */
function loadSaved(indexDir: string, leafZoom: number): Omit<SavedIndex, "refs"> | undefined {
  let saved: ReturnType<typeof loadChartIndex>;
  let reach: ReturnType<typeof readReach>;
  try {
    // A file missing or unreadable throws here too: the build starts afresh.
    if (!savedIndexIsCurrent(indexDir)) {
      return undefined;
    }
    // Copying roots reads every level, so the blocks are joined rather than read on demand.
    saved = loadChartIndex(indexDir, { whole: true });
    reach = readReach(indexDir, saved.catalogue.cells);
  } catch {
    return undefined;
  }
  const { pyramid, catalogue } = saved;
  // The saved pyramid reaches the edge zoom of the leaf zoom it was built for.
  if (pyramid.minZoom !== DEFAULT_BUILD.minZoom || pyramid.leafZoom !== edgeZoomFor(leafZoom)) {
    return undefined;
  }
  return {
    cells: catalogue.cells,
    reaches: reach.cells,
    leafZoom: reach.leafZoom,
    hazards: byCell(saved.hazards.features()),
    rules: byCell(saved.rules.features()),
    pyramid
  };
}

function byCell<T extends { cellRef: number }>(features: Iterable<T>): Map<number, T[]> {
  const out = new Map<number, T[]>();
  for (const f of features) {
    const own = out.get(f.cellRef) ?? [];
    own.push(f);
    out.set(f.cellRef, own);
  }
  return out;
}

/**
 * The saved nodes of each root in `roots` (single roots) that needs no build:
 * reached by none of `changed` (the reaches of every changed cell then and
 * now). A build stores every root of its range, so a root without saved
 * nodes lay outside the saved build's range and is built. Keyed by position
 * in `roots`.
 */
export function copiedRoots(
  saved: SavedIndex,
  changed: readonly CellReach[],
  roots: readonly RootRange[]
): Map<number, NodeColumns> {
  const { minZoom } = saved.pyramid;
  const out = new Map<number, NodeColumns>();
  roots.forEach((root, k) => {
    if (cellsReaching(root, minZoom, changed).length > 0) {
      return;
    }
    const cols = rootColumns(saved.pyramid, root.minX, root.minY);
    if (cols.z.length > 0) {
      out.set(k, cols);
    }
  });
  return out;
}

/** What a build takes from the saved index, by position in its roots. */
export interface ReusePlan {
  /** Roots copied whole. */
  copies: Map<number, NodeColumns>;
  /** The digests of a box build's roots copied whole. */
  digests: TileDigest[];
  /** What each other root's region job may copy, in a box build. */
  regions: Map<number, RegionSaved>;
}

/**
 * The roots a build copies: in a whole-set build those no changed cell
 * reaches (`copiedRoots`), in a box build those `boxReuse` finds; `now`
 * holds the new cells' reaches and, in a box build, the box and the cells'
 * identities by catalogue index.
 */
export function reusePlan(
  saved: SavedIndex | undefined,
  now: { reaches: CellReach[]; changed: number[]; box?: { box: Rect; ids: string[] } },
  roots: RootRange[]
): ReusePlan {
  const none: ReusePlan = { copies: new Map(), digests: [], regions: new Map() };
  if (!saved) {
    return none;
  }
  if (!saved.tiles) {
    const changed = now.changed.flatMap((i) => [now.reaches[i], saved.reaches[i]] as CellReach[]);
    return { ...none, copies: copiedRoots(saved, changed, roots) };
  }
  if (!now.box) {
    return none;
  }
  const { pyramid, reaches, tiles } = saved;
  const reuse = boxReuse({ pyramid, reaches, tiles }, { ...now.box, reaches: now.reaches }, roots);
  return {
    copies: new Map([...reuse.roots].map(([k, r]) => [k, r.cols])),
    digests: [...reuse.roots.values()].flatMap((r) => r.digests),
    regions: reuse.regions
  };
}
