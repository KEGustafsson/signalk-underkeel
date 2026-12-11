import { append } from "../foundation/arrays";
import type { Bbox, Limit, WfsFeature, WfsFetch } from "./wfs-fetch";
import { fetchPage, fetchText, num, retried, WFS_LIMITS, WfsRefusal } from "./wfs-fetch";
/**
 * The paging of one WFS layer: its count from a hits request, its pages read side by side or one
 * at a time, and each page joined to the one before it, so that a change of the layer during the
 * read fails it rather than lose a feature the layer held throughout at one sort value
 * (`fetchLayer`). The requests themselves are `wfs-fetch.ts`.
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

/** The property a layer's pages are sorted by (`LayerRequest.sortBy`). */
const sortKey = (r: Pick<LayerRequest, "sortBy">): string => r.sortBy ?? "IDENTIFIER";

/**
 * Pages are sorted by IDENTIFIER (`sortBy`), so concurrent requests for different start indexes
 * split one ordering: without a sort the server may order each request differently.
 */
const pageUrl = (r: LayerRequest, start: number, count: number): string =>
  query(r, {
    outputFormat: "application/json",
    sortBy: sortKey(r),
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

/**
 * A feature on two pages that join: the layer changed while it was read (a feature updated so
 * that it sorts past the page it was read on), or the server pages wrongly. Not a refusal: a
 * read of the whole layer again can succeed, and a server that always repeats a feature still
 * fails every try.
 */
const repeated = (typeName: string): Error =>
  new Error(
    `${typeName}: the same feature on more than one page; the layer changed while it was read, or the server pages wrongly`
  );

/**
 * A layer's page requests past its `PageBudget`: the server sends too few features a page. Not a
 * refusal: a server that sends small pages for a while can be read whole again later.
 */
const fewPerPage = (typeName: string, asked: number, read: number): Error =>
  new Error(
    `${typeName}: ${asked} page requests for ${read} features; the server sends ${WFS_LIMITS.minNewPerPage} or fewer features a page`
  );

/**
 * The page requests of one layer, held to the features they bring: a request past `pageSlack`
 * plus one for every `minNewPerPage` new features read fails the read (`fewPerPage`).
 */
class PageBudget {
  private asked = 0;

  constructor(private readonly typeName: string) {}

  /** Counts one more page request, `read` new features read before it. */
  ask(read: number): void {
    this.asked++;
    if (this.asked > WFS_LIMITS.pageSlack + read / WFS_LIMITS.minNewPerPage) {
      throw fewPerPage(this.typeName, this.asked, read);
    }
  }
}

/**
 * Pages that do not join (`meets`): features were added or removed before an index between two
 * reads of it, the feature at it moved to another sort value, or the server does not keep its
 * order or does not page by startIndex. Not a refusal: a read of the whole layer again can
 * succeed.
 */
const unjoined = (typeName: string): Error =>
  new Error(
    `${typeName}: the pages do not join; the layer changed while it was read, or the server does not page by startIndex`
  );

/**
 * A page that holds only the feature it repeats while more lie past it: from a server that sends
 * one feature a page, a layer of two or more features cannot be read, since each page after the
 * first repeats the feature read last and has no room for another; or the layer changed.
 */
const onlyRepeat = (typeName: string): Error =>
  new Error(
    `${typeName}: a page held only the feature it repeats; the server sends one feature a page, or the layer changed while it was read`
  );

/**
 * A check of each page's features against those of the pages before it (`repeated`). Every
 * paging path runs its pages through one.
 */
function onePerPage(typeName: string): (features: readonly WfsFeature[]) => void {
  const seen = new Set<string>();
  return (features) => {
    for (const f of features) {
      const id = idOf(f);
      if (id !== undefined) {
        if (seen.has(id)) {
          throw repeated(typeName);
        }
        seen.add(id);
      }
    }
  };
}

/** A feature's id, a string or a number, as a string; undefined when it has none. */
const idOf = (f: WfsFeature): string | undefined =>
  typeof f.id === "string" || typeof f.id === "number" ? String(f.id) : undefined;

/**
 * A feature's identity where two pages meet: its id and the value of the property the pages are
 * sorted by, else the feature as sent.
 */
function identity(f: WfsFeature, sortBy: string): string {
  const id = idOf(f);
  return id === undefined
    ? JSON.stringify(f)
    : `id ${id} at ${JSON.stringify(f.properties?.[sortBy] ?? null)}`;
}

/**
 * Throws unless `after`, the first feature of a page asked from one index early, is `before`,
 * the feature read last at that index, at the same sort value (`unjoined`). A feature that moved
 * to another sort value between the two reads does not join them: the page asked after the move
 * begins at its new place and may skip a feature between its old place and its new one.
 */
function meets(
  r: Pick<LayerRequest, "typeName" | "sortBy">,
  before: WfsFeature | undefined,
  after: WfsFeature | undefined
): void {
  const key = sortKey(r);
  if (
    before === undefined ||
    after === undefined ||
    identity(after, key) !== identity(before, key)
  ) {
    throw unjoined(r.typeName);
  }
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
 * must begin with the feature read last at that index, at the same sort value (`meets`), no page
 * may report a count other than the hits count or hold a feature past it, and once the runs are
 * in, a page asked from the count's last index must hold that feature and nothing after it. With
 * a server that sends two or more features to a page that asks for them, and no two features of
 * the layer at one sort value (its `sortBy` property), every feature the layer held from the hits
 * request to the end of the read at one sort value is then in it once, or the read fails. A
 * feature added, removed or moved to another sort value during the read may or may not be in it,
 * as in a read just before or after the change: a change within pages already read, such as one
 * feature replaced by another, leaves every later page as it would have been, and WFS 2.0 gives
 * no snapshot or revision to hold the requests to. The layers read here sort by an identifier
 * that is each feature's own (Traficom's IDENTIFIER, an FTIA layer's id or fairway number), so a
 * feature moves only when its identifier changes. The requests are held to the features they
 * bring (`PageBudget`).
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
  const pages = new CountedPages(r, matched);
  /** Whether a page of the layer held two or more features: a server that sends one a page does not. */
  let paired = false;
  /** The features at [from, to), and `head`, the one at from - 1 the run's first page began with. */
  const run = async (from: number, to: number): Promise<Run> => {
    const features: WfsFeature[] = [];
    let head: WfsFeature | undefined;
    while (from + features.length < to) {
      const start = from + features.length;
      const lead = start > 0 ? 1 : 0;
      const want = Math.min(WFS_LIMITS.pageSize - lead, to - start);
      // At least minPageCount asked for, the run's own share kept.
      const page = await pages.read(start - lead, Math.max(want, WFS_LIMITS.minPageCount) + lead);
      paired ||= page.features.length > 1;
      let fresh = page.features;
      if (lead === 1) {
        const before = features[features.length - 1];
        if (before === undefined) {
          // The run before this one reads that feature: the two are joined once both are in.
          head = fresh[0];
        } else {
          meets(r, before, fresh[0]);
        }
        fresh = fresh.slice(1);
        if (fresh.length === 0 && page.features.length === 1 && !paired) {
          throw onlyRepeat(r.typeName);
        }
      }
      if (fresh.length === 0) {
        break;
      }
      const kept = fresh.slice(0, want);
      append(features, kept);
      pages.got += kept.length;
    }
    return { head, features };
  };
  const parts = await Promise.all(
    Array.from({ length: runs }, (_, i) => run(i * share, Math.min(matched, (i + 1) * share)))
  );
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
      meets(r, out[at - 1], part.head);
    }
    at += part.features.length;
  }
  if (matched > 0) {
    // After the runs, so no page read before it can hold a feature it did not see.
    const tail = await pages.read(matched - 1, WFS_LIMITS.minPageCount);
    meets(r, out[matched - 1], tail.features[0]);
  }
  onePerPage(r.typeName)(out);
  return out;
}

