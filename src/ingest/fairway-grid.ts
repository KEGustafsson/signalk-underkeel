import { append, minOf } from "../foundation/arrays";
import type { XY } from "../foundation/geo";
import type { PolygonGeom } from "../foundation/geometry";

/**
 * The grid the fairway areas are joined and thinned on (`fairway-centre.ts`): squares of `cell`
 * metres in a local plane, row up is north, the border squares always empty so a neighbour of
 * any marked square lies in the grid.
 */
export interface Grid {
  cell: number;
  cols: number;
  rows: number;
  /** The south-west corner of the first square. */
  x0: number;
  y0: number;
  /** 1 for a marked square. */
  on: Uint8Array;
}

/** A traced line: squares from one end to the other, ends at junctions or line ends. */
export type Path = number[];

/** An empty grid of `cell` squares over lo–hi, with two empty squares round it. */
export function emptyGrid(lo: XY, hi: XY, cell: number): Grid {
  const cols = Math.ceil((hi[0] - lo[0]) / cell) + 4;
  const rows = Math.ceil((hi[1] - lo[1]) / cell) + 4;
  return {
    cell,
    cols,
    rows,
    x0: lo[0] - 2 * cell,
    y0: lo[1] - 2 * cell,
    on: new Uint8Array(cols * rows)
  };
}

/**
 * The bounds of `points`, [minX, minY, maxX, maxY], by a loop: a box's fairway outlines hold
 * more vertices than `Math.min(...xs)` may take as arguments.
 */
export function extent(points: Iterable<XY>): [number, number, number, number] {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

/** Square p's centre in the plane: where a traced line's point lies before it is centred. */
export const centreOf = (g: Grid, p: number): XY => [
  g.x0 + ((p % g.cols) + 0.5) * g.cell,
  g.y0 + (Math.floor(p / g.cols) + 0.5) * g.cell
];

/** The eight neighbours' offsets, clockwise from north. */
export const ringOffsets = (cols: number): number[] => [
  cols,
  cols + 1,
  1,
  1 - cols,
  -cols,
  -cols - 1,
  -1,
  cols - 1
];

/** Marks square (c, r) when it lies inside the grid's border. */
function mark(g: Grid, c: number, r: number): void {
  if (c > 0 && c < g.cols - 1 && r > 0 && r < g.rows - 1) {
    g.on[r * g.cols + c] = 1;
  }
}

/** Where the rings cross the horizontal line at y, west to east. */
function crossings(rings: readonly (readonly XY[])[], y: number): number[] {
  const xs: number[] = [];
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i] as XY;
      const b = ring[j] as XY;
      if (a[1] > y !== b[1] > y) {
        xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
      }
    }
  }
  return xs.sort((a, b) => a - b);
}

/** Marks the squares whose centre the polygon holds. */
function fillCentres(g: Grid, poly: PolygonGeom): void {
  const rings = [poly.outer, ...poly.holes];
  const [, south, , north] = extent(poly.outer);
  const r0 = Math.max(0, Math.floor((south - g.y0) / g.cell));
  const r1 = Math.min(g.rows - 1, Math.floor((north - g.y0) / g.cell));
  for (let r = r0; r <= r1; r++) {
    const xs = crossings(rings, g.y0 + (r + 0.5) * g.cell);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.ceil(((xs[k] as number) - g.x0) / g.cell - 0.5);
      const c1 = Math.floor(((xs[k + 1] as number) - g.x0) / g.cell - 0.5);
      for (let c = c0; c <= c1; c++) {
        mark(g, c, r);
      }
    }
  }
}

/** Marks the squares the polygon's edges cross, sampled every quarter square. */
function fillEdges(g: Grid, poly: PolygonGeom): void {
  for (const ring of [poly.outer, ...poly.holes]) {
    for (let i = 1; i < ring.length; i++) {
      const a = ring[i - 1] as XY;
      const b = ring[i] as XY;
      const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (g.cell / 4)) + 1;
      for (let k = 0; k <= steps; k++) {
        const x = a[0] + ((b[0] - a[0]) * k) / steps;
        const y = a[1] + ((b[1] - a[1]) * k) / steps;
        mark(g, Math.floor((x - g.x0) / g.cell), Math.floor((y - g.y0) / g.cell));
      }
    }
  }
}

/**
 * Marks every square the polygon touches: those whose centre it holds and those its edges
 * cross, so a channel narrower than a square still leaves a line of squares.
 */
export function fill(g: Grid, poly: PolygonGeom): void {
  fillCentres(g, poly);
  fillEdges(g, poly);
}

/** Whether Zhang–Suen's `pass` (0 or 1) removes square p; `v` is scratch for its neighbours. */
function removable(on: Uint8Array, n: number[], p: number, pass: number, v: Uint8Array): boolean {
  let b = 0;
  for (let k = 0; k < 8; k++) {
    v[k] = on[p + (n[k] as number)] as number;
    b += v[k] as number;
  }
  let a = 0;
  for (let k = 0; k < 8; k++) {
    a += v[k] === 0 && v[(k + 1) % 8] === 1 ? 1 : 0;
  }
  // North, east, south and west.
  const [nn, e, s, w] = [v[0], v[2], v[4], v[6]] as [number, number, number, number];
  const ends =
    pass === 0 ? nn * e * s === 0 && e * s * w === 0 : nn * e * w === 0 && nn * s * w === 0;
  return b >= 2 && b <= 6 && a === 1 && ends;
}

