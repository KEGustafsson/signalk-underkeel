import type { CellCatalogue } from "../ingest/cells";
import type { RuleFeature } from "../ingest/rule-features";
import type { CacheOptions } from "./block-cache";
import { cacheOf } from "./block-cache";
import type { FileSource } from "./block-reader";
import { sourceHolds } from "./block-reader";
import type { ChartIndex } from "./chart-index";
import { countedCells } from "./chart-index";
import { HazardIndex } from "./hazards";
import type { NodeColumns } from "./node-store";
import { adoptedColumns, NodeStore } from "./node-store";
import { RuleIndex } from "./rules";
import { openPyramidAs, pyramidColumns, pyramidFile } from "./store";

/**
 * A chart index as values another thread makes an equal index of (plan §6, the request
 * thread). The catalogue, the hazards' body and the rule features are copied when posted. A
 * pyramid read block by block is named by its file: the other thread opens the same file with
 * a block cache of its own, and reads it only while the file at the path is still that one
 * (`block-reader.ts`). A pyramid held in memory goes as its columns.
 *
 * The living chart's adjustments are not part of it: they change, and travel with each job.
 */
export interface IndexMount {
  catalogue: CellCatalogue;
  /** The body of `hazards.bin` (`HazardIndex.body`). */
  hazards: Uint8Array;
  rules: readonly RuleFeature[];
  minZoom: number;
  leafZoom: number;
  pyramid: { file: FileSource } | { cols: NodeColumns };
}

export function mountOf(index: ChartIndex): IndexMount {
  const store = index.pyramid;
  const file = pyramidFile(store);
  return {
    catalogue: index.catalogue,
    hazards: index.hazards.body,
    rules: index.rules.features(),
    minZoom: store.minZoom,
    leafZoom: store.leafZoom,
    pyramid:
      file && cacheOf(store) ? { file } : { cols: adoptedColumns(store) ?? pyramidColumns(store) }
  };
}

/**
 * The index of a mount. With `cache`, how a pyramid named by its file keeps its blocks. Throws
 * when the file is gone or is no longer the one the mount names.
 */
export function mountedIndex(m: IndexMount, cache?: CacheOptions): ChartIndex {
  const pyramid =
    "file" in m.pyramid
      ? openPyramidAs(m.pyramid.file, cache)
      : NodeStore.fromColumns(m.minZoom, m.leafZoom, m.pyramid.cols);
  pyramid.indexChildren();
  return countedCells({
    catalogue: m.catalogue,
    pyramid,
    hazards: new HazardIndex(m.hazards),
    rules: new RuleIndex(m.rules)
  });
}

/**
 * Whether blocks of a mounted index read as their stand-ins because its file is gone or was
 * replaced: a block was refused for that reason, or one was refused for good and the file at
 * the path is not the one mounted now. The first holds when the file is back, as after a
 * commit that failed between its renames and was undone (`commitChartIndex`): the block read
 * in between stays refused, so the mount is of no more use than one of a replaced file.
 */
export function mountLost(index: ChartIndex): boolean {
  const store = index.pyramid;
  const source = pyramidFile(store);
  const cache = cacheOf(store);
  if (source === undefined || cache === undefined) {
    return false;
  }
  return cache.fileLost || (cache.failed.size > 0 && !sourceHolds(source));
}
