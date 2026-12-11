import fc from "fast-check";
import type { WfsFeature, WfsFetch } from "../../src/ingest/wfs-fetch";
import { limiter, WFS_LIMITS, WfsRefusal } from "../../src/ingest/wfs-fetch";
import { fetchLayer, forEachPage } from "../../src/ingest/wfs-pages";

/**
 * A layer that changes while it is read (a WFS updated during a download) loses no feature to
 * the paging: every feature the layer held from the first request to the last, its sort value
 * unchanged, is in the read, or the read fails. The count alone does not show a loss: a feature
 * added before a page already read pushes the last one past it, and the pages still add up to
 * the count.
 */

// Small pages and runs, so a layer of a few dozen features takes several of each; the request
// budget, which pages this small would exhaust, is tested in wfs.test.ts.
const limits = WFS_LIMITS as {
  pageSize: number;
  minPageCount: number;
  concurrency: number;
  minNewPerPage: number;
};
const SAVED = { ...limits };
beforeAll(() => {
  limits.pageSize = 5;
  limits.minPageCount = 2;
  limits.concurrency = 3;
  limits.minNewPerPage = 1;
});
afterAll(() => Object.assign(limits, SAVED));

/** A feature added at a sort value, one removed, or one moved to another sort value, its id kept. */
type Change = { add: number } | { remove: number } | { move: number; to: number };

/** A feature of the changing layer: its id, which no change alters, and its sort value. */
interface Held {
  id: string;
  key: number;
}

const feature = (v: number): WfsFeature => ({
  type: "Feature",
  id: `Sounding_P.${v}`,
  geometry: null,
  properties: { IDENTIFIER: v }
});

/**
 * A layer sorted by IDENTIFIER, changed by the next of `changes` (null: none; a list: each of its
 * changes in turn) before each request is answered, at most `perPage` features to a page, each
 * page reporting the layer's
 * count unless `uncounted`; `states` holds the layer each request saw. A feature's id is not its
 * sort value: the initial features are numbered in order, an added one takes the next number,
 * and a moved one keeps its id. Sort values stay distinct: a change to a value held is skipped.
 */
function changing(
  initial: readonly number[],
  changes: readonly (Change | readonly Change[] | null)[],
  perPage: number,
  uncounted = false
) {
  const sorted = (l: Held[]): Held[] => [...l].sort((a, b) => a.key - b.key);
  let next = 0;
  let layer: Held[] = [...new Set(initial)]
    .sort((a, b) => a - b)
    .map((key) => ({ id: String(next++), key }));
  const states: Held[][] = [];
  let asked = 0;
  const free = (key: number): boolean => layer.every((h) => h.key !== key);
  const apply = (change: Change): void => {
    if ("add" in change) {
      if (free(change.add)) {
        layer = sorted([...layer, { id: String(next++), key: change.add }]);
      }
    } else if ("move" in change) {
      const at = layer.length > 0 ? change.move % layer.length : -1;
      if (at >= 0 && free(change.to)) {
        layer = sorted(layer.map((h, i) => (i === at ? { id: h.id, key: change.to } : h)));
      }
    } else if (layer.length > 0) {
      layer = layer.filter((_, i) => i !== change.remove % layer.length);
    }
  };
  const fetch: WfsFetch = (url) => {
    const due = changes[asked++] ?? [];
    for (const change of Array.isArray(due) ? due : [due]) {
      apply(change);
    }
    states.push(layer);
    const q = new URL(url).searchParams;
    const text =
      q.get("resultType") === "hits"
        ? `<wfs:FeatureCollection numberMatched="${layer.length}"/>`
        : JSON.stringify({
            type: "FeatureCollection",
            numberMatched: uncounted ? undefined : layer.length,
            features: layer
              .slice(Number(q.get("startIndex")))
              .slice(0, Math.min(perPage, Number(q.get("count"))))
              .map((h) => ({ ...feature(h.key), id: `Sounding_P.${h.id}` }))
          });
    return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
  };
  return { fetch, states };
}

const request = (fetch: WfsFetch) => ({
  fetch,
  base: "https://wfs.test/wfs",
  typeName: "rajoitettu:Sounding_P",
  bbox: [21.95, 59.95, 22.05, 60.05] as [number, number, number, number],
  limit: limiter(3)
});

/** The features read by the parallel path (`fetchLayer`) or page by page, or undefined if it failed. */
async function readFeatures(
  how: "counted" | "paged",
  fetch: WfsFetch
): Promise<WfsFeature[] | undefined> {
  try {
    if (how === "counted") {
      return await fetchLayer(request(fetch));
    }
    const out: WfsFeature[] = [];
    await forEachPage(request(fetch), 4, (features) => out.push(...features));
    return out;
  } catch {
    return undefined;
  }
}