/** The marked squares beside an empty one: the only ones a pass can remove. */
function border(g: Grid, n: number[], queued: Uint8Array): number[] {
  const out: number[] = [];
  for (let p = 0; p < g.on.length; p++) {
    if (g.on[p] && n.some((o) => !g.on[p + o])) {
      out.push(p);
      queued[p] = 1;
    }
  }
  return out;
}

/**
 * Zhang–Suen thinning, in place. Only a square beside an empty one can go, and only those
 * beside a square gone change, so each round checks that frontier, not every square left.
 */
function zhangSuen(g: Grid): void {
  const n = ringOffsets(g.cols);
  const on = g.on;
  const v = new Uint8Array(8);
  const queued = new Uint8Array(on.length);
  let frontier = border(g, n, queued);
  while (frontier.length > 0) {
    const gone: number[] = [];
    for (const pass of [0, 1]) {
      const now = frontier.filter((p) => on[p] && removable(on, n, p, pass, v));
      for (const p of now) {
        on[p] = 0;
      }
      append(gone, now);
    }
    const next: number[] = [];
    const enqueue = (p: number): void => {
      if (on[p] && !queued[p]) {
        queued[p] = 1;
        next.push(p);
      }
    };
    for (const p of frontier) {
      queued[p] = 0;
    }
    frontier.forEach(enqueue);
    for (const q of gone) {
      n.forEach((o) => enqueue(q + o));
    }
    frontier = gone.length > 0 ? next : [];
  }
}

const DX = [0, 1, 1, 1, 0, -1, -1, -1];
const DY = [1, 1, 0, -1, -1, -1, 0, 1];

/** Whether square p's marked neighbours (two or more) stay joined without it. */
function redundant(g: Grid, n: number[], p: number): boolean {
  const set = [0, 1, 2, 3, 4, 5, 6, 7].filter((k) => g.on[p + (n[k] as number)]);
  if (set.length < 2) {
    return false;
  }
  const near = (k: number, m: number): boolean =>
    Math.abs((DX[k] as number) - (DX[m] as number)) <= 1 &&
    Math.abs((DY[k] as number) - (DY[m] as number)) <= 1;
  const seen = new Set([set[0] as number]);
  const stack = [set[0] as number];
  while (stack.length > 0) {
    const k = stack.pop() as number;
    for (const m of set.filter((m) => !seen.has(m) && near(k, m))) {
      seen.add(m);
      stack.push(m);
    }
  }
  return seen.size === set.length;
}

/** The marked squares, by index: the thinning's and the tracing's starting points. */
export function marked(g: Grid): number[] {
  const out: number[] = [];
  for (let p = 0; p < g.on.length; p++) {
    if (g.on[p]) {
      out.push(p);
    }
  }
  return out;
}

/**
 * Thins the marked squares to lines one square wide, in place: Zhang–Suen, then the steps of a
 * staircase it leaves, a square whose neighbours stay joined without it.
 */
export function thin(g: Grid): void {
  zhangSuen(g);
  const n = ringOffsets(g.cols);
  let left = marked(g);
  for (let again = true; again;) {
    again = false;
    for (const p of left) {
      if (g.on[p] && redundant(g, n, p)) {
        g.on[p] = 0;
        again = true;
      }
    }
    left = left.filter((p) => g.on[p]);
  }
}

/**
 * How many of square p's eight neighbours are marked: 1 at a line's end, 2 along it, more at a
 * junction. Every marked square lies inside the grid's empty border, so p's neighbours do too.
 */
export function degree(g: Grid, p: number): number {
  let d = 0;
  for (const o of ringOffsets(g.cols)) {
    d += g.on[p + o] as number;
  }
  return d;
}

/** The lines between the thinned squares' junctions and ends, loops with no junction included. */
export function trace(g: Grid): Path[] {
  const n = ringOffsets(g.cols);
  const squares = marked(g);
  const used = new Set<string>();
  const paths: Path[] = [];
  const walk = (start: number, first: number): void => {
    if (used.has(`${start}>${first}`)) {
      return;
    }
    const path = [start, first];
    let prev = start;
    let cur = first;
    while (degree(g, cur) === 2 && cur !== start) {
      const from: number = cur;
      const next = n.map((o) => from + o).find((q) => g.on[q] && q !== prev) as number;
      path.push(next);
      prev = cur;
      cur = next;
    }
    used.add(`${start}>${first}`);
    used.add(`${cur}>${prev}`);
    paths.push(path);
  };
  for (const p of squares.filter((q) => degree(g, q) !== 2)) {
    n.filter((o) => g.on[p + o]).forEach((o) => walk(p, p + o));
  }
  // Loops round an island have no junction: each starts at a square of its own.
  const onPath = new Set(paths.flat());
  for (const p of squares.filter((q) => !onPath.has(q))) {
    const first = n.map((o) => p + o).find((q) => g.on[q]);
    if (first !== undefined && !onPath.has(p)) {
      walk(p, first);
      (paths[paths.length - 1] as Path).forEach((q) => onPath.add(q));
    }
  }
  return paths;
}
