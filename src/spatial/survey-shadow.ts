import type { Rect } from "../foundation/geo";
import { shiftRect, tileRange, tileRectInto, worldShifts } from "../foundation/geo";
import type { Geom, MeasuredGeom } from "../foundation/geometry";
import { measuredRectDistance, measureGeom, shiftGeom } from "../foundation/geometry";
import { normalCdf } from "../foundation/stats";
import { chartWeight, FLAG_SIGMAS, MAX_CHART_SIGMA } from "./chart-position";
import type { NodeStore } from "./node-store";
import { EMPTY, noFacts, UNINDEXED } from "./node-store";
import { REACH_FLAGS } from "./walk";

/**
 * Survey shadow (plan §4.3). A tile g metres beyond a footprint and its
 * buffer lies under the footprint only if the chart is off by g there; and
 * the water charted closer to the footprint must then be off too, since what
 * its survey measured lies under the footprint unless it is. Within r metres
 * the closer water is placed by S(r), the widest survey σ of every tile less
 * than r from the buffer, the footprint's own included: it is off by r with
 * probability at most Φ(−r/S(r)). So a tile at g counts with at most
 *
 *   min over 0 < r ≤ g of Φ(−r/S(r)) = Φ(−ρ(g)),  ρ(g) = max over r ≤ g of r/S(r),
 *
 * beside its own Φ(−g/σ). A CATZOC D shoal 300 m off, behind 250 m of
 * CATZOC B water (σ 25 m), counts by Φ(−250/25) rather than by Φ(−300/500).
 *
 * Water whose position is not modelled stops the shadow: a tile with no
 * coverage, an unassessed or advisory survey or no depth, a block not loaded
 * or no node at all reads as σ = MAX_CHART_SIGMA, the widest modelled. S(r)
 * is the running maximum over every direction, not only the water between,
 * and ground distances are taken at the reach's poleward edge, never more
 * than the true distance, so ρ is never overstated.
 *
 * S(r) only rises with any tile's σ or flags and as any tile comes nearer,
 * and ρ(g) only rises with g, so a worse survey anywhere, a wider buffer or
 * a nearer tile never lowers a weight (invariant 2).
 */

/** The bound on a tile's weight at some distance, and the step of S(r) that set it. */
export interface Shadow {
  /** ρ(g): the weight is at most Φ(−ratio). 0 when nothing shadows. */
  ratio: number;
  /** Ground metres beyond the buffer of the water that shadows: the r that set ρ. */
  distance: number;
  /** σ of that water, S(r), metres. */
  sigmaP: number;
}

const UNSHADED: Shadow = Object.freeze({ ratio: 0, distance: 0, sigmaP: 0 });

/** S(r) rises to `sigma` for r beyond `at` ground metres. */
interface Step {
  at: number;
  sigma: number;
}

/** The tiles a search has queued, nearest first: a binary heap kept in one array per field. */
class TileHeap {
  /** Ground metres beyond the buffer, the heap's order. */
  readonly d: number[] = [];
  readonly z: number[] = [];
  readonly x: number[] = [];
  readonly y: number[] = [];
  /** The tile's node index from its parent's facts, or UNINDEXED. */
  readonly hint: number[] = [];

  get size(): number {
    return this.d.length;
  }

  push(d: number, z: number, x: number, y: number, hint: number): void {
    let i = this.d.length;
    this.d.push(d);
    this.z.push(z);
    this.x.push(x);
    this.y.push(y);
    this.hint.push(hint);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((this.d[p] as number) <= d) {
        break;
      }
      this.move(p, i);
      i = p;
    }
    this.set(i, d, z, x, y, hint);
  }

  /** Removes the nearest tile, which the caller has read at index 0. */
  pop(): void {
    const n = this.d.length - 1;
    const d = this.d.pop() as number;
    const z = this.z.pop() as number;
    const x = this.x.pop() as number;
    const y = this.y.pop() as number;
    const hint = this.hint.pop() as number;
    if (n === 0) {
      return;
    }
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      let md = d;
      if (l < n && (this.d[l] as number) < md) {
        m = l;
        md = this.d[l] as number;
      }
      if (r < n && (this.d[r] as number) < md) {
        m = r;
      }
      if (m === i) {
        break;
      }
      this.move(m, i);
      i = m;
    }
    this.set(i, d, z, x, y, hint);
  }

  private move(from: number, to: number): void {
    this.set(
      to,
      this.d[from] as number,
      this.z[from] as number,
      this.x[from] as number,
      this.y[from] as number,
      this.hint[from] as number
    );
  }

  private set(i: number, d: number, z: number, x: number, y: number, hint: number): void {
    this.d[i] = d;
    this.z[i] = z;
    this.x[i] = x;
    this.y[i] = y;
    this.hint[i] = hint;
  }
}

