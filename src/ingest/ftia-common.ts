/**
 * What the FTIA contract's modules share (`ingest/ftia-contract.ts`): the register's features and
 * the objects made of them, and how numbers are read and rounded.
 */

export type Position = number[];

export interface FtiaGeometry {
  type: string;
  coordinates: unknown;
}

export interface FtiaFeature {
  type?: string;
  id?: unknown;
  geometry?: FtiaGeometry | null;
  properties?: Record<string, unknown> | null;
}

/** An S-57 object made of the register: its class, an id stable across reads, S-57 attributes. */
export interface FtiaObject {
  class: string;
  id: string;
  geometry: FtiaGeometry;
  properties: Record<string, unknown>;
}

/** What every object the contract makes has its id (its LNAM in a cell) begin with. */
export const ID_PREFIX = "ftia-";

/**
 * Whether an object is the FTIA register's, by the LNAM the contract gives it on Open Data Charts
 * and in the Traficom WFS cell alike. Only such an object's attributes are read on the FTIA's own
 * scales (FAIRWAY_CLASS); other charts' objects are never read by them.
 */
export function fromRegister(lnam: unknown): boolean {
  return typeof lnam === "string" && lnam.startsWith(ID_PREFIX);
}

/** The register's layers the contract reads, by name: (type name, the key it is paged by). */
export const FTIA_LAYERS = {
  register: ["vesivaylatiedot:vaylat_uusi", "jnro"],
  lines: ["vesivaylatiedot:navigointilinjat_uusi", "navigointilinjaid"],
  leading: ["vesivaylatiedot:taululinjat_uusi", "taululinjaid"],
  restrictions: ["vesivaylatiedot:rajoitusalue_a_uusi", "id"],
  signs: ["vesivaylatiedot:vesiliikennemerkit_uusi", "id"],
  bridges: ["taitorakenteet:silta", "id"],
  opening: ["vesivaylatiedot:sulkukanavat_avattavat_sillat", "id"]
} as const;

export type FtiaLayers = Partial<Record<keyof typeof FTIA_LAYERS, readonly FtiaFeature[]>>;

/**
 * What the contract reads of each layer's geometry besides the register's, which it reads none
 * of: a "written" layer's geometry goes into its objects as it is, or is a navigation line a
 * bridge is drawn across; of a "point" layer only `firstPoint`, where a clearance is stated.
 */
export const GEOMETRY_READ = {
  lines: "written",
  leading: "written",
  restrictions: "written",
  signs: "point",
  bridges: "point",
  opening: "written"
} as const satisfies Record<Exclude<keyof typeof FTIA_LAYERS, "register">, "written" | "point">;

/** Coordinates are written to this many decimals, as Open Data Charts writes them. */
export const PRECISION = 7;

export function halfUp(x: number, digits: number): number {
  const scale = 10 ** digits;
  return Math.floor(x * scale + 0.5) / scale;
}

export function num(v: unknown): number | undefined {
  const n =
    typeof v === "string" ? (v.trim() === "" ? NaN : Number(v.trim().replace(",", "."))) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function positive(v: unknown): number | undefined {
  const n = num(v);
  return n !== undefined && n > 0 ? n : undefined;
}

export const tidy = (n: number): number => (Number.isInteger(n) ? n : halfUp(n, 2));

export const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

const LIST = /\\n|\n|,/;

export const splitList = (v: unknown): string[] =>
  String(v ?? "")
    .split(LIST)
    .map((s) => s.trim())
    .filter((s) => s !== "");

export const isPosition = (c: unknown): c is Position => typeof (c as unknown[])[0] === "number";

export function flat(coords: unknown): unknown {
  if (isPosition(coords)) {
    return [halfUp(coords[0] as number, PRECISION), halfUp(coords[1] as number, PRECISION)];
  }
  return (coords as unknown[]).map(flat);
}

export const flatGeometry = (g: FtiaGeometry): FtiaGeometry => ({
  type: g.type,
  coordinates: flat(g.coordinates)
});

/**
 * The first position of `g`'s coordinates, taken through the first element at each depth, or
 * undefined when that position is missing or not two finite numbers. All the contract reads of
 * a bridge or a clearance sign (`ftia-clearances.ts`); `wfs-ftia.ts` keeps such a feature
 * exactly when this reads it.
 */
export function firstPoint(g: FtiaGeometry | null | undefined): [number, number] | undefined {
  let c: unknown = g?.coordinates;
  while (Array.isArray(c) && !isPosition(c)) {
    c = c[0];
  }
  if (!Array.isArray(c) || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) {
    return undefined;
  }
  return [c[0] as number, c[1] as number];
}

export const idOf = (v: unknown): string => String(v ?? "None");

export const propsOf = (f: FtiaFeature): Record<string, unknown> => f.properties ?? {};

/** Unique, in the order first seen. */
export const unique = (xs: readonly string[]): string[] => [...new Set(xs)];

export const isLine = (g: FtiaGeometry | null | undefined): g is FtiaGeometry =>
  g?.type === "LineString" || g?.type === "MultiLineString";

export const isArea = (g: FtiaGeometry | null | undefined): g is FtiaGeometry =>
  g?.type === "Polygon" || g?.type === "MultiPolygon";

/** A bearing to a tenth of a degree in [0, 360), as Python's `%` gives it: one addition below 0. */
export const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
