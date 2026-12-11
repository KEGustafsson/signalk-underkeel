/**
 * The page of `features` a WFS GetFeature request asks for, as a server that pages answers it:
 * from its startIndex, at most its count.
 */
export function pageOf(url: string, features: readonly unknown[]): unknown[] {
  const q = new URL(url).searchParams;
  const start = Number(q.get("startIndex") ?? "0");
  const count = q.has("count") ? Number(q.get("count")) : features.length;
  return features.slice(start, start + count);
}
