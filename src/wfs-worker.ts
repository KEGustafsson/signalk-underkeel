import fs from "fs";
import { isMainThread } from "worker_threads";
import type { WfsConfig } from "./config";
import { isOdcS101Cell } from "./ingest/s101-cell";
import { cellInputs, savedCatalogue, sourceKeys, storeCellsMissing } from "./index-loader";
import type { EncReader } from "./ingest/enc-read-process";
import type { OdcCellJob, OdcCounts } from "./ingest/odc";
import { writeOdcCell } from "./ingest/odc";
import type { Bbox, WfsDownload, WfsFetch } from "./ingest/wfs";
import { downloadWfsCell, FTIA_WFS_URL } from "./ingest/wfs";
import { isAdvisorySource } from "./ingest/advisory";
import type { ChartIndex } from "./spatial/chart-index";
import { readBox } from "./spatial/build-box";
import { reportProgress } from "./spatial/build-progress";
import type { BuildJob, BuildReply, IndexParts } from "./spatial/build-worker";
import { builtReply, runBuild, serveBuildProcess } from "./spatial/build-worker";
import { wfsUrl } from "./charts-provider-wfs";

/**
 * A Traficom WFS refresh off the event loop: download, parse, clip and write the cell, then
 * build and stage the index. The 10 km box is a 22 MB page whose parse and clip blocked the
 * main thread for 0.3–0.5 s on x86 and took 100 MB of its heap. It runs in a child process
 * (`runBuildProcess`); the staging directory, the index when the main thread holds it whole,
 * and the feature counts come back, and the main thread commits the index.
 */

export interface WfsJob {
  /** Absent for a box of ENC cells alone: the index is rebuilt around the vessel only. */
  download?: Omit<WfsDownload, "fetch" | "signal" | "now"> & { now: string };
  /** The Open Data Charts tiles staged for the box, written as its cell before the build. */
  odc?: OdcCellJob;
  /** The S-57 cells found under it, then `s101Cells`, are built ahead of `build.dirs`. */
  cellsDir?: string;
  s101Cells?: string[];
  /**
   * Finding no S-57 cell in `cellsDir` fails the refresh and keeps the index in use: the
   * charts provider's store is away, as on a drive unmounted. Without it the refresh fails so
   * too while the index saved in `build.indexDir` holds S-57 cells (`cellsMissing`); with
   * WFS depths alone, or none, a WFS download builds whatever ENC the provider has.
   */
  cellsRequired?: boolean;
  /** The index in use holds charted cells read from `cellsDir`, which offered cells never replace. */
  storeRequired?: boolean;
  /** Builds in this box (plan §4.2), not whole. */
  box?: Bbox;
  build: BuildJob;
  /** Runs at the lowest CPU priority: a planning box (`planning-box.ts`). */
  lowPriority?: boolean;
}

/** What the box service builds its refresh jobs from (`WfsService`). */
export interface BoxJobDeps {
  config: WfsConfig | { radiusKm: number };
  inBox: boolean;
  cellsDir?: string;
  /** S-101 cells built with the S-57 cells, after them (`PluginConfig.s101Cells`). */
  s101Cells?: string[];
  index: () => ChartIndex | undefined;
  leafZoom: number;
  indexDir: string;
  cacheDir?: string;
  source?: string;
}

/**
 * Whether the index in use holds charted cells, and charted cells read from the cells
 * directory: an index of charted hazards is kept while its cells are away.
 */
function chartedUse(index: ChartIndex | undefined): { cells: boolean; storeRequired: boolean } {
  const charted = index?.catalogue.cells.filter((c) => !isAdvisorySource(c.source)) ?? [];
  return { cells: charted.length > 0, storeRequired: charted.some((c) => c.offered !== true) };
}

/**
 * The refresh of the box `bbox`, started at `now`, with its WFS cell kept in `cellDir`; with
 * `parts` (a corridor within `bbox`), the cell covers them alone. With `odc`, the Open Data
 * Charts tiles staged for the box are its cell too.
 */
export function refreshJob(
  deps: BoxJobDeps,
  cellDir: string,
  bbox: Bbox,
  now: number,
  parts?: readonly Bbox[],
  odc?: OdcCellJob
): WfsJob {
  const { config, inBox, cellsDir, s101Cells } = deps;
  const wfs = "url" in config ? config : undefined;
  // With advisory depths alone in use an empty cells directory loses nothing.
  const { cells, storeRequired } = chartedUse(deps.index());
  // Both cells are written again, so past a box neither keeps its saved roots.
  const dirs = [...(wfs ? [cellDir] : []), ...(odc ? [odc.dir] : [])];
  return {
    download: wfs && {
      url: wfsUrl(wfs.url, wfs.viaChartsProvider),
      bbox,
      ...(parts && { parts }),
      dir: cellDir,
      now: new Date(now).toISOString(),
      catzoc: wfs.catzoc,
      // The FTIA's fairway register beside the depths (CC BY 4.0): lines, rules, bridges.
      linesUrl: wfsUrl(FTIA_WFS_URL, wfs.viaChartsProvider)
    },
    cellsDir,
    ...(s101Cells && { s101Cells }),
    ...(odc && { odc }),
    // WFS and Open Data Charts depths are built whatever ENC the charts provider has, but an
    // index of charted hazards is kept while its cells are away, not replaced by depths alone.
    cellsRequired: (!wfs && !odc) || cells,
    ...(storeRequired && { storeRequired }),
    box: inBox ? bbox : undefined,
    build: {
      dirs,
      leafZoom: deps.leafZoom,
      indexDir: deps.indexDir,
      ...(deps.cacheDir === undefined ? {} : { cacheDir: deps.cacheDir }),
      source: deps.source,
      ...(inBox ? {} : { changed: dirs })
    }
  };
}

