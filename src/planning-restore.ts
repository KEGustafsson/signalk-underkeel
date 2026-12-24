import fs from "fs";
import path from "path";
import type { WfsConfig } from "./config";
import { writeFileDurable } from "./foundation/durable-file";
import { cellSources, sourceKeys } from "./index-loader";
import { DEFAULT_DREDGED, ODC_READING } from "./ingest/odc";
import type { Bbox } from "./ingest/wfs";
import type { OdcSource } from "./odc-box";
import { readBox } from "./spatial/build-box";
import { isOwnCell } from "./ingest/advisory";
import { transientReadError } from "./spatial/block-reader";
import { savedIndexIsCurrent } from "./spatial/chart-index";

/**
 * What the planning index on disk was built for, saved beside it once a build has committed
 * (`planning-box.ts`). A planning index is released from memory when it goes unused and is not
 * held across a restart, but its files stay: while this record says they still serve a trip's
 * region, from the same cells and settings and not too long ago, the index is read back in about
 * a second instead of downloaded and built again, which takes minutes.
 */
export interface SavedHold {
  /** The region asked for, and the box it was built in. */
  region: Bbox;
  bbox: Bbox;
  /** A corridor's boxes, when it was built for one. */
  parts?: Bbox[];
  /** When the build ended, epoch ms. */
  builtAt: number;
  /** What the build read (`holdStamp`): another stamp now means another index would be built. */
  stamp: string;
}

/** A saved planning index older than this is built again, ms: its depths are downloaded anew. */
export const RESTORE_MAX_AGE_MS = 7 * 24 * 3_600_000;

const VERSION = 1;

/** The record's file: beside the index directory, which a commit replaces whole. */
export const holdFile = (indexDir: string): string =>
  path.join(path.dirname(indexDir), `${path.basename(indexDir)}.held.json`);

/** What a planning build reads besides the region: its sources' stamps and its settings. */
export interface HoldInputs {
  /** The planning box's Traficom WFS cell directory. */
  dir: string;
  indexDir: string;
  config: WfsConfig | { radiusKm: number };
  cellsDir?: string;
  /** S-101 cells built with the S-57 cells, after them (`PluginConfig.s101Cells`). */
  s101Cells?: string[];
  leafZoom: number;
  source?: string;
  /** Open Data Charts depths, when that source is on. */
  odc?: OdcSource;
  /** The sources' stamps as one pass of `prepare` read them (`onePass`); read now when absent. */
  scanned?: () => Scan;
}

/** The stamps of the chart cells and of every source a build reads (with the WFS cell). */
interface Scan {
  cells: string[];
  sources: string[];
}

/** Reads every chart cell's header once: their stamps, and with the WFS cell's, the sources'. */
function scan(d: HoldInputs): Scan {
  const cells = cellSources(d.cellsDir, d.s101Cells);
  const keys = sourceKeys(cells);
  const wfs = "url" in d.config ? sourceKeys([d.dir]) : [];
  return { cells: keys, sources: [...keys, ...wfs].sort() };
}

/**
 * `d` with the sources read once for one pass of `prepare` (`readable`, the kept indexes it
 * looks at, `restorable` of the index a build replaces): they read the cells' headers at the
 * same moment. A build's own stamps, before it reads and after it commits (`cellsStamp`,
 * `recordHold`), are read afresh from `holdInputsOf`, never from this.
 */
export function onePass(d: HoldInputs): HoldInputs {
  let read: Scan | undefined;
  return { ...d, scanned: () => (read ??= scan(d)) };
}

/**
 * The stamp of what a build of `d` in `bbox` would read now: every source's edition and update,
 * the leaf zoom, the ENC source, the WFS depth settings, and the Open Data Charts meeting `bbox`
 * with the CATZOC assumed for them and how their cell is written. Undefined when a source cannot be read, or the charts meeting
 * `bbox` cannot be known yet.
 */
export function holdStamp(d: HoldInputs, bbox: Bbox): string | undefined {
  const wfs = "url" in d.config ? d.config : undefined;
  try {
    const charts = d.odc?.tiles.key(bbox);
    if (d.odc && charts === undefined) {
      return undefined;
    }
    return JSON.stringify({
      sources: (d.scanned ?? (() => scan(d)))().sources,
      leafZoom: d.leafZoom,
      source: d.source ?? null,
      wfs: wfs ? { url: wfs.url, catzoc: wfs.catzoc, via: wfs.viaChartsProvider } : null,
      ...(d.odc && {
        odc: {
          charts,
          catzoc: d.odc.catzoc,
          reading: ODC_READING,
          ...(d.odc.dredged && d.odc.dredged !== DEFAULT_DREDGED && { dredged: d.odc.dredged })
        }
      })
    });
  } catch {
    return undefined;
  }
}

/**
 * The stamp of the chart cells a build of `d` reads, taken before it reads them: undefined when
 * a source cannot be read. The planning box's WFS cell is left out: the build writes it itself.
 */
export function cellsStamp(d: HoldInputs): string | undefined {
  try {
    return JSON.stringify(sourceKeys(cellSources(d.cellsDir, d.s101Cells)));
  } catch {
    return undefined;
  }
}

/** `holdStamp` and `cellsStamp` of `d` in `bbox`, from one read of the cells' headers. */
function stampsNow(d: HoldInputs, bbox: Bbox): { stamp?: string; cells?: string } {
  let read: Scan;
  try {
    read = scan(d);
  } catch {
    return {};
  }
  const stamp = holdStamp({ ...d, scanned: () => read }, bbox);
  return stamp === undefined ? {} : { stamp, cells: JSON.stringify(read.cells) };
}

