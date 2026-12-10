import { append } from "../foundation/arrays";
import type { Bbox, Limit, WfsFeature, WfsFetch } from "./wfs-fetch";
import { fetchPage, fetchText, num, retried, WFS_LIMITS, WfsRefusal } from "./wfs-fetch";
/**
 * The paging of one WFS layer: its count from a hits request, its pages read side by side or one
 * at a time, and each page joined to the one before it, so that a change of the layer during the
 * read that would lose a feature fails it (`fetchLayer`). The requests themselves are
 * `wfs-fetch.ts`.
 */

/** What every request of one layer shares. */
export interface LayerRequest {
  fetch: WfsFetch;
  base: string;
  typeName: string;
  bbox: Bbox;
  limit: Limit;
  signal?: AbortSignal;
  /** The property pages are sorted by; Traficom's IDENTIFIER unless the service names another. */
  sortBy?: string;
}

function query(r: LayerRequest, extra: Record<string, string>): string {
  const [w, s, e, n] = r.bbox;
  const q = new URLSearchParams({
    service: "WFS",
    version: "2.0.0",
    request: "GetFeature",
    typeNames: r.typeName,
    // WFS 2.0 with an EPSG URN reads the box as latitude, longitude.
    bbox: `${s},${w},${n},${e},urn:ogc:def:crs:EPSG::4326`,
    srsName: "EPSG:4326",
    ...extra
  });
  return `${r.base}?${q.toString()}`;
}

/**
 * Pages are sorted by IDENTIFIER (`sortBy`), so concurrent requests for different start indexes
 * split one ordering: without a sort the server may order each request differently.
 */
const pageUrl = (r: LayerRequest, start: number, count: number): string =>
  query(r, {
    outputFormat: "application/json",
    sortBy: r.sortBy ?? "IDENTIFIER",
    count: String(count),
    startIndex: String(start)
  });

/** numberMatched from a `resultType=hits` response (XML), or undefined when it has none. */
async function countMatched(r: LayerRequest): Promise<number | undefined> {
  const text = await r.limit(() =>
    fetchText(r.fetch, query(r, { resultType: "hits" }), r.typeName, r.signal)
  );
  const m = /numberMatched="(\d+)"/.exec(text);
  return m ? Number(m[1]) : undefined;
}

interface Page {
  features: WfsFeature[];
  matched?: number;
}

async function readPage(r: LayerRequest, start: number, count: number): Promise<Page> {
  const page = (await r.limit(() =>
    fetchPage(r.fetch, pageUrl(r, start, count), r.typeName, r.signal)
  )) as { type?: unknown; features?: unknown; numberMatched?: unknown };
  if (page.type !== "FeatureCollection" || !Array.isArray(page.features)) {
    throw new WfsRefusal(`${r.typeName}: not a GeoJSON FeatureCollection`);
  }
  return { features: page.features as WfsFeature[], matched: num(page.numberMatched) };
}

const tooMany = (typeName: string): Error =>
  new WfsRefusal(`${typeName}: more than ${WFS_LIMITS.maxFeatures} features; use a smaller box`);

const tooManyPages = (typeName: string): Error =>
  new WfsRefusal(`${typeName}: more than ${WFS_LIMITS.maxPages} pages`);

const repeated = (typeName: string): Error =>
  new WfsRefusal(`${typeName}: the same feature on more than one page`);

/**
 * A check of each page's features against those of the pages before it: a server or proxy that
 * ignores startIndex answers every page with the first, which would otherwise read as a whole
 * layer. Every paging path runs its pages through one.
 */
function onePerPage(typeName: string): (features: readonly WfsFeature[]) => void {
  const seen = new Set<string>();
  return (features) => {
    for (const f of features) {
      if (typeof f.id === "string") {
        if (seen.has(f.id)) {
          throw repeated(typeName);
        }
        seen.add(f.id);
      }
    }
  };
}

/** A feature's identity where two pages meet: its id, else the feature as sent. */
function identity(f: WfsFeature): string {
  return typeof f.id === "string" || typeof f.id === "number"
    ? `id ${String(f.id)}`
    : JSON.stringify(f);
}

/**
 * Throws unless `after`, the first feature of a page asked from one index early, is `before`,
 * the feature read last at that index. A server that ignores startIndex answers with the
 * layer's `first` feature there: a refusal no try again changes (`WfsRefusal`). Any other
 * difference (features added or removed before that index between the two requests, or an
 * order the server does not keep) may have skipped a feature: the read fails with an error a
 * try again of the whole layer can mend, not a refusal.
 */