export type WfsCounts = Awaited<ReturnType<typeof downloadWfsCell>>;

export const NO_FEATURES: WfsCounts = {
  depthAreas: 0,
  dredgedAreas: 0,
  soundings: 0,
  lines: 0,
  objects: 0
};

export interface WfsReply extends BuildReply {
  features?: WfsCounts;
  odc?: OdcCounts;
}

/**
 * The S-57 cells under `cellsDir` and the S-101 cells, found before the download. Scanning and stamping the 698
 * NOAA cells took 31–47 ms (x86), so the refresh does it, not the event loop.
 */
export function refreshCells(job: WfsJob): RefreshCells {
  const { store, cells, rivals } = cellInputs(job.cellsDir, job.s101Cells);
  if (job.cellsDir === undefined || store.length > 0) {
    return { cells, rivals };
  }
  // Open Data Charts S-101 cells are advisory: they never stand in for the charts away.
  const charted = cells.some((f) => !isOdcS101Cell(f));
  // With no index in use, or one of WFS depths alone, the saved catalogue still tells; one
  // that cannot be read tells nothing, and the index in use is kept.
  const saved = savedCatalogue(job.build.indexDir);
  if (
    job.storeRequired === true ||
    (job.cellsRequired && (!charted || saved === "unreadable")) ||
    (saved !== "unreadable" && storeCellsMissing(job.cellsDir, store, saved))
  ) {
    throw new Error(`no S-57 cell found in ${job.cellsDir}`);
  }
  return { cells, rivals };
}

/** A refresh's chart cells, and the other copies of its S-101 cells (`newestCopies`). */
export interface RefreshCells {
  cells: string[];
  rivals: string[];
}

/**
 * The build once the WFS cell is downloaded: `cells` first and, for a box, every source's
 * stamp as it is now, so a cell downloaded for the first time is recorded by its edition.
 */
export function refreshBuild(job: WfsJob, { cells, rivals }: RefreshCells): BuildJob {
  const offered = [...cells, ...rivals].filter((c) => job.s101Cells?.includes(c));
  const { changed, ...build } = {
    ...job.build,
    dirs: [...cells, ...job.build.dirs],
    ...(offered.length > 0 && { offered }),
    ...(rivals.length > 0 && { rivals })
  };
  if (job.box) {
    return { ...build, box: { bbox: job.box, sources: sourceKeys(build.dirs) } };
  }
  // Past its box an index built in one is no coverage: none of its roots is copied.
  return changed && !readBox(build.indexDir) ? { ...build, changed } : build;
}

/**
 * Writes the Open Data Charts cell of `job`, when it has one, before its build; the job to
 * build. A cell that cannot be written is left out of the build, so the box is built with the
 * ENC and WFS depths alone, as when the tiles could not be read.
 */
export function writeOdc(job: WfsJob): { job: WfsJob; odc?: OdcCounts } {
  if (!job.odc) {
    return { job };
  }
  try {
    return { job, odc: writeOdcCell(job.odc) };
  } catch (err) {
    const dir = job.odc.dir;
    const dirs = job.build.dirs.filter((d) => d !== dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // A cell left behind is out of the build all the same; the next refresh writes it again.
    }
    const odc = { tiles: 0, features: 0, skipped: 0, error: (err as Error).message };
    return { job: { ...job, build: { ...job.build, dirs } }, odc };
  }
}

export async function runWfsJob(
  job: WfsJob,
  fetch: WfsFetch,
  signal?: AbortSignal,
  reader?: EncReader
): Promise<{ staging: string; index: IndexParts; features: WfsCounts; odc?: OdcCounts }> {
  const cells = refreshCells(job);
  if (job.download) {
    reportProgress({ phase: "download" });
  }
  const features = job.download
    ? await downloadWfsCell({ ...job.download, now: new Date(job.download.now), fetch, signal })
    : NO_FEATURES;
  const written = writeOdc(job);
  const built = await runBuild(refreshBuild(written.job, cells), reader);
  return { ...built, features, ...(written.odc && { odc: written.odc }) };
}

if (isMainThread && require.main === module && process.send) {
  serveBuildProcess(
    (job: WfsJob, reader) =>
      runWfsJob(job, globalThis.fetch, undefined, reader).then((r): WfsReply => ({
        ...builtReply(r),
        features: r.features,
        ...(r.odc && { odc: r.odc })
      })),
    (job) => job.build.heapMb,
    (job) => job.lowPriority === true
  );
}
