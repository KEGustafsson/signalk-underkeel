import fs from "fs";
import path from "path";
import type { FtiaLayers, FtiaObject } from "../../src/ingest/ftia-contract";
import { contractObjects, halfUp } from "../../src/ingest/ftia-contract";

/**
 * The contract with Open Data Charts: `fixtures/ftia-contract.json` is a copy of its
 * `tests/data/ftia-contract.json`, the FTIA's layers and the S-57 objects both repositories make
 * of them. Its `odc/ftia.py` makes them in Python; this module in TypeScript. Geometry computed
 * with cosines may differ in its last unit in either language, so coordinates agree to 2e-7°;
 * everything else is equal.
 */

interface Contract {
  input: FtiaLayers;
  objects: FtiaObject[];
}

const contract = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "..", "fixtures", "ftia-contract.json"), "utf8")
) as Contract;

function coordinatesAgree(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= 2e-7;
  }
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((x, i) => coordinatesAgree(x, b[i]))
  );
}

describe("the FTIA contract with Open Data Charts", () => {
  const made = contractObjects(contract.input);

  test("the same objects, in the same order, with the same attributes", () => {
    expect(made.map((o) => [o.class, o.id, o.properties])).toEqual(
      contract.objects.map((o) => [o.class, o.id, o.properties])
    );
  });

  test("the same geometry", () => {
    const disagree = made.filter(
      (o, i) =>
        o.geometry.type !== contract.objects[i]?.geometry.type ||
        !coordinatesAgree(o.geometry.coordinates, contract.objects[i]?.geometry.coordinates)
    );
    expect(disagree.map((o) => o.id)).toEqual([]);
  });

  test("halves round up, as Open Data Charts rounds them", () => {
    expect([halfUp(0.25, 1), halfUp(3.125, 2), halfUp(88.25, 1)]).toEqual([0.3, 3.13, 88.3]);
  });
});
