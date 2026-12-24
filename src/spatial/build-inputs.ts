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
  /** Every copy's stamp when it was read or, out of the box, looked at; `ABSENT` when gone. */
  stamps: Map<string, string>;
  /** The `job.dirs` that reach the box, for a box build. */
  reached?: string[];
}

export interface Settleable {
  dirs: string[];
  rivals?: string[];
  box?: BuildBox;
}

const ABSENT = "absent";

const stampNow = (dir: string): string => {
  try {
    return encStamp(dir);
  } catch {
    return ABSENT;
  }
};

/**
 * `job` settled on its S-101 cells. With `inBox`, the cells it leaves out are only stamped, as
 * are their other copies: one that changes is caught at handoff, and the box costs no reads.
 */
export function settleS101<J extends Settleable>(
  job: J,
  inBox?: (dirs: string[]) => string[]
): SettledInputs<J> {
  const rivals = (job.rivals ?? []).filter(isS101File);
  const stamps = new Map<string, string>();
  for (const dir of [...job.dirs.filter(isS101File), ...rivals]) {
    stamps.set(dir, stampNow(dir));
  }
  const reaching = new Set(inBox ? inBox(job.dirs) : job.dirs);
  const captures = new Map<string, S101Capture>();
  const read = (dir: string): S101Capture => {
    const c = captureS101(dir);
    stamps.set(dir, c.files);
    return c;
  };
  const dirs = job.dirs.map((dir) =>
    isS101File(dir) && reaching.has(dir) ? newestCopy(dir, rivals, read, captures) : dir
  );
  const reached = inBox && dirs.filter((d, i) => reaching.has(job.dirs[i] as string));
  const box = job.box && { ...job.box, sources: settledSources(job.box.sources, captures) };
  return {
    job: { ...job, dirs, ...(box ? { box } : {}) },
    captures,
    stamps,
    ...(reached ? { reached } : {})
  };
}

/**
 * The newest of `dir` and its `rivals` by the bytes read, its read kept in `captures`. A rival
 * that cannot be read is left out, as the plan leaves out a copy it cannot rank; its stamp
 * still tells at handoff whether it came back.
 */
function newestCopy(
  dir: string,
  rivals: readonly string[],
  read: (dir: string) => S101Capture,
  captures: Map<string, S101Capture>
): string {
  const name = sourceName(dir);
  let best = { dir, capture: read(dir) };
  let rank = s101CaptureRank(best.capture);
  for (const rival of rivals.filter((r) => r !== dir && sourceName(r) === name)) {
    let capture: S101Capture;
    try {
      capture = read(rival);
    } catch {
      continue;
    }
    const r = s101CaptureRank(capture);
    if (r > rank) {
      best = { dir: rival, capture };
      rank = r;
    }
  }
  captures.set(best.dir, best.capture);
  return best.dir;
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
    if (stampNow(dir) !== files) {
      throw new InputsChanged(`the S-101 cell ${sourceName(dir)} changed during the build`);
    }
  }
}