function meets(
  typeName: string,
  before: WfsFeature | undefined,
  after: WfsFeature | undefined,
  first?: WfsFeature
): void {
  if (before !== undefined && after !== undefined && identity(after) === identity(before)) {
    return;
  }
  if (after !== undefined && first !== undefined && identity(after) === identity(first)) {
    throw repeated(typeName);
  }
  throw new Error(`${typeName}: the pages do not join; the layer changed while it was read`);
}

/**
 * Every feature of one layer in the box. With the count from a hits request the layer is
 * read as up to `concurrency` runs of pages side by side, each over its own share of the
 * start indexes, and the features read must number exactly the count; without one, page by
 * page (`eachPage`). A server may return fewer features per page than asked, so a short page
 * is not the end of a run.
 *
 * The pages are joined so that no feature is lost to a change of the layer during the read,
 * which the count alone does not show (a feature added before a page already read pushes the
 * last one past the count): every page but the layer's first is asked from one index early and
 * must begin with the feature read last at that index (`meets`), and a page asked from the
 * count's last index must hold that feature and nothing after it. With a server that sends two
 * or more features to a page that asks for them, every feature the layer held from the hits
 * request to the end of the read is then in it, or the read fails.
 */
export async function fetchLayer(r: LayerRequest): Promise<WfsFeature[]> {
  const matched = await countMatched(r);
  if (matched === undefined) {
    return fetchSequential(r);
  }
  if (matched > WFS_LIMITS.maxFeatures) {
    throw tooMany(r.typeName);
  }
  const runs = Math.min(WFS_LIMITS.concurrency, Math.ceil(matched / WFS_LIMITS.minPageCount));
  const share = Math.ceil(matched / Math.max(1, runs));
  let pages = 0;
  /** The layer's first feature, once the run from index 0 has it. */
  let first: WfsFeature | undefined;
  /** The features at [from, to), and `head`, the one at from - 1 the run's first page began with. */
  const run = async (from: number, to: number): Promise<Run> => {
    const features: WfsFeature[] = [];
    let head: WfsFeature | undefined;
    while (from + features.length < to) {
      if (++pages > WFS_LIMITS.maxPages) {
        throw tooManyPages(r.typeName);
      }
      const start = from + features.length;
      const lead = start > 0 ? 1 : 0;
      const want = Math.min(WFS_LIMITS.pageSize - lead, to - start);
      // At least minPageCount asked for, the run's own share kept.
      const page = await readPage(r, start - lead, Math.max(want, WFS_LIMITS.minPageCount) + lead);
      let fresh = page.features;
      if (lead === 1) {
        const before = features[features.length - 1];
        if (before === undefined) {
          // The run before this one reads that feature: the two are joined once both are in.
          head = fresh[0];
        } else {
          meets(r.typeName, before, fresh[0], first);
        }
        fresh = fresh.slice(1);
      } else {
        first = fresh[0];
      }
      if (fresh.length === 0) {
        break;
      }
      append(features, fresh.slice(0, want));
    }
    return { head, features };
  };
  // The page from the count's last index, read beside the runs: that feature, and none after it.
  const [parts, tail] = await Promise.all([
    Promise.all(
      Array.from({ length: runs }, (_, i) => run(i * share, Math.min(matched, (i + 1) * share)))
    ),
    matched > 0 ? readPage(r, matched - 1, WFS_LIMITS.minPageCount) : undefined
  ]);
  const out: WfsFeature[] = [];
  for (const part of parts) {
    append(out, part.features);
  }
  if (out.length !== matched) {
    throw new Error(
      `${r.typeName}: ${out.length} features read, ${matched} matched; the pages do not add up to the count`
    );
  }
  let at = 0;
  for (const part of parts) {
    if (at > 0) {
      meets(r.typeName, out[at - 1], part.head, out[0]);
    }
    at += part.features.length;
  }
  if (tail !== undefined) {
    meets(r.typeName, out[matched - 1], tail.features[0], out[0]);
    if (tail.features.length > 1) {
      throw new Error(
        `${r.typeName}: more features than the ${matched} counted; the layer changed while it was read`
      );
    }
  }
  // A server that ignores startIndex returns the first page to every run.
  onePerPage(r.typeName)(out);
  return out;
}

interface Run {
  head?: WfsFeature;
  features: WfsFeature[];
}

