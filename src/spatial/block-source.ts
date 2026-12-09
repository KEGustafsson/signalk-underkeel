import type { NodeFacts, NodeValues } from "./node-values";

/**
 * What a split node at a block store's cut zoom stands for while the block
 * holding its subtree is not loaded: with its own values (the subtree's
 * shallowest depth, widest σ and every flag) these bound what any query
 * over the subtree could read from it (`pyramid.ts`, `tile-walk.ts`).
 */
export interface StandIn {
  /** Shallowest dMin of the leaves under the node without NO_DEPTH; Infinity when none. */
  covered: number;
  /** Narrowest σD of those leaves. */
  sigmaDMin: number;
}

/**
 * The nodes finer than `cutZoom` of a store read from a file block by block
 * (`block-cache.ts`). Node indices it hands out are never reused, so one
 * held past an eviction reads as NO_DATA rather than as another tile.
 */
export interface BlockSource {
  readonly cutZoom: number;
  readonly blockZoom: number;
  /** Bumped whenever a block is loaded or dropped. */
  readonly revision: number;
  /** Tile keys at `blockZoom` of the blocks loaded or dropped after `revision`. */
  changedSince(revision: number): number[];
  /** How many times a query reached a block of the file and did not get it. */
  readonly misses: number;
  /** How many times a block was set aside, to read as its stand-ins, because its read failed. */
  readonly failures: number;
  /** Whether a block is too large to read where a query reaches it, so loads behind it. */
  readonly deferred: boolean;
  find(z: number, x: number, y: number): number;
  /** `find` for a tile whose node index `hint` its parent's facts gave (`NodeStore.findAt`). */
  findAt(z: number, x: number, y: number, hint: number): number;
  values(i: number): NodeValues;
  /** `NodeStore.readInto` for an index the source handed out. */
  readInto(i: number, out: NodeValues, facts: NodeFacts): void;
  /** `values(i)` written into `out`, which it returns. */
  valuesInto(i: number, out: NodeValues): NodeValues;
  isSplit(i: number): boolean;
  surveySigma(i: number): number;
  topoSigma(i: number): number;
  bathyDMin(i: number): number;
  topoDMin(i: number): number;
  /** For split node i at (cutZoom, x, y): undefined once its block is loaded, else its stand-in. */
  standIn(i: number, x: number, y: number): StandIn | undefined;
  /**
   * Whether a walk descending tile (z, x, y) would read a stand-in: a block in the file holding
   * part of its subtree is not loaded, and it is set aside after a failed read or, unless the
   * walk reads on the spot (`on-the-spot.ts`), it loads behind.
   */
  unloadedUnder(z: number, x: number, y: number): boolean;
  entries(z: number): Generator<[number, number, number]>;
}