interface Run {
  head?: WfsFeature;
  features: WfsFeature[];
}

/**
 * The pages of a counted read (`fetchLayer`), each asked within the read's `PageBudget`: a page
 * that reports a count other than the hits count, or holds a feature past it, fails the read,
 * the layer having changed after the count.
 */
class CountedPages {
  /** New features read so far, over all runs. */
  got = 0;
  private readonly budget: PageBudget;

  constructor(
    private readonly r: LayerRequest,
    private readonly matched: number
  ) {
    this.budget = new PageBudget(r.typeName);
  }

  /** The page asked from `from`. */
  async read(from: number, count: number): Promise<Page> {
    const { r, matched } = this;
    this.budget.ask(this.got);
    const page = await readPage(r, from, count);
    if (page.matched !== undefined && page.matched !== matched) {
      throw new Error(
        `${r.typeName}: a page reports ${page.matched} features, ${matched} counted; the layer changed while it was read`
      );
    }
    if (from + page.features.length > matched) {
      throw new Error(
        `${r.typeName}: more features than the ${matched} counted; the layer changed while it was read`
      );
    }
    return page;
  }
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
  private last?: WfsFeature;
  private readonly check: (features: readonly WfsFeature[]) => void;

  constructor(private readonly r: Pick<LayerRequest, "typeName" | "sortBy">) {
    this.check = onePerPage(r.typeName);
  }