/** Page by page, pageSize features asked each (`eachPage`). */
async function fetchSequential(r: LayerRequest): Promise<WfsFeature[]> {
  const out: WfsFeature[] = [];
  const count = WFS_LIMITS.pageSize;
  await eachPage(
    r,
    count,
    (start, n) => readPage(r, start, n),
    (features) => append(out, features)
  );
  return out;
}

/**
 * The features of one layer's pages read in order (`eachPage`): each page after the first is
 * asked from one index early (`from`) and joined to the feature read last (`meets`), and the
 * new features of each are checked against those before them (`onePerPage`) and the feature
 * cap.
 */
class Joined {
  total = 0;
  private first?: WfsFeature;
  private last?: WfsFeature;
  private readonly check: (features: readonly WfsFeature[]) => void;

  constructor(private readonly typeName: string) {
    this.check = onePerPage(typeName);
  }

  /** The index the next page is asked from: 0, then that of the feature read last. */
  from(): number {
    return this.last === undefined ? 0 : this.total - 1;
  }

  /** The features of `page`, asked from `from()`, past those read before it. */
  add(page: WfsFeature[]): WfsFeature[] {
    let fresh = page;
    if (this.last !== undefined) {
      meets(this.typeName, this.last, page[0], this.first);
      fresh = page.slice(1);
      if (fresh.length === 0 && this.total === 1) {
        // The index past a lone first feature held one, and a page from it sends no more.
        throw new Error(
          `${this.typeName}: a page sent one feature where more followed; the server sends one feature a page, or the layer changed while it was read`
        );
      }
    }
    if (fresh.length > 0) {
      this.check(fresh);
      this.total += fresh.length;
      if (this.total > WFS_LIMITS.maxFeatures) {
        throw tooMany(this.typeName);
      }
      this.first ??= fresh[0];
      this.last = fresh[fresh.length - 1];
    }
    return fresh;
  }
}

/**
 * The paging both `fetchSequential` and `forEachPage` run: the pages of one layer from
 * startIndex 0, joined as `fetchLayer` joins its pages (`Joined`), the new features of each
 * given to `onPage`. Ends at a page with no feature past the one it repeats, or at a first page
 * of one feature whose next index is empty (a page that repeats a lone feature cannot tell the
 * end from a server that sends one feature a page). A count a page reports does not end it,
 * since a page may report a count it does not make. At the end the features read must make
 * numberMatched, the last count a page reported: a page that reports none keeps it, so a layer
 * whose first page reported 3 and whose second came back empty with no count is short, not
 * whole. Resolves with the features read.
 */
async function eachPage(
  r: LayerRequest,
  count: number,
  read: (start: number, count: number) => Promise<Page>,
  onPage: (features: WfsFeature[]) => void
): Promise<number> {
  const joined = new Joined(r.typeName);
  const maxPages = WFS_LIMITS.maxPages * Math.ceil(WFS_LIMITS.pageSize / count);
  let matched: number | undefined;
  for (let pages = 1; ; pages++) {
    if (pages > maxPages) {
      throw tooManyPages(r.typeName);
    }
    const page = await read(joined.from(), count);
    matched = page.matched ?? matched;
    const fresh = joined.add(page.features);
    if (fresh.length > 0) {
      onPage(fresh);
    }
    // A first page of one feature, asked for more, is the whole layer unless the index past it
    // holds one: a server that sends one feature a page leaves the rest to the pages after.
    let ended = fresh.length === 0;
    if (!ended && pages === 1 && joined.total === 1) {
      const past = await read(1, count);
      matched = past.matched ?? matched;
      ended = past.features.length === 0;
    }
    if (ended) {
      if (matched !== undefined && joined.total !== matched) {
        throw new Error(`${r.typeName}: ${joined.total} features read, ${matched} matched`);
      }
      return joined.total;
    }
  }
}

/**
 * Every feature of one layer in the box, page by page in IDENTIFIER order, each page given to
 * `onPage` and dropped before the next is asked for, so a box of tens of thousands of large
 * areas takes one page's memory. One request at a time: the WFS stalls concurrent ones at
 * times. A page that fails is asked for again (`retried`). More than maxFeatures features, as
 * many pages as maxPages of pageSize would take, or a feature on two pages (a server that
 * ignores startIndex) is a refusal; pages that do not join, or features that do not make the
 * reported count, fail the read, which no try of one page mends (`eachPage`). Resolves with the
 * features read.
 */
export function forEachPage(
  r: LayerRequest,
  count: number,
  onPage: (features: WfsFeature[]) => void
): Promise<number> {
  return eachPage(r, count, (start, n) => retried(() => readPage(r, start, n), r.signal), onPage);
}
