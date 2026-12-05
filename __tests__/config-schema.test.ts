import { parseConfig } from "../src/config";
import { ALL_COLLECTIONS, CHARTS_PROVIDER_ID } from "../src/shared-enc";
import {
  adminSchema,
  flatten,
  formsFollowDependencies,
  SCHEMA,
  UI_SCHEMA
} from "../src/config-schema";

/**
 * The admin form: the essentials up front, expert settings and each
 * feature's fields behind a checkbox, the flat schema with all of them for
 * admin UIs that drop `dependencies`.
 */

type Schema = { properties?: Record<string, Schema>; [k: string]: unknown };

/** Field paths of a schema's own properties, not its dependencies. */
function fields(s: Schema, prefix = ""): string[] {
  return Object.entries(s.properties ?? {}).flatMap(([k, v]) =>
    v.type === "object" && v.properties ? fields(v, `${prefix}${k}.`) : [`${prefix}${k}`]
  );
}

describe("admin form", () => {
  test("shows ten fields until expert settings or a feature are switched on", () => {
    expect(fields(adminSchema() as Schema)).toEqual([
      "chartsProvider",
      "vessel.draft",
      "vessel.margin",
      "waterLevel.source",
      "warningStyle",
      "livechart.enabled",
      "wfs.enabled",
      "openDataCharts.enabled",
      "groundingDetector.enabled",
      "showExpert"
    ]);
  });

  test("the flat schema holds every setting once, without showExpert", () => {
    const all = fields(SCHEMA as Schema);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(60);
    expect(all).not.toContain("showExpert");
    for (const f of [
      "waterLevel.height",
      "waterLevel.datums",
      "livechart.sounderModel",
      "wfs.url",
      "openDataCharts.catzoc",
      "openDataCharts.dredgedAreas",
      "groundingDetector.imuPath",
      "lookahead.certainWithin",
      "routeCheck.probability",
      "routeCheck.ownThread",
      "mooringZones",
      "leafZoom",
      "boxMaxRadiusKm"
    ]) {
      expect(all).toContain(f);
    }
  });

  test("flattening the flat schema changes nothing", () => {
    expect(flatten(SCHEMA)).toEqual(SCHEMA);
  });

  // The form fills a field's default into every save; a filled value would override the preset.
  test("the fields a warning style sets have no default", () => {
    const lookahead = (SCHEMA as Schema).properties?.lookahead?.properties ?? {};
    const preset = [
      lookahead.distance,
      lookahead.alertRisk,
      lookahead.warnRisk,
      lookahead.alarmRisk,
      lookahead.warnWithin,
      lookahead.alarmWithin,
      lookahead.certainWithin
    ];
    expect(preset.map((f) => f && "default" in f)).toEqual(preset.map(() => false));
  });

  // Safety: heel would be the one term that lowers the draft; there is none to set.
  test("no heel or squat setting: the keel counts at full depth", () => {
    const vessel = (SCHEMA as Schema).properties?.vessel?.properties ?? {};
    for (const gone of ["keel", "heelTable", "blockCoefficient", "confined"]) {
      expect(vessel).not.toHaveProperty(gone);
    }
    expect(parseConfig({}).dynamics).not.toHaveProperty("heel");
  });

  test("Open Data Charts start off, as the Traficom WFS does", () => {
    for (const feature of ["openDataCharts", "wfs"]) {
      expect((SCHEMA as Schema).properties?.[feature]?.properties?.enabled).toMatchObject({
        default: false
      });
    }
  });

  test("the warning style is a radio choice defaulting to balanced", () => {
    expect((SCHEMA as Schema).properties?.warningStyle).toMatchObject({ default: "balanced" });
    expect(UI_SCHEMA.warningStyle["ui:widget"]).toBe("radio");
  });

  test("setup hints go in the description, the draft and the water-level source", () => {
    const s = adminSchema({
      checks: ["✓ Charts: 3 cells indexed", "✗ Draft: not set"],
      signalkDraft: 2.2,
      source:
        "Your charts are not on low water (VERDAT 3 in 3 cells): choose fmi in Finnish waters."
    }) as Schema;
    expect(s.description).toMatch(/^Advisory .*Not for navigation.*Setup check: ✓ Charts.*✗ Draft/);
    expect(s.properties?.vessel?.properties?.draft?.description).toMatch(/: 2\.2 m\./);
    expect(s.properties?.waterLevel?.properties?.source?.description).toMatch(
      /^Your charts are not on low water.*none: chart datum/
    );
  });
});

describe("charts provider field", () => {
  type Field = { enum: string[]; enumNames: string[]; type: string };
  const field = (s: unknown): Field =>
    (s as { properties: { chartsProvider: Field } }).properties.chartsProvider;

  test("is a pulldown of chart provider services, marked by whether each runs", () => {
    expect(field(SCHEMA)).toMatchObject({
      type: "string",
      enum: [CHARTS_PROVIDER_ID],
      enumNames: ["Charts Provider (signalk-charts-provider-simple)"]
    });
    expect(field(adminSchema({ enc: { running: [] } })).enumNames).toEqual([
      "Charts Provider (signalk-charts-provider-simple): not running"
    ]);
    expect(field(adminSchema({ enc: { running: [CHARTS_PROVIDER_ID] } })).enumNames).toEqual([
      "Charts Provider (signalk-charts-provider-simple)"
    ]);
    const shared = "Shared now: Gulf_of_Finland (chart set, 2 cells).";
    const told = field(adminSchema({ enc: { running: [CHARTS_PROVIDER_ID], shared } }));
    expect((told as unknown as { description: string }).description).toMatch(
      / Shared now: Gulf_of_Finland/
    );
  });

  test("choosing it reads every cell the provider shares; anything else reads none", () => {
    expect(parseConfig({ chartsProvider: CHARTS_PROVIDER_ID }).chartsProviderEnc).toBe(
      ALL_COLLECTIONS
    );
    for (const raw of [{}, { chartsProvider: "" }, { chartsProvider: "elsewhere" }]) {
      expect(parseConfig(raw).chartsProviderEnc).toBeUndefined();
    }
    // A cells directory of its own is not a setting any more.
    expect(parseConfig({ cellsDir: "/c" }).cellsDir).toBeUndefined();
  });
});

describe("admin UI version", () => {
  test.each([
    ["2.32.0", true],
    ["2.40.1-beta.2", true],
    ["3.0.0", true],
    ["2.31.9", false],
    ["1.46.3", false],
    [undefined, false],
    ["master", false]
  ])("%s forwards dependencies: %s", (version, expected) => {
    expect(formsFollowDependencies(version)).toBe(expected);
  });
});

describe("the admin schema's objects", () => {
  /** The paths at which an object or array already seen is reached again. */
  function sharedAt(node: unknown, seen = new Set<object>(), at = "schema"): string[] {
    if (typeof node !== "object" || node === null) {
      return [];
    }
    if (seen.has(node)) {
      return [at];
    }
    seen.add(node);
    return Object.entries(node).flatMap(([k, v]) => sharedAt(v, seen, `${at}.${k}`));
  }

  // The registry's check counts an object reached twice as a circular reference.
  test.each([
    ["by default", {}],
    ["with Charts Provider running", { enc: { running: [CHARTS_PROVIDER_ID] } }]
  ])("are each reached once %s", (_name, hints) => {
    expect(sharedAt(adminSchema(hints))).toEqual([]);
  });
});
