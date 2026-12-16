import fc from "fast-check";
import type { LonLat } from "../src/foundation/geo";
import type { LegResult, RouteCheckResult } from "../src/engine/route-check";
import { legCorridors } from "../src/engine/route-check";
import type { NavWarningsServiceV1 } from "../src/nav-warnings";
import {
  legArea,
  NAV_WARNINGS_SERVICE,
  navWarningsService,
  routeWarning,
  withNavWarnings
} from "../src/nav-warnings";

const NOW = async (): Promise<void> => undefined;
const NOTICE = "Not a substitute for the official broadcast.";

function leg(index: number, from: LonLat, to: LonLat, start: string, end: string): LegResult {
  return {
    index,
    status: index === 0 ? "ok" : "unverified",
    from,
    to,
    length: 1000,
    eta: { start, end },
    minUkc: 1.2,
    sigma: 0.2,
    risk: 0.001,
    charted: 4.5,
    flags: index === 0 ? [] : ["NO_COVERAGE"]
  };
}

const CHECK: RouteCheckResult = {
  checkedAt: "2026-12-16T07:00:00.000Z",
  charts: [],
  waterLevelSource: "chart-datum",
  legs: [
    leg(0, [22.0, 60.0], [22.1, 60.0], "2026-12-16T07:00:00.000Z", "2026-12-16T08:00:00.000Z"),
    leg(1, [22.1, 60.0], [22.1, 60.1], "2026-12-16T08:00:00.000Z", "2026-12-16T09:00:00.000Z")
  ]
};

const TRAFICOM = {
  sourceId: "traficom",
  name: "Traficom",
  serviceArea: [19, 59, 31, 66],
  state: "current",
  lastCompleteRead: "2026-12-16T06:55:00.000Z"
};

function warning(key: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key,
    authority: "Traficom",
    identifier: key.replace("TRAFICOM-", ""),
    kind: "local",
    text: { en: `${key} buoy missing`, fi: "poiju puuttuu" },
    validFrom: "2026-12-01T00:00:00.000Z",
    geometry: [{ provenance: "source", sourceId: "traficom", shape: { type: "Point" } }],
    reports: [
      {
        sourceId: "traficom",
        attribution: "Traficom, CC BY 4.0",
        observation: { link: `https://example.invalid/${key}` }
      }
    ],
    state: { status: "inForce" },
    ...extra
  };
}

/** A service that answers each leg from `byLeg` in turn and records what it was asked. */
function fakeService(byLeg: unknown[][], coverage: unknown[] = [TRAFICOM]) {
  const asked: { area: { coordinates: LonLat[][] }; from: Date; to: Date }[] = [];
  const service: NavWarningsServiceV1 = {
    version: 1,
    query(area, from, to) {
      asked.push({ area, from, to });
      return { warnings: byLeg[asked.length - 1] ?? [], coverage, notice: NOTICE };
    }
  };
  return { service, asked };
}

describe("the warnings service lookup", () => {
  test("finds version 1 under its symbol and nothing else", () => {
    const { service } = fakeService([]);
    expect(navWarningsService({ [NAV_WARNINGS_SERVICE]: service })).toBe(service);
    expect(navWarningsService({})).toBeUndefined();
    expect(navWarningsService({ [NAV_WARNINGS_SERVICE]: { ...service, version: 2 } })).toBe(
      undefined
    );
    expect(navWarningsService({ [NAV_WARNINGS_SERVICE]: { version: 1 } })).toBeUndefined();
    expect(navWarningsService({ [NAV_WARNINGS_SERVICE]: null })).toBeUndefined();
  });
});