/** The sort values read (`readFeatures`), or undefined if the read failed. */
async function read(how: "counted" | "paged", fetch: WfsFetch): Promise<number[] | undefined> {
  const got = await readFeatures(how, fetch);
  return got?.map((f) => f.properties?.IDENTIFIER as number);
}

const values = fc.array(fc.integer({ min: 0, max: 400 }), { maxLength: 40 });
const change: fc.Arbitrary<Change> = fc.oneof(
  fc.record({ add: fc.integer({ min: 0, max: 400 }) }),
  fc.record({ remove: fc.nat(60) }),
  fc.record({ move: fc.nat(60), to: fc.integer({ min: 0, max: 400 }) })
);
/** What changes before each request: mostly nothing, else one change or several together. */
const schedule = fc.array(
  fc.option(fc.oneof(change, fc.array(change, { minLength: 2, maxLength: 3 })), { freq: 3 }),
  { maxLength: 20 }
);
const how = fc.constantFrom<"counted" | "paged">("counted", "paged");

describe("a WFS layer that changes while it is read", () => {
  test("loses no feature it held throughout the read, its sort value unchanged, and reads none twice, or fails", async () => {
    await fc.assert(
      fc.asyncProperty(
        values,
        schedule,
        fc.integer({ min: 2, max: 7 }),
        how,
        async (initial, changes, perPage, path) => {
          const server = changing(initial, changes, perPage);
          const got = (await readFeatures(path, server.fetch))?.map((f) => String(f.id));
          if (got === undefined) {
            return true;
          }
          const seen = new Set(got);
          // Held by every request at one sort value: a moved feature is not held throughout.
          const tag = (h: Held): string => `Sounding_P.${h.id}@${h.key}`;
          const throughout = server.states
            .map((state) => state.map(tag))
            .reduce((a, b) => a.filter((t) => b.includes(t)));
          const ever = new Set(server.states.flat().map((h) => `Sounding_P.${h.id}`));
          return (
            seen.size === got.length &&
            throughout.every((t) => seen.has(t.slice(0, t.lastIndexOf("@")))) &&
            got.every((id) => ever.has(id))
          );
        }
      ),
      { numRuns: 400 }
    );
  });

  test("a layer that does not change is read whole, on either path", async () => {
    await fc.assert(
      fc.asyncProperty(
        values,
        fc.integer({ min: 2, max: 7 }),
        how,
        async (initial, perPage, path) => {
          const server = changing(initial, [], perPage);
          const got = await read(path, server.fetch);
          const layer = [...new Set(initial)].sort((a, b) => a - b);
          return JSON.stringify(got) === JSON.stringify(layer);
        }
      ),
      { numRuns: 200 }
    );
  });

  test("a shift of the layer between its requests fails the read, not drops a feature", async () => {
    const layer = Array.from({ length: 12 }, (_, i) => 10 + i);
    // Counted: a feature sorted first arrives after the count, so the pages still add up to it
    // while the last feature is pushed past it.
    const counted = changing(layer, [null, { add: 1 }], 7);
    await expect(read("counted", counted.fetch)).resolves.toBeUndefined();
    // Page by page: the first feature goes after the first page, so the next page from the
    // index after it would skip a feature, and the count each page reports still agrees.
    const paged = changing(layer, [null, { remove: 0 }], 7);
    await expect(read("paged", paged.fetch)).resolves.toBeUndefined();
  });

  test("a page that joins on a feature moved to another sort value fails the read, on both paths", async () => {
    // [10, 20] is read; then 10 is removed, 20 moves to 35, its id kept, and 50 is added, so the
    // layer is [30, 35, 40, 50] and the page from index 1 begins with the moved feature. Joined
    // by its id alone, the pages [35, 40] and [40, 50] would follow, the read would make the
    // count of 4, and 30, never changed, would be lost.
    const batch: Change[] = [{ remove: 0 }, { move: 0, to: 35 }, { add: 50 }];
    // Counted: the hits request, then the two runs' first pages, from index 0 and from index 1.
    const counted = changing([10, 20, 30, 40], [null, null, batch], 2);
    await expect(read("counted", counted.fetch)).resolves.toBeUndefined();
    const paged = changing([10, 20, 30, 40], [null, batch], 2);
    await expect(read("paged", paged.fetch)).resolves.toBeUndefined();
  });

  test("a page that holds a feature past the count fails the read, whenever it is read", async () => {
    // Counted 2; a third feature arrives before the run's page, which sends all three and
    // reports no count of its own.
    const grown = changing([10, 11], [null, { add: 12 }], 7, true);
    await expect(fetchLayer(request(grown.fetch))).rejects.toThrow(
      "more features than the 2 counted"
    );
  });

  test("a feature on two pages that join is an error a later read can get past, not a refusal", async () => {
    // Read page by page: [10, 11], then 10 is updated to sort last (to 12, its id kept), so the
    // page from index 1 is [11, 12]: it joins, and holds feature 10 again. Ids are strings or
    // numbers.
    const pages: [number, number][][] = [
      [
        [10, 10],
        [11, 11]
      ],
      [
        [11, 11],
        [10, 12]
      ],
      [[10, 12]]
    ];
    for (const id of [(n: number) => `Sounding_P.${n}`, (n: number) => n]) {
      let asked = 0;
      const fetch: WfsFetch = (url) => {
        const q = new URL(url).searchParams;
        const text =
          q.get("resultType") === "hits"
            ? "<wfs:FeatureCollection/>"
            : JSON.stringify({
                type: "FeatureCollection",
                features: (pages[asked++] ?? []).map(([n, key]) => ({ ...feature(key), id: id(n) }))
              });
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
      };
      const failed = fetchLayer(request(fetch));
      await expect(failed).rejects.toThrow("the same feature on more than one page");
      await expect(failed).rejects.not.toBeInstanceOf(WfsRefusal);
    }
  });
});

