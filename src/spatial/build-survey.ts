import { append } from "../foundation/arrays";
import type { ReadCell } from "../ingest/cell-reader";
import type { CellInfo } from "../ingest/cells";
import { isEncFile } from "../ingest/cell-source";
import type { EncReader } from "../ingest/enc-read-process";
import type { EncLayers } from "../ingest/enc-wasm";
import type { DepthFeature } from "../ingest/features";
import type { RuleFeature } from "../ingest/rule-features";
import { isS101File } from "../ingest/s101-cell";
import type { S101Capture } from "../ingest/s101-files";
import { captureS101 } from "../ingest/s101-files";
import type { CellReach } from "./build-items";
import { cellReach, DEFAULT_BUILD } from "./build-items";
import { reportProgress } from "./build-progress";
import type { SavedIndex } from "./build-reuse";
import { unchangedInfo } from "./build-reuse";
import { isNamedHazard } from "./chart-index";
import type { CellSource, ParsedCells } from "./parsed-cells";
import type { RootRange } from "./pyramid-build";

/** What a build reads of its cells before the roots: their layers, provenance and reach. */

/**
 * S-57 cells' layers, each read once per build through `reader` before the phase that needs
 * them: the cells the survey reads, then the rest of those reaching the roots to build. Read
 * in a child process, gdal3.js's WebAssembly memory is gone before the roots are built.
 * S-101 cells' files are read once in the same steps, so every phase parses one generation of
 * a cell. Directories are read by whoever needs them.
 */
export class EncReads {
  private readonly layers = new Map<string, EncLayers>();
  private readonly s101: Map<string, S101Capture>;

  constructor(
    private readonly reader: EncReader,
    private readonly parsed: ParsedCells,
    captures: ReadonlyMap<string, S101Capture> = new Map()
  ) {
    this.s101 = new Map(captures);
  }

  async fetch(sources: readonly string[]): Promise<void> {
    for (const s of sources) {
      if (isS101File(s) && !this.s101.has(s)) {
        this.s101.set(s, captureS101(s));
      }
    }
    const files = sources.filter((s) => isEncFile(s) && !this.layers.has(s));
    if (files.length === 0) {
      return;
    }
    const total = this.layers.size + new Set(files).size;
    let done = this.layers.size;
    reportProgress({ phase: "cells", done, total });
    const read = await this.reader(files, () => {
      done = Math.min(total, done + 1);
      reportProgress({ phase: "cells", done, total });
    });
    for (const [file, layers] of read) {
      this.layers.set(file, layers);
    }
    reportProgress({ phase: "cells", done: this.layers.size, total: this.layers.size });
  }

  of(source: string): EncLayers | undefined {
    if (!isEncFile(source)) {
      return undefined;
    }
    const layers = this.layers.get(source);
    if (!layers) {
      throw new Error(`${source} was not read before the build needed it`);
    }
    return layers;
  }

  /** The stamp of the S-101 cell's files as read. */
  stampOf(source: string): string | undefined {
    return this.captured(source)?.files;
  }

  private captured(source: string): S101Capture | undefined {
    if (!isS101File(source)) {
      return undefined;
    }
    const capture = this.s101.get(source);
    if (!capture) {
      throw new Error(`${source} was not read before the build needed it`);
    }
    return capture;
  }

  source(dir: string, ref: number, id?: string): CellSource {
    const layers = this.of(dir);
    const s101 = this.captured(dir);
    const c: CellSource = layers ? { dir, ref, layers } : s101 ? { dir, ref, s101 } : { dir, ref };
    return id === undefined ? c : { ...c, id };
  }

  /** The cell parsed, kept for the regions while the budget allows. */
  cell(dir: string, ref: number): ReadCell {
    const cell = this.parsed.cell(this.source(dir, ref));
    this.parsed.trim();
    return cell;
  }
}

export interface Survey {
  infos: CellInfo[];
  hazards: DepthFeature[];
  rules: RuleFeature[];
  reaches: CellReach[];
  /** Catalogue indices of the cells read anew: all of them without a saved index. */
  changed: number[];
}

/**
 * Reads each cell once for what the index keeps of it: provenance, named
 * hazards, rule features and reach. A cell the saved index holds unchanged keeps its saved
 * hazards, rules and reach, and only its DSID is read. Against a box index a cell is
 * unchanged when its identity (`ids`, `sourceIdentity`) is the one saved.
 */
export async function survey(
  job: { dirs: string[]; offered?: string[]; leafZoom: number; changed?: string[] },
  saved: SavedIndex | undefined,
  reads: EncReads,
  ids?: string[]
): Promise<Survey> {
  const opts = { ...DEFAULT_BUILD, leafZoom: job.leafZoom };
  const out: Survey = { infos: [], hazards: [], rules: [], reaches: [], changed: [] };
  const kept = job.dirs.map((dir, i) => {
    const j = saved?.refs[i];
    const was = j === undefined ? undefined : saved?.cells[j];
    if (!saved || j === undefined || !was) {
      return undefined;
    }
    if (saved.tiles) {
      return ids !== undefined && saved.tiles.ids[j] === ids[i] ? was : undefined;
    }
    return job.changed?.includes(dir) ? undefined : unchangedInfo(dir, was);
  });
  await reads.fetch(job.dirs.filter((d, i) => kept[i] === undefined || isS101File(d)));
  // An S-101 cell kept from the saved index is read now for the regions: one that changed since
  // it was judged unchanged is read anew, so each cell is of one generation.
  for (const [i, dir] of job.dirs.entries()) {
    if (isS101File(dir) && kept[i]?.files !== reads.stampOf(dir)) {
      kept[i] = undefined;
    }
  }
  const offered = new Set(job.offered);
  const origin = (dir: string, info: CellInfo): CellInfo => {
    const { offered: _was, ...rest } = info;
    return offered.has(dir) ? { ...rest, offered: true } : rest;
  };
  for (const [i, dir] of job.dirs.entries()) {
    const info = kept[i];
    const j = saved?.refs[i];
    if (saved && info && j !== undefined) {
      out.infos.push(origin(dir, info));
      const hazards = saved.hazards.get(j) ?? [];
      append(out.hazards, j === i ? hazards : hazards.map((f) => ({ ...f, cellRef: i })));
      const rules = saved.rules.get(j) ?? [];
      append(out.rules, j === i ? rules : rules.map((f) => ({ ...f, cellRef: i })));
      out.reaches.push(saved.reaches[j] as CellReach);
      continue;
    }
    const cell = reads.cell(dir, i);
    out.infos.push(origin(dir, cell.info));
    append(out.hazards, cell.features.filter(isNamedHazard));
    append(out.rules, cell.rules);
    out.reaches.push(cellReach(cell.features, opts));
    out.changed.push(i);
  }
  return out;
}

/** The roots of `range` that `box` also holds; all of `range` without a box. */
export function clipRange(
  range: RootRange | undefined,
  box: RootRange | undefined
): RootRange | undefined {
  if (!range || !box) {
    return range;
  }
  const r = {
    minX: Math.max(range.minX, box.minX),
    minY: Math.max(range.minY, box.minY),
    maxX: Math.min(range.maxX, box.maxX),
    maxY: Math.min(range.maxY, box.maxY)
  };
  return r.minX <= r.maxX && r.minY <= r.maxY ? r : undefined;
}
