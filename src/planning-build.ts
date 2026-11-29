import type { Bbox } from "./ingest/wfs";
import type { OdcBox, OdcSource } from "./odc-box";
import type { ChartIndex } from "./spatial/chart-index";
import type { OnProgress, WfsRefresher } from "./wfs-service";
import type { BoxJobDeps } from "./wfs-worker";
import { refreshJob } from "./wfs-worker";
import { cellsStamp, holdInputsOf, recordHold } from "./planning-restore";

export interface PlanningBuildDeps {
  dir: string;
  indexDir: string;
  settings: Omit<BoxJobDeps, "indexDir" | "inBox">;
  odcSource: OdcSource | undefined;
  odc: OdcBox;
  refresh: WfsRefresher;
  now: () => number;
  debug: ((msg: string) => void) | undefined;
}

export interface PlanningBuild {
  region: Bbox;
  bbox: Bbox;
  parts: readonly Bbox[] | undefined;
  started: number;
}

/**
 * Builds the planning index of a box from the WFS and Open Data Charts sources, and records it
 * so a later start can read it back. With the parts of the box it holds, or "again" when stopped.
 */
export async function buildPlanningIndex(
  d: PlanningBuildDeps,
  b: PlanningBuild,
  stop: AbortSignal,
  progress: OnProgress | undefined
): Promise<{ index: ChartIndex; own: readonly Bbox[] | undefined } | "again"> {
  const { dir, indexDir, settings } = d;
  const inputs = holdInputsOf({ dir, indexDir, job: () => settings, odc: d.odcSource });
  const read = cellsStamp(inputs);
  // Taken before the tiles are staged, so charts that change while the build runs are seen.
  const charts = d.odcSource?.tiles.key(b.bbox);
  const deps = { ...settings, indexDir, inBox: true };
  // A read that fails builds the box without the charts: their water reads no coverage.
  const { built, failed } = await d.odc.around(b.bbox, b.started, stop, async (odc) => {
    const made = refreshJob(deps, dir, b.bbox, b.started, b.parts, odc);
    // A plan waits for this download: a layer the WFS breaks off is tried again.
    const job = made.download ? { ...made, download: { ...made.download, retry: true } } : made;
    const result = await d.refresh({ ...job, lowPriority: true }, stop, progress);
    // Without a WFS download the box is built whole, whatever corridor was asked for.
    return { ...result, own: job.download === undefined ? undefined : b.parts };
  });
  if (stop.aborted) {
    return "again";
  }
  if (failed !== undefined) {
    d.debug?.(`planning box built without Open Data Charts: ${failed}`);
  }
  const { index, own } = built;
  try {
    // Built without the charts it should hold, or from charts since replaced, it is not read
    // back as current.
    const current = failed === undefined && d.odcSource?.tiles.key(b.bbox) === charts;
    const readAs = current ? read : undefined;
    recordHold(inputs, { region: b.region, bbox: b.bbox, parts: own }, d.now(), readAs);
  } catch (err) {
    // Unsaved, it costs only the next build: the index is not read back.
    d.debug?.(`planning box record not saved: ${(err as Error).message}`);
  }
  return { index, own };
}