/**
 * The running maximum S(r) around one footprint, found nearest first: a
 * best-first search over the pyramid that descends only nodes whose widest σ
 * (or flags) could raise it, and stops once it reaches MAX_CHART_SIGMA or
 * the distance asked. A walk asks for growing distances; the search resumes
 * where it stopped.
 */
export class SurveyShadow {
  private readonly heap = new TileHeap();
  private readonly steps: Step[] = [];
  private level = 0;
  /** Every tile nearer than this has been read. */
  private searched = 0;
  /** The last answer of `at`, for `lastG`. */
  private lastG = NaN;
  private last: Shadow = UNSHADED;
  /** Scratch for the tile being read and the one being measured. */
  private readonly values = { ...EMPTY };
  private readonly facts = noFacts();
  private readonly rect: Rect = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

  /**
   * @param measured the footprint laid out, and its copies one world over where its reach
   *   crosses ±180°; not written to while the shadow is read
   * @param reach Mercator box holding every tile within the widest reach of the footprint
   * @param ground ground metres beyond the buffer of a Mercator distance from the footprint
   * @param limit Mercator distance beyond which no tile is read
   */
  constructor(
    private readonly store: NodeStore,
    private readonly measured: readonly MeasuredGeom[],
    reaches: readonly Rect[],
    private readonly ground: (mercator: number) => number,
    private readonly limit: number
  ) {
    for (const reach of reaches) {
      const range = tileRange(store.minZoom, reach);
      for (let x = range.minX; x <= range.maxX; x++) {
        for (let y = range.minY; y <= range.maxY; y++) {
          this.offer(store.minZoom, x, y, UNINDEXED);
        }
      }
    }
  }

  /** Queues a tile within the limit, by its ground distance. */
  private offer(z: number, x: number, y: number, hint: number): void {
    const rect = tileRectInto(z, x, y, this.rect);
    let d = Infinity;
    for (const g of this.measured) {
      d = Math.min(d, measuredRectDistance(g, rect, this.limit));
    }
    if (d <= this.limit) {
      this.heap.push(this.ground(d), z, x, y, hint);
    }
  }

  /** Reads tiles nearest first until every tile nearer than `g` is read. */
  private extend(g: number): void {
    const heap = this.heap;
    while (heap.size > 0 && this.level < MAX_CHART_SIGMA) {
      const d = heap.d[0] as number;
      if (d >= g) {
        this.searched = Math.max(this.searched, g);
        return;
      }
      const z = heap.z[0] as number;
      const x = heap.x[0] as number;
      const y = heap.y[0] as number;
      const i = this.store.findAt(z, x, y, heap.hint[0] as number);
      heap.pop();
      this.store.readInto(i, this.values, this.facts);
      const f = this.facts;
      // Asked once: a block not loaded counts one stand-in read.
      const descend = i >= 0 && f.split && this.store.standIn(i, z, x, y) === undefined;
      // The σ bound for the tile's subtree; MAX_CHART_SIGMA where its position is not modelled.
      const level =
        i < 0 || (f.split && !descend)
          ? MAX_CHART_SIGMA
          : f.surveySigma <= 0 || (this.values.flags & REACH_FLAGS) !== 0
            ? MAX_CHART_SIGMA
            : Math.min(f.surveySigma, MAX_CHART_SIGMA);
      if (level <= this.level) {
        continue;
      }
      if (descend) {
        const { west, east } = f;
        this.offer(z + 1, 2 * x, 2 * y, west);
        this.offer(z + 1, 2 * x + 1, 2 * y, east);
        this.offer(z + 1, 2 * x, 2 * y + 1, west < 0 ? UNINDEXED : west + 1);
        this.offer(z + 1, 2 * x + 1, 2 * y + 1, east < 0 ? UNINDEXED : east + 1);
        continue;
      }
      this.steps.push({ at: d, sigma: level });
      this.level = level;
    }
    // Nothing left, or S(r) at the widest σ: no tile further out changes it.
    this.searched = Infinity;
  }