const isBbox = (v: unknown): v is Bbox =>
  Array.isArray(v) && v.length === 4 && v.every((x) => typeof x === "number" && Number.isFinite(x));

/** The record saved for `indexDir`, or undefined when there is none or it does not parse. */
export function readHold(indexDir: string): SavedHold | undefined {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(fs.readFileSync(holdFile(indexDir), "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const { region, bbox, parts, builtAt, stamp } = json;
  const partsOk = parts === undefined || (Array.isArray(parts) && parts.every(isBbox));
  if (json.version !== VERSION || !isBbox(region) || !isBbox(bbox) || !partsOk) {
    return undefined;
  }
  if (typeof builtAt !== "number" || !Number.isFinite(builtAt) || typeof stamp !== "string") {
    return undefined;
  }
  return { region, bbox, ...(parts !== undefined && { parts: parts as Bbox[] }), builtAt, stamp };
}

export function writeHold(indexDir: string, hold: SavedHold): void {
  writeFileDurable(holdFile(indexDir), JSON.stringify({ version: VERSION, ...hold }));
}

/** Removes the record: the index it describes is about to be replaced. */
export function dropHold(indexDir: string): void {
  fs.rmSync(holdFile(indexDir), { force: true });
}

/**
 * Drops the record of the index in `indexDir`, which failed to load with `err`, so it is neither
 * tried again nor kept by the build that follows, and throws `err`. A read error that may pass
 * (EMFILE, ENOMEM) keeps it. A record that cannot be removed stays: it fails its load again, no
 * worse than now.
 */
export function dropDamagedHold(indexDir: string, err: unknown): never {
  if (!transientReadError(err)) {
    try {
      dropHold(indexDir);
    } catch {
      // As above.
    }
  }
  throw err;
}

/** What a planning build of `deps` reads now, for the record kept beside its index. */
export function holdInputsOf(deps: {
  dir: string;
  indexDir: string;
  job(): Pick<HoldInputs, "config" | "cellsDir" | "s101Cells" | "leafZoom" | "source">;
  odc?: OdcSource;
}): HoldInputs {
  const { config, cellsDir, s101Cells, leafZoom, source } = deps.job();
  const { dir, indexDir, odc } = deps;
  return {
    dir,
    indexDir,
    config,
    leafZoom,
    ...(cellsDir !== undefined && { cellsDir }),
    ...(s101Cells !== undefined && { s101Cells }),
    ...(source !== undefined && { source }),
    ...(odc && { odc })
  };
}

/**
 * Saves what the index just committed in `d.indexDir` was built for at `now`, so it can be read
 * back. `read` is `cellsStamp` as the build began reading the cells. Nothing is saved when a
 * source's stamp cannot be read, or a cell changed since `read`: the index may hold the cell as
 * it was, and a record stamped with the new one would have it read back as current.
 */
export function recordHold(
  d: HoldInputs,
  held: { region: Bbox; bbox: Bbox; parts: readonly Bbox[] | undefined },
  now: number,
  read: string | undefined
): void {
  // The stamp recorded and the change check from one read, after the commit: a cell changed
  // after it is in neither, and the record then does not match the cells when next read.
  const { stamp, cells } = stampsNow({ ...d, scanned: undefined }, held.bbox);
  if (stamp === undefined || read === undefined || cells !== read || !builtFrom(d, cells)) {
    return;
  }
  const parts = held.parts?.map((p): Bbox => [p[0], p[1], p[2], p[3]]);
  writeHold(d.indexDir, {
    region: held.region,
    bbox: held.bbox,
    ...(parts && { parts }),
    builtAt: now,
    stamp
  });
}

/**
 * Whether the index committed in `d.indexDir` was built from exactly the chart cells `cells`
 * names: its box records the cells as the build read them, with the cells the build writes
 * itself, which a cell put back, or come and gone, between the build and the record would make
 * differ.
 */
function builtFrom(d: HoldInputs, cells: string): boolean {
  const built = (readBox(d.indexDir)?.sources ?? []).filter((key) => !isOwnKey(key)).sort();
  return JSON.stringify(built) === JSON.stringify([...(JSON.parse(cells) as string[])].sort());
}

/** A box source key of a cell the build writes itself (`cellKey` starts with the name). */
const isOwnKey = (key: string): boolean => isOwnCell({ name: key.split(" ")[0] });

const sameBbox = (a: Bbox, b: Bbox): boolean => a.every((v, i) => v === b[i]);

/**
 * The record of the planning index on disk when that index may be read back at `now` for a
 * build of `d`: the record's stamp is today's, it is not older than RESTORE_MAX_AGE_MS, and the
 * index in the directory is the one it describes, written by this version (its box and leaf
 * zoom as recorded). Undefined otherwise; the caller builds.
 */
export function restorable(d: HoldInputs, now: number): SavedHold | undefined {
  try {
    return restorableHold(d, now);
  } catch {
    return undefined;
  }
}

function restorableHold(d: HoldInputs, now: number): SavedHold | undefined {
  const hold = readHold(d.indexDir);
  if (!hold || now < hold.builtAt || now - hold.builtAt > RESTORE_MAX_AGE_MS) {
    return undefined;
  }
  if (hold.stamp !== holdStamp(d, hold.bbox)) {
    return undefined;
  }
  const box = savedIndexIsCurrent(d.indexDir) ? readBox(d.indexDir) : undefined;
  return box && box.leafZoom === d.leafZoom && sameBbox(box.bbox, hold.bbox) ? hold : undefined;
}
