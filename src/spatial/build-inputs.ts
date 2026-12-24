import { sourceName } from "../ingest/cell-source";
import { isS101File } from "../ingest/s101-cell";
import { encStamp } from "../ingest/enc-wasm";
import type { S101Capture } from "../ingest/s101-files";
import { captureS101, InputsChanged, s101CaptureRank } from "../ingest/s101-files";
import type { BuildBox } from "./build-box";

/**
 * The one moment a build settles on its S-101 cells: each read once, the newest of its copies
 * by the bytes read, and the box recorded with what was read. Every phase of the build uses
 * these reads, and the build is handed over only while none of the copies changed since.
 */

export interface SettledInputs<J extends Settleable> {
  job: J;
  /** The chosen cells' reads, by path. */
  captures: Map<string, S101Capture>;
  /** Every copy's stamp when it was read, the chosen ones' and their rivals'. */
  stamps: Map<string, string>;
}

export interface Settleable {
  dirs: string[];
  rivals?: string[];
  box?: BuildBox;
}

export function settleS101<J extends Settleable>(job: J): SettledInputs<J> {
  const captures = new Map<string, S101Capture>();
  const stamps = new Map<string, string>();
  const read = (dir: string): S101Capture => {
    const c = captureS101(dir);
    stamps.set(dir, c.files);
    return c;
  };
  const rivals = (job.rivals ?? []).filter(isS101File);
  const dirs = job.dirs.map((dir) => {
    if (!isS101File(dir)) {
      return dir;
    }
    const name = sourceName(dir);
    let best = { dir, capture: read(dir) };
    let rank = s101CaptureRank(best.capture);
    for (const rival of rivals.filter((r) => sourceName(r) === name)) {
      const capture = read(rival);
      const r = s101CaptureRank(capture);
      if (r > rank) {
        best = { dir: rival, capture };
        rank = r;
      }
    }
    captures.set(best.dir, best.capture);
    return best.dir;
  });
  const box = job.box && { ...job.box, sources: settledSources(job.box.sources, captures) };
  return { job: { ...job, dirs, ...(box ? { box } : {}) }, captures, stamps };
}

/**
 * `sources` (`sourceKeys`) with each chosen S-101 cell's key from its read, so the next start
 * compares its cells with what the build read.
 */
function settledSources(sources: readonly string[], captures: Map<string, S101Capture>): string[] {
  const read = new Map([...captures].map(([dir, c]) => [`${sourceName(dir)} files `, c.files]));
  return sources
    .map((key) => {
      for (const [prefix, files] of read) {
        if (key.startsWith(prefix)) {
          return prefix + files;
        }
      }
      return key;
    })
    .sort();
}

/** Throws `InputsChanged` when a copy read in `settled` has changed or gone since. */
export function checkSettled(settled: Pick<SettledInputs<Settleable>, "stamps">): void {
  for (const [dir, files] of settled.stamps) {
    let now: string | undefined;
    try {
      now = encStamp(dir);
    } catch {
      now = undefined;
    }
    if (now !== files) {
      throw new InputsChanged(`the S-101 cell ${sourceName(dir)} changed during the build`);
    }
  }
}
