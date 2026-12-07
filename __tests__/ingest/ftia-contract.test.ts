import fc from "fast-check";
import fs from "fs";
import path from "path";
import type { FtiaLayers, FtiaObject } from "../../src/ingest/ftia-contract";
import { contractObjects, fromRegister, halfUp } from "../../src/ingest/ftia-contract";
import { RULE_LAYERS, parseRuleLayer } from "../../src/ingest/rule-features";
import { registerLayers, registerObjects } from "../../src/ingest/wfs-ftia";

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

  test("every object is named the register's, so its classes are read on the FTIA's scale", () => {
    expect(made.filter((o) => !fromRegister(o.id)).map((o) => o.id)).toEqual([]);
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

describe("register features whose geometry cannot be read", () => {
  const unreadable = fc.constantFrom<unknown>(
    null,
    { type: "Point", coordinates: [] },
    { type: "GeometryCollection", geometries: [] },
    { type: "MultiPolygon", coordinates: [] },
    { type: "MultiLineString", coordinates: [] },
    {
      type: "Polygon",
      coordinates: [
        [
          [22, 60],
          [22.1, 60],
          [22, 60]
        ]
      ]
    },
    { type: "Polygon", coordinates: [[[22, 60], [22.1, 60], null, [22, 60]]] },
    { type: "LineString", coordinates: [[22, 60]] },
    {
      type: "LineString",
      coordinates: [
        [22, 60],
        [NaN, 60.1]
      ]
    }
  );
  const placed = fc.constantFrom(
    "lines",
    "leading",
    "restrictions",
    "signs",
    "bridges",
    "opening"
  ) as fc.Arbitrary<keyof FtiaLayers>;
  const inserts = fc.array(fc.tuple(placed, unreadable, fc.nat()), { minLength: 1, maxLength: 6 });

  test("are left out and counted; the register's other objects are those made without them", () => {
    const clean = registerObjects(contract.input);
    expect(clean.objects).toEqual(contractObjects(contract.input));
    expect(clean.counts).toEqual({ objects: contract.objects.length });
    fc.assert(
      fc.property(inserts, (bad) => {
        const input: Record<string, unknown[]> = {};
        for (const [k, v] of Object.entries(contract.input)) {
          input[k] = [...(v ?? [])];
        }
        bad.forEach(([layer, geometry, at], i) => {
          const list = (input[layer] ??= []);
          const props = { id: 9000 + i, rajoitustyypit: "1", vlmlajityyppi: 15, rajoitusarvo: 5 };
          list.splice(at % (list.length + 1), 0, { geometry, properties: props });
        });
        const r = registerObjects(input as FtiaLayers, ["opening"]);
        // Every object the cell is written with parses as the index build reads it.
        const layers = registerLayers(r.objects);
        for (const cls of RULE_LAYERS) {
          const layer = layers[cls];
          if (layer) {
            parseRuleLayer(cls, layer, 0);
          }
        }
        return (
          JSON.stringify(r.objects) === JSON.stringify(clean.objects) &&
          r.counts.malformed?.count === bad.length &&
          r.counts.failed?.[0] === "opening"
        );
      }),
      { numRuns: 300 }
    );
  });

  test("the first is named; a contract that throws leaves the register out, named in failed", () => {
    const r = registerObjects({
      restrictions: [{ id: 7, geometry: { type: "MultiPolygon", coordinates: [] } }]
    });
    expect(r.counts).toEqual({
      objects: 0,
      malformed: { count: 1, first: "restrictions 7: GeoJSON MultiPolygon is empty" }
    });
    // A register feature that is not an object: the contract reads its properties and throws.
    const throws = registerObjects({ register: [null] } as unknown as FtiaLayers);
    expect(throws.objects).toEqual([]);
    expect(throws.counts.failed).toEqual([expect.stringMatching(/^objects \(/)]);
  });
});
