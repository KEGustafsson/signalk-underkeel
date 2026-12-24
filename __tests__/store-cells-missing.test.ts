import { storeCellsMissing } from "../src/index-loader";
import { ODC_SOURCE } from "../src/ingest/odc";

/**
 * Whether the ENC store's cells are away, beside S-101 cells Charts Provider offers from its
 * chart folder: only the saved cells that came from the store must be found in it.
 */

const STORE = "/data/enc";
const OFFICIAL = "/data/charts/enc/101FR00ABCDEF/101FR00ABCDEF.000";
const ODC = "/data/charts/odc_S-100/101ODCXZ12-1-2.000";
const S57 = { name: "FI5SYNTH", source: "Traficom" };

it("finds the store away while its cells are saved, whatever S-101 cells are offered", () => {
  expect(storeCellsMissing(STORE, [], [OFFICIAL, ODC], [S57])).toBe(true);
});

it("keeps an index of offered S-101 cells alone, with no cell in the store", () => {
  const saved = [{ name: "101FR00ABCDEF", source: "Shom" }];
  expect(storeCellsMissing(STORE, [], [OFFICIAL], saved)).toBe(false);
});

it("does not count advisory cells among those the store must hold", () => {
  const saved = [{ name: "OD1ODC01", source: ODC_SOURCE }];
  expect(storeCellsMissing(STORE, [], [], saved)).toBe(false);
});

it("finds nothing away while the store still holds a cell", () => {
  expect(storeCellsMissing(STORE, ["/data/enc/FI5SYNTH/FI5SYNTH.000"], [], [S57])).toBe(false);
});