  /** The index the next page is asked from: 0, then that of the feature read last. */
  from(): number {
    return this.last === undefined ? 0 : this.total - 1;
  }

  /** The features of `page`, asked from `from()`, past those read before it. */
  add(page: WfsFeature[]): WfsFeature[] {
    let fresh = page;
    if (this.last !== undefined) {
      meets(this.r, this.last, page[0]);
      fresh = page.slice(1);
      if (fresh.length === 0 && this.total === 1) {
        // Asked only once the index past a lone first feature held one (`alone`).
        throw onlyRepeat(this.r.typeName);
      }
    }
    if (fresh.length > 0) {
      this.check(fresh);
      this.total += fresh.length;
      if (this.total > WFS_LIMITS.maxFeatures) {
        throw tooMany(this.r.typeName);
      }
      this.last = fresh[fresh.length - 1];
    }
    return fresh;
  }
}

/**
 * Whether `only`, the one feature of a layer's first page, is the whole layer. A page that
 * repeats it cannot tell the end from a server that sends one feature a page, so the index past
 * it is asked, and must be empty; index 0 is then asked again and must still hold `only`, so a
 * removal between the reads cannot hide the feature that moved into its place.
 */
async function alone(
  r: Pick<LayerRequest, "typeName" | "sortBy">,
  only: WfsFeature,
  take: (start: number) => Promise<Page>
): Promise<boolean> {
  if ((await take(1)).features.length > 0) {
    return false;
  }
  const again = (await take(0)).features;
  meets(r, only, again[0]);
  // A feature past it now arrived after the index past it was read: read on.
  return again.length === 1;
}

/**
 * The paging both `fetchSequential` and `forEachPage` run: the pages of one layer from
 * startIndex 0, joined as `fetchLayer` joins its pages (`Joined`), the new features of each
 * given to `onPage`. Ends at a page with no feature past the one it repeats, or at a first page
 * of one feature that is the whole layer (`alone`). A count a page reports does not end it,
 * since a page may report a count it does not make. The requests are held to the features they
 * bring (`PageBudget`). At the end the features read must make numberMatched,
 * the last count a page reported: a page that reports none keeps it, so a layer whose first page
 * reported 3 and whose second came back empty with no count is short, not whole. Resolves with
 * the features read.
 */
async function eachPage(
  r: LayerRequest,
  count: number,
  read: (start: number, count: number) => Promise<Page>,
  onPage: (features: WfsFeature[]) => void
): Promise<number> {
  const joined = new Joined(r);
  const budget = new PageBudget(r.typeName);
  let matched: number | undefined;
  const take = async (start: number): Promise<Page> => {
    budget.ask(joined.total);
    const page = await read(start, count);
    matched = page.matched ?? matched;
    return page;
  };
  for (;;) {
    const opening = joined.total === 0;
    const fresh = joined.add((await take(joined.from())).features);
    if (fresh.length > 0) {
      onPage(fresh);
    }
    const only = opening && fresh.length === 1 ? fresh[0] : undefined;
    if (fresh.length === 0 || (only !== undefined && (await alone(r, only, take)))) {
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
 * times. A page that fails is asked for again (`retried`). More than maxFeatures features is a
 * refusal; pages that do not join, a feature on two pages, too few features a page
 * (`PageBudget`), or features that do not make the reported count, fail the read, which no try
 * of one page mends (`eachPage`). Resolves with the features read.
 */
export function forEachPage(
  r: LayerRequest,
  count: number,
  onPage: (features: WfsFeature[]) => void
): Promise<number> {
  return eachPage(r, count, (start, n) => retried(() => readPage(r, start, n), r.signal), onPage);
}
