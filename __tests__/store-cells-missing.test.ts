import fs from "fs";
import os from "os";
import path from "path";
import { savedCatalogue, storeCellsMissing } from "../src/index-loader";
import { ODC_SOURCE } from "../src/ingest/odc";

/**
 * Whether the cells directory's cells are away, beside S-101 cells Charts Provider offers
 * from its chart folder: only the saved cells read from the directory must be found in it.
 */

const STORE = "/data/enc";
const S57 = { name: "FI5SYNTH", source: "Traficom" };
const OFFERED = { name: "101FR00ABCDEF", source: "Shom", offered: true };

it("finds the store away while cells read from it are saved", () => {
  expect(storeCellsMissing(STORE, [], [S57, OFFERED])).toBe(true);
});

it("keeps to an index of offered cells alone, whichever of them are still offered", () => {
  expect(storeCellsMissing(STORE, [], [OFFERED])).toBe(false);
});

it("does not count advisory cells among those the store must hold", () => {
  expect(storeCellsMissing(STORE, [], [{ source: ODC_SOURCE }])).toBe(false);
});

it("finds nothing away while the store still holds a cell", () => {
  expect(storeCellsMissing(STORE, ["/data/enc/FI5SYNTH/FI5SYNTH.000"], [S57])).toBe(false);
});

it("takes an index without its catalogue for one that cannot be read", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-catalogue-"));
  try {
    expect(savedCatalogue(dir)).toBeUndefined();
    fs.writeFileSync(path.join(dir, "pyramid.bin"), "");
    expect(savedCatalogue(dir)).toBe("unreadable");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
