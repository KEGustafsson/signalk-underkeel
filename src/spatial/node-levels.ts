import { tileKey } from "../foundation/geo";
import type { NodeFacts } from "./node-values";
import { UNINDEXED } from "./node-values";

/** A `NodeStore`'s zoom levels, and the index of its split nodes' children. */

/**
 * One zoom level's tiles: tile keys and their node indices, searched by
 * bisection once sorted by key. A Map per level cost about 65 bytes of heap
 * per node and V8 refuses one beyond 16.7 M entries; these cost 12, and a
 * loaded level only the 8 of its key.
 */
export interface Level {
  keys: Float64Array;
  /** Node index per key; undefined when key j belongs to node `offset + j`. */
  nodes: Int32Array | undefined;
  offset: number;
  n: number;
  /** Keys were added in increasing order, so `keys[0..n)` can be bisected. */
  sorted: boolean;
}

export const emptyLevel = (): Level => ({
  keys: new Float64Array(0),
  nodes: new Int32Array(0),
  offset: 0,
  n: 0,
  sorted: true
});

export const nodeAt = (level: Level, j: number): number =>
  level.nodes ? (level.nodes[j] as number) : level.offset + j;

export function appendKey(level: Level, key: number, node: number): void {
  if (level.n === level.keys.length || !level.nodes) {
    const keys = new Float64Array(Math.max(16, level.n * 2));
    const nodes = new Int32Array(keys.length);
    keys.set(level.keys.subarray(0, level.n));
    for (let j = 0; j < level.n; j++) {
      nodes[j] = nodeAt(level, j);
    }
    Object.assign(level, { keys, nodes, offset: 0 });
  }
  if (level.n > 0 && !(key > (level.keys[level.n - 1] as number))) {
    level.sorted = false;
  }
  level.keys[level.n] = key;
  (level.nodes as Int32Array)[level.n] = node;
  level.n++;
}

/** Orders the level by key; of a tile added more than once the last add stays, as in a Map. */
export function sortLevel(level: Level): void {
  const order = Array.from({ length: level.n }, (_, j) => j).sort(
    (a, b) => (level.keys[a] as number) - (level.keys[b] as number) || a - b
  );
  const keys = new Float64Array(level.n);
  const nodes = new Int32Array(level.n);
  let n = 0;
  for (const j of order) {
    const key = level.keys[j] as number;
    n = n > 0 && keys[n - 1] === key ? n - 1 : n;
    keys[n] = key;
    nodes[n] = nodeAt(level, j);
    n++;
  }
  Object.assign(level, { keys, nodes, offset: 0, n, sorted: true });
}

/**
 * Packs into `kids` where the children of each split node of `parents` (zoom z) lie in
 * `children` (zoom z + 1), both levels of a store made of columns in file order. Keys go by
 * column, then row, so the children (2x, 2y) of successive parents come in order, as do the
 * (2x + 1, 2y): one pass with a cursor for each finds them all.
 */
export function indexLevel(
  parents: Level,
  children: Level,
  z: number,
  split: Uint8Array,
  kids: Uint32Array
): void {
  const side = 2 ** z;
  const keys = children.keys;
  let w = 0;
  let e = 0;
  for (let j = 0; j < parents.n; j++) {
    const i = parents.offset + j;
    if (split[i] !== 1) {
      continue;
    }
    const key = parents.keys[j] as number;
    const x = Math.floor(key / side);
    const y = key % side;
    const nw = tileKey(z + 1, 2 * x, 2 * y);
    const ne = tileKey(z + 1, 2 * x + 1, 2 * y);
    while (w < children.n && (keys[w] as number) < nw) {
      w++;
    }
    while (e < children.n && (keys[e] as number) < ne) {
      e++;
    }
    // (2x, 2y + 1) is key nw + 1, and (2x + 1, 2y + 1) is ne + 1.
    const whole =
      keys[w] === nw && keys[w + 1] === nw + 1 && keys[e] === ne && keys[e + 1] === ne + 1;
    const west = children.offset + w;
    if (whole && west < WEST_MAX - 1 && e - w < SPAN_MAX) {
      kids[i] = west * SPAN_MAX + (e - w);
    }
  }
}

/**
 * A child index packs (west, east − west) into 32 bits: west below 2^22 and east within 1024
 * of it. Within a block a column at zoom z spans 2^(z − blockZoom) tiles, 512 at most from a
 * z13 block to the z22 leaves, so the east children always lie that near.
 */
const SPAN_BITS = 10;
const SPAN_MAX = 2 ** SPAN_BITS;
const WEST_MAX = 2 ** (32 - SPAN_BITS);
/** A node whose children are not indexed. */
export const NO_CHILDREN = 0xffffffff;

/** Unpacks child index `packed` (`indexLevel`) into `facts.west` and `facts.east`. */
export function unpackChildren(packed: number, facts: NodeFacts): void {
  if (packed === NO_CHILDREN) {
    facts.west = UNINDEXED;
    facts.east = UNINDEXED;
  } else {
    facts.west = packed >>> SPAN_BITS;
    facts.east = facts.west + (packed & (SPAN_MAX - 1));
  }
}
