import path from "path";
import type { PluginConfig } from "./config";
import type { CellInfo } from "./ingest/cells";
import type { CellScan } from "./ingest/cell-source";
import { lackingNote, staleNote } from "./ingest/advisory";
import { readCellInfo } from "./ingest/cell-reader";
import { savedIndexIsCurrent } from "./spatial/chart-index";
import { readSource } from "./spatial/build-source";

/**
 * The ENC source an index was built from, as the settings name it: a cells directory, or a
 * collection signalk-charts-provider-simple shares. Recorded with the index, so a source left
 * without cells can be told apart from the source the index came from: a cells directory that
 * is gone or empty most likely sits on a drive that is not mounted, and its saved index is
 * used meanwhile, while a source the user chose since was never the saved index's.
 *
 * A collection is recorded by its id, not the directory it resolves to: the charts provider
 * may keep its store elsewhere than the default path read while it is still starting. The
 * whole store holds every collection, so an index of one collection, as saved before version
 * 3 of the configuration, is the whole store's too.
 */

const PROVIDER = "charts-provider:";

/** Whether an index saved from `saved` was built from the cells `now` names. */
function sameSource(saved: string, now: string | undefined): boolean {
  return saved === now || (now === `${PROVIDER}*` && saved.startsWith(PROVIDER));
}

/** The source `cfg` reads its S-57 cells from; undefined without one. */
export function indexSource(
  cfg: Pick<PluginConfig, "cellsDir" | "chartsProviderEnc">
): string | undefined {
  if (cfg.chartsProviderEnc !== undefined) {
    return `${PROVIDER}${cfg.chartsProviderEnc}`;
  }
  return cfg.cellsDir ? `dir:${path.resolve(cfg.cellsDir)}` : undefined;
}

/**
 * Why the index in `indexDir` was not built from the source `cfg` reads, or undefined when it
 * was, or records no source (an index saved by an older version).
 */
export function sourceChanged(
  cfg: Pick<PluginConfig, "cellsDir" | "chartsProviderEnc">,
  indexDir: string
): string | undefined {
  const saved = readSource(indexDir);
  const now = indexSource(cfg);
  return saved !== undefined && !sameSource(saved, now)
    ? `the saved index was built from ${describe(saved)}, not ${now === undefined ? "the cells now set" : describe(now)}`
    : undefined;
}

function describe(source: string): string {
  return source.startsWith(PROVIDER)
    ? `Charts Provider's ${source.slice(PROVIDER.length)}`
    : source.slice(source.indexOf(":") + 1);
}

/**
 * `found`, a scan of the cells directory or why it says nothing of the saved index, except
 * that cells away from a source the saved index was not built from are none: an unmounted
 * drive keeps the saved index, but only one built from the cells now set.
 */
export function cellsNow(
  found: { scan: CellScan } | { away: string },
  cfg: Pick<PluginConfig, "cellsDir" | "chartsProviderEnc">,
  indexDir: string
): { scan: CellScan; note?: string } | { away: string } {
  const moved = "away" in found ? sourceChanged(cfg, indexDir) : undefined;
  return "away" in found && moved !== undefined
    ? {
        scan: { sources: [], skipped: [] },
        note: `${found.away}; not using the saved index: ${moved}`
      }
    : found;
}

/**
 * Why the index in `indexDir` is not this configuration's when `cfg` sets no ENC source at
 * all, as when the source is cleared, though the index records one; undefined otherwise.
 */
export function sourceDropped(
  cfg: Pick<PluginConfig, "cellsDir" | "chartsProviderEnc">,
  indexDir: string
): string | undefined {
  return indexSource(cfg) === undefined ? sourceChanged(cfg, indexDir) : undefined;
}

/**
 * `refused`, why the saved index is not loaded as it stands when it cannot be rebuilt because
 * `unbuilt` holds (the charts are away, or no source is set): it holds advisory depths whose
 * source is off, it records an ENC source and none is set now, or it is of an older index
 * version or a header of it is damaged, when its depths may be in feet and its overhead
 * objects not held across their water. Every path that loads a saved index without a build
 * asks this one predicate. `mismatch`, why the saved index is not used as is: none is saved, those, the source is on
 * and the saved index lacks its cell, or the index was saved by an older version of its
 * pyramid or hazard file.
 */
export function savedMatches(
  cfg: PluginConfig,
  indexDir: string,
  saved: readonly CellInfo[] | undefined,
  extraDirs: string[]
): { refused: (unbuilt: string) => string | undefined; mismatch: string | undefined } {
  const stale = staleNote(cfg, saved);
  const outdated = saved !== undefined && !currentIndex(indexDir);
  const sources = extraDirs.map((d) => readCellInfo(d).source);
  const lacking = lackingNote(sources, saved);
  const dropped = saved && sourceDropped(cfg, indexDir);
  const mismatch =
    saved === undefined
      ? `no index saved in ${indexDir}`
      : stale
        ? `the saved one ${stale}`
        : outdated
          ? `the saved one ${OUTDATED}`
          : lacking !== undefined
            ? `the saved one ${lacking}`
            : dropped;
  const refusal = stale
    ? `the saved index ${stale}; choose the charts provider`
    : dropped && extraDirs.length === 0
      ? `not using the saved index: ${dropped}; choose the charts provider`
      : undefined;
  const refused = (unbuilt: string): string | undefined =>
    refusal ?? (outdated ? `the saved index ${OUTDATED}, and ${unbuilt}` : undefined);
  return { refused, mismatch };
}

const OUTDATED = "is from an older index version or its header is damaged";

/** `savedIndexIsCurrent`, false where a file of the index cannot be read. */
function currentIndex(indexDir: string): boolean {
  try {
    return savedIndexIsCurrent(indexDir);
  } catch {
    return false;
  }
}
