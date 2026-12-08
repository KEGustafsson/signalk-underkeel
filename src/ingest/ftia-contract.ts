/**
 * The Finnish Transport Infrastructure Agency's fairway register (CC BY 4.0) as S-57 objects:
 * navigation lines, leading lines, restriction areas and bridge clearances. Open Data Charts
 * makes the same objects of the same layers (its `odc/ftia.py`), so a boat reading the FTIA's WFS
 * here and one reading the charts hold a leg to the same bridge at the same clearance:
 * `fixtures/ftia-contract.json` is a copy of that repository's `tests/data/ftia-contract.json`,
 * input and objects, and both test against it. Change both together.
 *
 * Numbers are rounded halves up, `Math.floor(x * 10 ** d + 0.5) / 10 ** d`, as Open Data Charts
 * rounds them, so both write the same floats.
 */

import type { FtiaFeature, FtiaGeometry, FtiaLayers, FtiaObject } from "./ftia-common";
import {
  flatGeometry,
  halfUp,
  idOf,
  isArea,
  isLine,
  num,
  positive,
  propsOf,
  splitList,
  text,
  tidy,
  unique
} from "./ftia-common";
import { clearanceObjects } from "./ftia-clearances";

export type { FtiaFeature, FtiaLayers, FtiaObject } from "./ftia-common";
export { firstPoint, FTIA_LAYERS, fromRegister, GEOMETRY_READ, halfUp } from "./ftia-common";
export { REACH_M } from "./ftia-clearances";

const TWO_WAY = 4;
const ON_FIXED_MARKS = 1;
const NOT_ON_FIXED_MARKS = 2;
const LEADING_LINE = 3;
const MANDATORY_CURVE = 3;
/** The FTIA's fairway classes: VL1–VL3 for shipping and work boats, VL4–VL6 the boating routes. */
const CLASSES: Readonly<Record<number, string>> = {
  1: "main commercial fairway",
  2: "commercial fairway",
  3: "shallow commercial fairway",
  4: "main boating route",
  5: "local boating route",
  6: "boat route"
};
/** The first of the FTIA's boating route classes (VL4). */
export const FIRST_BOATING_CLASS = 4;
const LINE_ID = /navigointilinjaid=(\d+)/g;
const FAIRWAY_NAME = /^\[\s*\d+\s*:\s*(.*?)\]/;

/**
 * Restriction codes: what each says, and its S-57 RESTRN. Motor power prohibited lets a boat sail
 * or row through: entry restricted, never prohibited. Speed restricted (27) is S-57 3.1
 * Supplement 3's.
 */
const RESTRICTIONS: Readonly<Record<number, [string, number | undefined]>> = {
  1: ["speed limit", 27],
  2: ["no wake", 13],
  3: ["windsurfing prohibited", undefined],
  4: ["personal watercraft prohibited", undefined],
  5: ["motor-powered vessels prohibited", 8],
  6: ["anchoring prohibited", 1],
  7: ["parking prohibited", undefined],
  12: ["water skiing prohibited", undefined],
  13: ["engine power limited", undefined]
};
const SPEED_LIMIT = 1;
const KNOTS_PER_KMH = 1 / 1.852;
const PERIOD = /(\d{1,2})\.(\d{1,2})\.?\s*[-–]\s*(\d{1,2})\.(\d{1,2})\./;

// ------------------------------------------------------------------ register

interface Fairway {
  name?: string;
  nameSv?: string;
  cls?: number;
}

/** The fairways by number (jnro): names and class. */
export function register(features: readonly FtiaFeature[]): Map<string, Fairway> {
  const out = new Map<string, Fairway>();
  for (const f of features) {
    const p = propsOf(f);
    if (p.jnro === null || p.jnro === undefined) {
      continue;
    }
    const cls = p.vaylaluokkakoodi;
    out.set(String(p.jnro).trim(), {
      ...(text(p.nimifi) !== "" && { name: text(p.nimifi) }),
      ...(text(p.nimisv) !== "" && { nameSv: text(p.nimisv) }),
      ...(typeof cls === "number" && Number.isInteger(cls) && { cls })
    });
  }
  return out;
}

const fairwaysOf = (p: Record<string, unknown>, fairways: Map<string, Fairway>): Fairway[] =>
  splitList(p.jnro).flatMap((j) => {
    const f = fairways.get(j);
    return f ? [f] : [];
  });