describe("a lone first feature", () => {
  test("is the whole layer only while index 0 still holds it", async () => {
    // One feature a page; the first goes between the first page and the index past it, and the
    // second moves into its place.
    const moved = changing([10, 11], [null, { remove: 0 }], 1);
    await expect(read("paged", moved.fetch)).resolves.toBeUndefined();
    for (const perPage of [1, 3]) {
      const one = changing([10], [], perPage);
      await expect(read("paged", one.fetch)).resolves.toEqual([10]);
    }
  });

  test("a server that sends one feature a page fails a read of two on both paths, and reads a layer of one", async () => {
    for (const path of ["counted", "paged"] as const) {
      const two = changing([10, 11], [], 1);
      await expect(
        path === "counted"
          ? fetchLayer(request(two.fetch))
          : forEachPage(request(two.fetch), 4, () => undefined)
      ).rejects.toThrow("the server sends one feature a page");
      await expect(read(path, changing([10], [], 1).fetch)).resolves.toEqual([10]);
    }
  });
});

describe("the count a read is held to", () => {
  test("is the hits count on every page of a counted read", async () => {
    // Hits counts 2, and the pages hold the same two features: the page from index 0 reports
    // `first`, and the page from index 1 that ends the read, holding one feature, `last`.
    const server =
      (first: number, last: number): WfsFetch =>
      (url) => {
        const q = new URL(url).searchParams;
        const start = Number(q.get("startIndex"));
        const text =
          q.get("resultType") === "hits"
            ? `<wfs:FeatureCollection numberMatched="2"/>`
            : JSON.stringify({
                type: "FeatureCollection",
                numberMatched: start === 0 ? first : last,
                features: [10, 11].slice(start, start + Number(q.get("count"))).map(feature)
              });
        return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
      };
    for (const [first, last] of [
      [3, 3],
      [2, 3]
    ] as const) {
      await expect(fetchLayer(request(server(first, last)))).rejects.toThrow(
        "a page reports 3 features, 2 counted"
      );
    }
    await expect(fetchLayer(request(server(2, 2)))).resolves.toHaveLength(2);
  });

  test("is the last one a page reported, not the first", async () => {
    // [10, 11] counting 2, [11, 12] counting 3, and [12] with no count.
    const counts: Record<string, number | undefined> = { "0": 2, "1": 3 };
    const layer = [10, 11, 12];
    const fetch: WfsFetch = (url) => {
      const q = new URL(url).searchParams;
      const start = q.get("startIndex") ?? "";
      const text =
        q.get("resultType") === "hits"
          ? "<wfs:FeatureCollection/>"
          : JSON.stringify({
              type: "FeatureCollection",
              numberMatched: counts[start],
              features: layer.slice(Number(start), Number(start) + 2).map(feature)
            });
      return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) });
    };
    for (const path of ["counted", "paged"] as const) {
      await expect(read(path, fetch)).resolves.toEqual(layer);
    }
  });
});