  /**
   * ρ(g) for a tile `g` ground metres beyond the buffer, and the water that set
   * it. The steps change only in a search, which runs before an answer and
   * never twice for one g, so a g asked again straight after reads the answer
   * kept, as a walk does for each tile. Callers must not change it.
   */
  at(g: number): Shadow {
    if (!(g > 0)) {
      return UNSHADED;
    }
    if (this.searched < g) {
      this.extend(g);
    }
    if (g === this.lastG) {
      return this.last;
    }
    let ratio = 0;
    let distance = 0;
    let sigmaP = 0;
    let sigma = MAX_CHART_SIGMA;
    for (let k = 0; k < this.steps.length; k++) {
      const step = this.steps[k] as Step;
      if (step.at >= g) {
        break;
      }
      sigma = step.sigma;
      const next = this.steps[k + 1];
      // S(r) = sigma on (step.at, end]: r/S(r) is largest at the end.
      const end = next !== undefined && next.at < g ? next.at : g;
      if (end / sigma > ratio) {
        ratio = end / sigma;
        distance = end;
        sigmaP = sigma;
      }
    }
    // No tile nearer than g at all: the water in between is not modelled.
    if (this.steps.length === 0 || (this.steps[0] as Step).at >= g) {
      if (g / sigma > ratio) {
        ratio = g / sigma;
        distance = g;
        sigmaP = sigma;
      }
    }
    this.lastG = g;
    this.last = { ratio, distance, sigmaP };
    return this.last;
  }
}

/** A walk's survey shadow, searched on first use. */
export type ShadowOf = () => SurveyShadow;

/**
 * The shadow around a footprint out to Mercator distance `limit`, its widest
 * reach, within the box `reach`, with its copy one world over where that box
 * crosses ±180°; not searched until a walk asks (`SurveyShadow`).
 */
export function shadowFor(
  store: NodeStore,
  geom: Geom,
  measured: MeasuredGeom,
  reach: Rect,
  limit: number,
  ground: (mercator: number) => number
): ShadowOf {
  let shadow: SurveyShadow | undefined;
  return () =>
    (shadow ??= new SurveyShadow(
      store,
      worldShifts(reach).map((s) => (s === 0 ? measured : measureGeom(shiftGeom(geom, s)))),
      worldShifts(reach).map((s) => shiftRect(reach, s)),
      ground,
      limit
    ));
}

/**
 * A tile's chart position weight `ground` metres beyond the buffer, placed
 * with σ, and the P it adds at P(UKC < 0) `p`, bounded by the shadow. A P
 * at most `floor` is returned unbounded without searching: the caller only
 * reads one above it.
 */
export function shadedWeight(
  shadow: ShadowOf | undefined,
  ground: number,
  sigma: number,
  p: number,
  floor: number
): { risk: number; weight: number; shadow?: { distance: number; sigmaP: number } } {
  const weight = chartWeight(ground, sigma);
  const risk = p * weight;
  // A tile at the buffer's edge counts in full: nothing lies between to shadow it.
  if (!shadow || ground <= 0 || risk <= floor) {
    return { risk, weight };
  }
  const s = shadow().at(ground);
  const cap = normalCdf(-s.ratio);
  if (cap >= weight) {
    return { risk, weight };
  }
  return { risk: p * cap, weight: cap, shadow: { distance: s.distance, sigmaP: s.sigmaP } };
}

/** The risk `shadedWeight` returns, without its explanation. */
export function shadedRisk(
  shadow: ShadowOf | undefined,
  ground: number,
  sigma: number,
  p: number,
  floor: number
): number {
  const weight = chartWeight(ground, sigma);
  const risk = p * weight;
  if (!shadow || ground <= 0 || risk <= floor) {
    return risk;
  }
  const cap = normalCdf(-shadow().at(ground).ratio);
  return cap >= weight ? risk : p * cap;
}

/**
 * Whether the water charted closer keeps a tile's flags from the footprint:
 * they count within FLAG_SIGMAS·σ of its survey (`flagReach`), and here
 * only where ρ(ground) is at most FLAG_SIGMAS too.
 */
export function flagsShadowed(shadow: ShadowOf | undefined, ground: number): boolean {
  // At the buffer's edge nothing shadows (`at`), so the shadow is not made for it.
  return shadow !== undefined && ground > 0 && shadow().at(ground).ratio > FLAG_SIGMAS;
}
