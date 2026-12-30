import type { CellInfo } from "./ingest/cells";
import type { CellScan } from "./ingest/cell-source";
import { newestCopies, scanCellSources } from "./ingest/cell-source";
import { isAdvisorySource } from "./ingest/advisory";

/**
 * The base cells under `cellsDir` (`store`, in path order), and those with the S-101 cells
 * Charts Provider offers, one copy of each cell (`cells`) and the copies left out (`rivals`).
 */
export function cellInputs(
  cellsDir: string | undefined,
  s101Cells: readonly string[] = []
): { store: string[]; cells: string[]; rivals: string[] } {
  const scan = scanCellSources(cellsDir);
  return { store: scan.sources, ...scannedInputs(scan, s101Cells) };
}

/**
 * One copy of each cell of `scan` and the S-101 cells offered (`cells`), and every other copy
 * of them (`rivals`), those the scan left out included.
 */
export function scannedInputs(
  scan: CellScan,
  s101Cells: readonly string[]
): { cells: string[]; rivals: string[] } {
  const { cells, rivals } = newestCopies([...scan.sources, ...s101Cells]);
  return { cells, rivals: [...(scan.rivals ?? []), ...rivals] };
}

/** The base cells under `cellsDir` and those Charts Provider offers, one copy of each. */
export function cellSources(
  cellsDir: string | undefined,
  s101Cells: readonly string[] = []
): string[] {
  return cellInputs(cellsDir, s101Cells).cells;
}

/**
 * Whether finding `found` in `cellsDir` means its drive is most likely unmounted rather than
 * emptied: no S-57 cell is left, but `cells`, the catalogue of an index in use or saved, holds
 * some. A mount point stays as an empty directory, and taking it at face value would replace
 * an index of charted hazards with WFS depths alone, or with none.
 */
export function cellsMissing(
  cellsDir: string | undefined,
  found: readonly string[],
  cells: readonly Pick<CellInfo, "source">[] | undefined
): boolean {
  return (
    Boolean(cellsDir) &&
    found.length === 0 &&
    (cells?.some((c) => !isAdvisorySource(c.source)) ?? false)
  );
}

/**
 * `cellsMissing` for the cells directory alone: whether its cells `found` leave out the saved
 * cells read from it, those not read from Charts Provider's offer.
 */
export function storeCellsMissing(
  cellsDir: string | undefined,
  found: readonly string[],
  saved: readonly Pick<CellInfo, "offered" | "source">[] | undefined
): boolean {
  return cellsMissing(
    cellsDir,
    found,
    saved?.filter((c) => c.offered !== true)
  );
}