describe("warnings on a route check", () => {
  test("each leg is asked over its corridor for the time the boat is on it", async () => {
    const { service, asked } = fakeService([
      [warning("TRAFICOM-VV-146-2026")],
      [warning("TRAFICOM-VV-146-2026"), warning("TRAFICOM-LC-656-2026")]
    ]);
    const r = await withNavWarnings(CHECK, 32, service, NOW);
    expect(asked.map((a) => [a.from.toISOString(), a.to.toISOString()])).toEqual(
      CHECK.legs.map((l) => [l.eta.start, l.eta.end])
    );
    expect(r.legs.map((l) => l.navWarnings)).toEqual([
      ["TRAFICOM-VV-146-2026"],
      ["TRAFICOM-VV-146-2026", "TRAFICOM-LC-656-2026"]
    ]);
    expect(r.navWarnings).toEqual({
      checked: true,
      warnings: [
        expect.objectContaining({ key: "TRAFICOM-VV-146-2026", located: true }),
        expect.objectContaining({ key: "TRAFICOM-LC-656-2026" })
      ],
      sources: [
        {
          sourceId: "traficom",
          name: "Traficom",
          state: "current",
          lastCompleteRead: "2026-12-16T06:55:00.000Z"
        }
      ],
      notice: NOTICE
    });
  });

  test("a warning keeps its words, its provenance and where to read it", () => {
    expect(
      routeWarning(
        warning("TRAFICOM-VV-146-2026", {
          hazard: "obstruction",
          geometry: [
            { provenance: "parsed", shape: {} },
            { provenance: "source", shape: {} }
          ]
        })
      )
    ).toEqual({
      key: "TRAFICOM-VV-146-2026",
      authority: "Traficom",
      identifier: "VV-146-2026",
      kind: "local",
      hazard: "obstruction",
      text: { en: "TRAFICOM-VV-146-2026 buoy missing", fi: "poiju puuttuu" },
      validFrom: "2026-12-01T00:00:00.000Z",
      located: true,
      provenance: ["parsed", "source"],
      reports: [
        {
          sourceId: "traficom",
          link: "https://example.invalid/TRAFICOM-VV-146-2026",
          attribution: "Traficom, CC BY 4.0"
        }
      ]
    });
  });

  test("a warning without a position, or without all of it, is listed as not located", () => {
    expect(routeWarning(warning("A", { geometry: [] }))).toMatchObject({
      located: false,
      provenance: []
    });
    expect(routeWarning(warning("B", { unlocatedReason: "no position read" }))).toMatchObject({
      located: false,
      unlocatedReason: "no position read",
      provenance: ["source"]
    });
  });

  test("without the service the check says the warnings were not checked", async () => {
    const r = await withNavWarnings(CHECK, 32, undefined, NOW);
    expect(r.navWarnings).toEqual({
      checked: false,
      reason: "signalk-navwarnings is not running in this server"
    });
    expect(r.legs).toEqual(CHECK.legs);
  });

  test.each([
    [
      "a query that throws",
      () => {
        throw new Error("signalk-navwarnings has stopped");
      },
      /has stopped/
    ],
    ["an answer without coverage", () => ({ warnings: [] }), /without its warnings and coverage/],
    ["a warning without a key", () => ({ warnings: [{}], coverage: [] }), /has no key/]
  ])("%s leaves the warnings not checked, with the reason", async (_name, query, reason) => {
    const service = { version: 1, query } as unknown as NavWarningsServiceV1;
    const r = await withNavWarnings(CHECK, 32, service, NOW);
    expect(r.navWarnings).toEqual({ checked: false, reason: expect.stringMatching(reason) });
    expect(r.legs).toEqual(CHECK.legs);
  });

  test("an aborted check ends there, not as unchecked warnings", async () => {
    const { service } = fakeService([]);
    const stop = new Error("aborted");
    await expect(withNavWarnings(CHECK, 32, service, () => Promise.reject(stop))).rejects.toBe(
      stop
    );
  });

  test("sources are those serving the route's waters, and none current is said", async () => {
    const far = { ...TRAFICOM, sourceId: "amsa", name: "AMSA", serviceArea: [105, -50, 170, -5] };
    const failing = { ...TRAFICOM, state: "failing", reason: "timeout" };
    const across = {
      ...TRAFICOM,
      sourceId: "nga",
      name: "NGA",
      serviceArea: [170, -90, 30, 90],
      state: "stale"
    };
    const { service } = fakeService([], [far, failing, across]);
    const r = await withNavWarnings(CHECK, 32, service, NOW);
    expect(r.navWarnings).toMatchObject({
      checked: true,
      sources: [
        { sourceId: "traficom", state: "failing", reason: "timeout" },
        { sourceId: "nga", state: "stale" }
      ],
      reason: "no warning source serving these waters is current"
    });
  });
});

/** Whether `p` lies in the convex counter-clockwise ring `ring`, or within `tol` degrees of it. */
function inConvex(ring: LonLat[], p: LonLat, tol: number): boolean {
  for (let i = 0; i + 1 < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[i + 1]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const side = ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / (len || 1);
    if (side < -tol) {
      return false;
    }
  }
  return true;
}

describe("a leg's area", () => {
  const lon = fc.double({ min: -180, max: 180, noNaN: true });
  const lat = fc.double({ min: -70, max: 70, noNaN: true });
  const pos = fc.tuple(lon, lat) as fc.Arbitrary<LonLat>;
  const near = (a: LonLat) =>
    fc
      .tuple(
        fc.double({ min: -0.5, max: 0.5, noNaN: true }),
        fc.double({ min: -0.5, max: 0.5, noNaN: true })
      )
      .map(([dx, dy]): [LonLat, LonLat] => {
        const x = a[0] + dx;
        return [a, [x > 180 ? x - 360 : x < -180 ? x + 360 : x, a[1] + dy]];
      });

  test("holds every ring the leg's check reads, in range, closed and convex", () => {
    const bad: unknown[] = [];
    fc.assert(
      fc.property(pos.chain(near), fc.double({ min: 1, max: 2000, noNaN: true }), ([a, b], r) => {
        const area = legArea(a, b, r);
        const ring = area.coordinates[0]!;
        const unwrap = (q: LonLat): LonLat => {
          const d = q[0] - a[0];
          return [a[0] + d - 360 * Math.round(d / 360), q[1]];
        };
        const local = ring.map(unwrap);
        const corners = legCorridors(a, b, r).flat().map(unwrap);
        const ok =
          ring.length >= 4 &&
          ring[0]![0] === ring[ring.length - 1]![0] &&
          ring[0]![1] === ring[ring.length - 1]![1] &&
          ring.every(([x, y]) => x >= -180 && x <= 180 && y >= -90 && y <= 90) &&
          corners.every((c) => inConvex(local, c, 1e-9));
        if (!ok) {
          bad.push({ a, b, r });
        }
        return ok;
      }),
      { numRuns: 500 }
    );
    expect(bad).toEqual([]);
  });

  test("a leg across ±180° keeps its area narrow", () => {
    const ring = legArea([179.99, 10], [-179.99, 10], 50).coordinates[0]!;
    const lons = ring.map(([x]) => (x < 0 ? x + 360 : x));
    expect(Math.max(...lons) - Math.min(...lons)).toBeLessThan(0.1);
  });
});