function names(p: Record<string, unknown>, found: readonly Fairway[]): Record<string, string> {
  let fi = found.flatMap((f) => (f.name ? [f.name] : []));
  const sv = found.flatMap((f) => (f.nameSv ? [f.nameSv] : []));
  if (fi.length === 0) {
    const m = FAIRWAY_NAME.exec(text(p.vaylan_nimi));
    fi = m?.[1] && m[1].trim() !== "" ? [m[1].trim()] : [];
  }
  const out: Record<string, string> = {};
  if (fi.length > 0) {
    out.OBJNAM = unique(fi).join(" / ");
  }
  const same = sv.length === fi.length && sv.every((s, i) => s === fi[i]);
  if (sv.length > 0 && !same) {
    out.NOBJNM = unique(sv).join(" / ");
  }
  return out;
}

// ------------------------------------------------------------------ lines

const referenceOf = (p: Record<string, unknown>): string | undefined =>
  text(p.vertaustaso).toUpperCase() || undefined;

function lineInform(
  p: Record<string, unknown>,
  classes: readonly number[],
  draught: number | undefined,
  swept: number | undefined,
  reference: string | undefined
): string {
  let out = "Fairway navigation line";
  if (classes.length > 0) {
    out += " of a " + classes.map((c) => `${CLASSES[c] as string} (VL${c})`).join(" and ");
  }
  if (p.tyyppikoodi === MANDATORY_CURVE) {
    out += ", a mandatory curve";
  }
  if (draught !== undefined) {
    out += `, laid out for ${tidy(draught)} m draught`;
  }
  if (swept !== undefined && reference) {
    return `${out}, swept to ${tidy(swept)} m below ${reference}`;
  }
  if (swept !== undefined) {
    return `${out}, swept to ${tidy(swept)} m`;
  }
  return `${out}, not swept`;
}

function leadingLineIds(leading: readonly FtiaFeature[]): Set<string> {
  const ids = new Set<string>();
  for (const f of leading) {
    for (const m of String(propsOf(f).navigointilinjaid ?? "").matchAll(LINE_ID)) {
      ids.add(m[1] as string);
    }
  }
  return ids;
}

const bearing = (v: unknown): number | undefined => {
  const n = num(v);
  if (n === undefined) {
    return undefined;
  }
  const r = halfUp(n, 1) % 360;
  return r < 0 ? r + 360 : r;
};

/**
 * A navigation line as RECTRC: the two-way track the fairway is laid out along, DRVAL1 the depth
 * it is swept to, DRAUGHT (not S-57) the draught it is laid out for, FAIRWAY_CLASS (not S-57) the
 * FTIA classes of its fairways, on fixed marks (CATTRK 1) where a leading line runs along it. The
 * FTIA writes 0 where a line states no design draught.
 */
function navigationLine(
  f: FtiaFeature & { geometry: FtiaGeometry },
  fairways: Map<string, Fairway>,
  onMarks: ReadonlySet<string>
): FtiaObject {
  const p = propsOf(f);
  const found = fairwaysOf(p, fairways);
  const classes = [
    ...new Set(found.flatMap((x) => (x.cls !== undefined && CLASSES[x.cls] ? [x.cls] : [])))
  ].sort((x, y) => x - y);
  const draught = positive(p.mitoitussyvays);
  const swept = positive(p.haraussyvyys);
  const orient = bearing(p.tosisuunta);
  const ident = idOf(p.navigointilinjaid);
  return {
    class: "RECTRC",
    id: `ftia-line.${ident}`,
    geometry: flatGeometry(f.geometry),
    properties: {
      CATTRK: onMarks.has(ident) ? ON_FIXED_MARKS : NOT_ON_FIXED_MARKS,
      TRAFIC: TWO_WAY,
      ...names(p, found),
      ...(orient !== undefined && { ORIENT: orient }),
      ...(swept !== undefined && { DRVAL1: tidy(swept) }),
      ...(draught !== undefined && { DRAUGHT: tidy(draught) }),
      ...(classes.length > 0 && { FAIRWAY_CLASS: classes.join(",") }),
      INFORM: lineInform(p, classes, draught, swept, referenceOf(p))
    }
  };
}

/** A leading line as NAVLNE, its ORIENT the bearing towards its marks. */
function leadingLine(
  f: FtiaFeature & { geometry: FtiaGeometry },
  fairways: Map<string, Fairway>
): FtiaObject {
  const p = propsOf(f);
  const orient = bearing(p.suunta);
  return {
    class: "NAVLNE",
    id: `ftia-leading.${idOf(p.taululinjaid)}`,
    geometry: flatGeometry(f.geometry),
    properties: {
      CATNAV: LEADING_LINE,
      ...names(p, fairwaysOf(p, fairways)),
      ...(orient !== undefined && { ORIENT: orient }),
      INFORM: "Leading line"
    }
  };
}

