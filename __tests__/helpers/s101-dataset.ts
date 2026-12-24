import type { AttrNode, Feature, InfoAssoc, S101Dataset, SpatialRef } from "@dirkwa/s-100/s101";
import { RCNM } from "@dirkwa/s-100/s101";

/** A small S-101 dataset built in memory, as `readS101` gives one. */

export interface Attrs {
  [code: string]: string | Attrs | (string | Attrs)[];
}

/** `{ a: "1", b: { c: "2" } }` as the attribute tree `readS101` reads. */
export function attrs(a: Attrs): AttrNode[] {
  return Object.entries(a).flatMap(([code, v]) =>
    (Array.isArray(v) ? v : [v]).map((one) =>
      typeof one === "string"
        ? { code, value: one, children: [] }
        : { code, value: "", children: attrs(one) }
    )
  );
}

export class DatasetBuilder {
  readonly ds: S101Dataset;
  private next = 1;

  constructor(name: string = "101AA00TEST0001", edition: string = "1.0") {
    this.ds = {
      name: `${name}.000`,
      edition,
      updates: 0,
      cancelled: false,
      cmfx: 10_000_000,
      cmfy: 10_000_000,
      cmfz: 100,
      features: new Map(),
      information: new Map(),
      points: new Map(),
      multipoints: new Map(),
      curves: new Map(),
      composites: new Map(),
      surfaces: new Map()
    };
  }

  private id(): number {
    return this.next++;
  }

  info(code: string, a: Attrs): InfoAssoc {
    const id = this.id();
    this.ds.information.set(id, { id, code, attrs: attrs(a), inas: [] });
    return { rrnm: RCNM.information, rrid: id, association: "", role: "" };
  }

  point(x: number, y: number, inas: InfoAssoc[] = []): SpatialRef {
    const id = this.id();
    this.ds.points.set(id, { x, y, inas });
    return { rrnm: RCNM.point, rrid: id, ornt: 1 };
  }

  soundings(pts: [number, number, number][]): SpatialRef {
    const id = this.id();
    this.ds.multipoints.set(id, { pts: pts.flat(), inas: [] });
    return { rrnm: RCNM.multipoint, rrid: id, ornt: 1 };
  }

  curve(coords: [number, number][], inas: InfoAssoc[] = []): SpatialRef {
    const id = this.id();
    this.ds.curves.set(id, { coords: coords.flat(), inas });
    return { rrnm: RCNM.curve, rrid: id, ornt: 1 };
  }

  /** A composite curve of the curves `refs`, end to end. */
  composite(refs: SpatialRef[], inas: InfoAssoc[] = []): SpatialRef {
    const id = this.id();
    this.ds.composites.set(id, { refs, inas });
    return { rrnm: RCNM.composite, rrid: id, ornt: 1 };
  }

  /** A surface of one closed ring and its holes. */
  surface(
    outer: [number, number][],
    holes: [number, number][][] = [],
    inas: InfoAssoc[] = []
  ): SpatialRef {
    const id = this.id();
    const ring = (r: [number, number][], usag: number): SpatialRef => ({
      ...this.curve([...r, r[0] as [number, number]]),
      usag
    });
    this.ds.surfaces.set(id, {
      refs: [ring(outer, 1), ...holes.map((h) => ring(h, 2))],
      inas
    });
    return { rrnm: RCNM.surface, rrid: id, ornt: 1 };
  }

  feature(code: string, a: Attrs, spas: SpatialRef[]): Feature {
    const id = this.id();
    const f: Feature = { id, code, attrs: attrs(a), inas: [], spas, fasc: [], masks: [] };
    this.ds.features.set(id, f);
    return f;
  }

  /** Data coverage, sounding and vertical datum over `box`. */
  meta(
    box: [number, number, number, number],
    scale: string = "22000",
    datum: string = "23"
  ): DatasetBuilder {
    const [w, s, e, n] = box;
    const ring: [number, number][] = [
      [w, s],
      [e, s],
      [e, n],
      [w, n]
    ];
    this.feature(
      "DataCoverage",
      { maximumDisplayScale: "4000", optimumDisplayScale: scale, minimumDisplayScale: "90000" },
      [this.surface(ring)]
    );
    this.feature("SoundingDatum", { verticalDatum: datum }, [this.surface(ring)]);
    this.feature("VerticalDatumOfData", { verticalDatum: datum }, [this.surface(ring)]);
    return this;
  }
}

export const square = (x: number, y: number, size: number): [number, number][] => [
  [x, y],
  [x + size, y],
  [x + size, y + size],
  [x, y + size]
];
