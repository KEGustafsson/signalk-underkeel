import fc from "fast-check";
import fs from "fs";
import path from "path";
import type { FtiaLayers, FtiaObject } from "../../src/ingest/ftia-contract";
import {
  contractObjects,
  fromRegister,
  GEOMETRY_READ,
  halfUp
} from "../../src/ingest/ftia-contract";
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
  /** Geometry the index cannot read, none with a first position the contract could read. */
  const unplaced: unknown[] = [
    null,
    { type: "Point", coordinates: [] },
    { type: "GeometryCollection", geometries: [] },
    { type: "MultiPolygon", coordinates: [] },
    { type: "MultiLineString", coordinates: [] },
    { type: "MultiLineString", coordinates: [[], [[22, 60]]] },
    { type: "Point", coordinates: "22,60" },
    { type: "LineString", coordinates: [[NaN, 60]] }
  ];
  /** Geometry the index cannot read whose first position is two finite numbers. */
  const pointOnly: unknown[] = [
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
  ];
  const placed = fc.constantFrom(...(Object.keys(GEOMETRY_READ) as (keyof FtiaLayers)[]));
  const inserts = fc.array(fc.tuple(placed, fc.constantFrom(...unplaced, ...pointOnly), fc.nat()), {
    minLength: 1,
    maxLength: 6
  });

  test("are left out and counted, but a bridge or clearance sign with a first position is kept", () => {
    const clean = registerObjects(contract.input);
    expect(clean.objects).toEqual(contractObjects(contract.input));
    expect(clean.counts).toEqual({ objects: contract.objects.length });
    fc.assert(
      fc.property(inserts, (bad) => {
        const input: Record<string, unknown[]> = {};
        const kept: Record<string, unknown[]> = {};
        for (const [k, v] of Object.entries(contract.input)) {
          input[k] = [...(v ?? [])];
          kept[k] = [...(v ?? [])];
        }
        let dropped = 0;
        bad.forEach(([layer, geometry, at], i) => {
          const props = { id: 9000 + i, rajoitustyypit: "1", vlmlajityyppi: 15, rajoitusarvo: 5 };
          const f = { geometry, properties: props };
          const list = (input[layer] ??= []);
          const where = at % (list.length + 1);
          list.splice(where, 0, f);
          // Kept where the contract reads only the first position and that is readable.
          if (
            GEOMETRY_READ[layer as keyof typeof GEOMETRY_READ] === "point" &&
            pointOnly.includes(geometry)
          ) {
            (kept[layer] ??= []).splice(where, 0, f);
          } else {
            (kept[layer] ??= []).splice(where, 0, undefined);
            dropped++;
          }
        });
        for (const k of Object.keys(kept)) {
          kept[k] = (kept[k] ?? []).filter((f) => f !== undefined);
        }
        const r = registerObjects(input as FtiaLayers, ["opening"]);
        // Every object the cell is written with parses as the index build reads it.
        const layers = registerLayers(r.objects);
        for (const cls of RULE_LAYERS) {
          const layer = layers[cls];
          if (layer) {
            parseRuleLayer(cls, layer, 0);
          }
        }
        const expected = contractObjects(kept as FtiaLayers);
        return (
          JSON.stringify(r.objects) === JSON.stringify(expected) &&
          (r.counts.malformed?.count ?? 0) === dropped &&
          r.counts.failed?.[0] === "opening"
        );
      }),
      { numRuns: 300 }
    );
  });

  test("a clearance stated at a geometry the index cannot read still holds its bridge down", () => {
    const sign = (geometry: unknown, clearance: number) => ({
      geometry,
      properties: { id: 1, vlmlajityyppi: 15, rajoitusarvo: clearance }
    });
    const bridge = (geometry: unknown, clearance: number) => ({
      geometry,
      properties: { id: 2, alittav_vayla_korkraj_vesiv: clearance }
    });
    const point = { type: "Point", coordinates: [22, 60] };
    const single = { type: "LineString", coordinates: [[22, 60]] };
    const verclr = (layers: FtiaLayers): unknown[] =>
      registerObjects(layers).objects.map((o) => o.properties.VERCLR);
    expect(verclr({ signs: [sign(single, 3)], bridges: [bridge(point, 6)] } as FtiaLayers)).toEqual(
      [3]
    );
    expect(verclr({ signs: [sign(point, 6)], bridges: [bridge(single, 3)] } as FtiaLayers)).toEqual(
      [3]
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
    expect(throws.counts.malformed).toBeUndefined();
    // Features left out before a contract that throws are still counted, with the first reason.
    const both = registerObjects(
      {
        register: [{ properties: { jnro: { toString: 0 } } }],
        restrictions: [{ id: 7, geometry: { type: "MultiPolygon", coordinates: [] } }]
      } as unknown as FtiaLayers,
      ["opening"]
    );
    expect(both.counts).toEqual({
      objects: 0,
      failed: ["opening", expect.stringMatching(/^objects \(/)],
      malformed: { count: 1, first: "restrictions 7: GeoJSON MultiPolygon is empty" }
    });
  });
});