const withLine = (f: FtiaFeature): f is FtiaFeature & { geometry: FtiaGeometry } =>
  isLine(f.geometry);

/** RECTRC per navigation line, NAVLNE per leading line. */
export function lineObjects(
  lines: readonly FtiaFeature[],
  leading: readonly FtiaFeature[],
  fairways: Map<string, Fairway>
): FtiaObject[] {
  const onMarks = leadingLineIds(leading);
  return [
    ...lines.filter(withLine).map((f) => navigationLine(f, fairways, onMarks)),
    ...leading.filter(withLine).map((f) => leadingLine(f, fairways))
  ];
}

// ------------------------------------------------------------------ restrictions

function period(note: string): Record<string, string> {
  const m = PERIOD.exec(note);
  if (!m) {
    return {};
  }
  const [d1, m1, d2, m2] = m.slice(1, 5).map(Number) as [number, number, number, number];
  if (!(m1 >= 1 && m1 <= 12 && m2 >= 1 && m2 <= 12 && d1 >= 1 && d1 <= 31 && d2 >= 1 && d2 <= 31)) {
    return {};
  }
  const two = (n: number): string => String(n).padStart(2, "0");
  return { PERSTA: `--${two(m1)}${two(d1)}`, PEREND: `--${two(m2)}${two(d2)}` };
}

function day(v: unknown): string | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ""));
  return m ? `${m[1]}${m[2]}${m[3]}` : undefined;
}

/**
 * RESARE per restriction area: RESTRN for the restrictions S-57 names, every restriction said in
 * INFORM, the decision's own words in NINFOM.
 */
export function restrictionObjects(restrictions: readonly FtiaFeature[]): FtiaObject[] {
  const out: FtiaObject[] = [];
  for (const f of restrictions) {
    const p = propsOf(f);
    if (!isArea(f.geometry)) {
      continue;
    }
    const codes = [
      ...new Set(
        (String(p.rajoitustyypit ?? "").match(/\d+/g) ?? [])
          .map(Number)
          .filter((c) => RESTRICTIONS[c])
      )
    ].sort((a, b) => a - b);
    const said = codes.map((code) => {
      const limit = positive(p.suuruus);
      return code === SPEED_LIMIT && limit !== undefined
        ? `speed limit ${tidy(limit)} km/h (${tidy(halfUp(limit * KNOTS_PER_KMH, 1))} kn)`
        : (RESTRICTIONS[code] as [string, number | undefined])[0];
    });
    const attrs: Record<string, unknown> = {};
    const restrn = [
      ...new Set(
        codes.flatMap((c) =>
          RESTRICTIONS[c]?.[1] === undefined ? [] : [RESTRICTIONS[c]?.[1] as number]
        )
      )
    ].sort((a, b) => a - b);
    if (restrn.length > 0) {
      attrs.RESTRN = restrn.join(",");
    }
    const note = text(p.lisatieto);
    Object.assign(attrs, period(note));
    const start = day(p.alkupaivamaara);
    const end = day(p.loppupaivamaara);
    if (start) {
      attrs.DATSTA = start;
    }
    if (end) {
      attrs.DATEND = end;
    }
    const inform = said.length > 0 ? said.join("; ") : "restricted area";
    attrs.INFORM = inform.charAt(0).toUpperCase() + inform.slice(1);
    const national = [text(p.rajoitustyyppi), note].filter((x) => x !== "").join(". ");
    if (national) {
      attrs.NINFOM = national;
    }
    out.push({
      class: "RESARE",
      id: `ftia-restriction.${idOf(p.id)}`,
      geometry: flatGeometry(f.geometry),
      properties: attrs
    });
  }
  return out;
}

/** The objects of the layers: lines, leading lines, restrictions and clearances, in that order. */
export function contractObjects(layers: FtiaLayers): FtiaObject[] {
  const fairways = register(layers.register ?? []);
  return [
    ...lineObjects(layers.lines ?? [], layers.leading ?? [], fairways),
    ...restrictionObjects(layers.restrictions ?? []),
    ...clearanceObjects(
      layers.signs ?? [],
      layers.bridges ?? [],
      layers.opening ?? [],
      layers.lines ?? []
    )
  ];
}
