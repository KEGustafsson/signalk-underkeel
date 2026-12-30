import fs from "fs";
import type { S101Dataset } from "@dirkwa/s-100/s101";
import { encFiles, encStamp, filesStamp, sharedLayers } from "./enc-wasm";

/** S-101 cells' files, read with `@dirkwa/s-100`. */

export type S101Module = typeof import("@dirkwa/s-100/s101");
export type GeometryModule = typeof import("@dirkwa/s-100/geometry");

/**
 * `@dirkwa/s-100` is an ES module, which Node's `require()` loads from 22.12 on; it declares
 * Node 22.18 or newer, which is what S-101 cells need here. It is loaded at the first S-101 cell
 * met, so on an older Node the plugin still starts and leaves S-101 cells out (`s101Readable`).
 */
let s100: { s101: S101Module; geometry: GeometryModule } | undefined;
export const s100Lib = (): { s101: S101Module; geometry: GeometryModule } =>
  (s100 ??= {
    s101: require("@dirkwa/s-100/s101") as S101Module,
    geometry: require("@dirkwa/s-100/geometry") as GeometryModule
  });

let readable: boolean | undefined;

/** Whether this Node can load the S-101 reader; S-101 cells are no cells where it cannot. */
export function s101Readable(): boolean {
  if (readable === undefined) {
    try {
      readable = nodeAtLeast(process.versions.node, S100_NODE) && Boolean(s100Lib());
    } catch {
      readable = false;
    }
  }
  return readable;
}

/** The oldest Node `@dirkwa/s-100` declares (its `engines.node`). */
const S100_NODE = [22, 18];

export const nodeAtLeast = (version: string, least: readonly number[]): boolean => {
  const v = version.split(".").map(Number);
  for (let i = 0; i < least.length; i++) {
    const a = v[i] ?? 0;
    const b = least[i] ?? 0;
    if (a !== b) {
      return a > b;
    }
  }
  return true;
};

/** An S-101 cell's files as read once: their stamp, then the base cell's bytes and its updates'. */
export interface S101Capture {
  files: string;
  bytes: Uint8Array[];
}

/** An S-101 cell a build settled on changed before the build was done: it is built again. */
export class InputsChanged extends Error {}

const CAPTURE_TRIES = 3;

/**
 * The files of the S-101 cell at `file`, read once for every phase of a build, in memory the
 * build's threads share. Stamped before and after the read, so the stamp names the bytes read:
 * a cell still being replaced is read again.
 */
export function captureS101(file: string): S101Capture {
  let why = "";
  for (let i = 0; i < CAPTURE_TRIES; i++) {
    why = "kept changing while it was read";
    try {
      // The stamp and the bytes come from one listing, so the stamp names every file read.
      const listed = encFiles(file);
      const files = filesStamp(listed);
      const parts = new Map(listed.map((f, j) => [String(j), fs.readFileSync(f)]));
      if (encStamp(file) === files) {
        return { files, bytes: Object.values(sharedLayers(parts)) };
      }
    } catch (err) {
      // An update replaced between listing and reading: read the cell again.
      why = `could not be read (${(err as Error).message})`;
    }
  }
  throw new InputsChanged(`${file} ${why}`);
}

/** The edition and update of a captured S-101 cell as one comparable number. */
export function s101CaptureRank(capture: S101Capture): number {
  try {
    return datasetRank(s101Dataset(capture.bytes));
  } catch {
    return -1;
  }
}

function datasetRank(ds: S101Dataset): number {
  const [edition, update] = ds.edition.split(".").map(Number);
  return ds.cancelled ? -1 : (edition ?? 0) * 100_000 + (update ?? ds.updates);
}

export function s101Dataset(bytes: readonly Uint8Array[]): S101Dataset {
  const [base, ...updates] = bytes;
  return s100Lib().s101.readS101(base as Uint8Array, updates);
}

export function readS101Dataset(file: string): S101Dataset {
  return s101Dataset(encFiles(file).map((f) => new Uint8Array(fs.readFileSync(f))));
}

/** The edition and update of the S-101 cell at `file` as one comparable number. */
export function s101VersionRank(file: string): number {
  try {
    return datasetRank(readS101Dataset(file));
  } catch {
    return -1;
  }
}
