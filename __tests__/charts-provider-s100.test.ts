import fs from "fs";
import os from "os";
import path from "path";
import type { ChartsProviderS100Api } from "../src/charts-provider-s100";
import {
  chartsProviderS100,
  s101Cells,
  S100_PROPERTY,
  watchChartsProviderS100,
  watchS101Cells,
  withS101Cells
} from "../src/charts-provider-s100";
import { parseConfig } from "../src/config";
import { fakeClock } from "./helpers/plugin-harness";

/**
 * The S-101 cells signalk-charts-provider-simple serves, read through its `chartsProviderS100`
 * PropertyValue: which cells are read, and the restart once they change.
 */

const ENC = "/data/charts/enc/101FR00ABCDEF/101FR00ABCDEF.000";
const ODC = "/data/charts/odc_S-100/101ODCXZ12-1-2.000";

function offer(cells: () => string[][]): ChartsProviderS100Api & { tell: () => void } {
  const listeners = new Set<() => void>();
  return {
    apiVersion: 1,
    charts: () => [
      { product: "S-101", cells: cells().map((paths) => ({ paths })) },
      { product: "S-102" }
    ],
    onChange: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    tell: () => listeners.forEach((l) => l())
  };
}

/** A server's PropertyValues: each listener gets the whole history. */
function propertyValues() {
  const values: ({ value: unknown } | undefined)[] = [undefined];
  const listeners = new Set<(h: ({ value: unknown } | undefined)[]) => void>();
  return {
    app: {
      onPropertyValues: (name: string, cb: (h: ({ value: unknown } | undefined)[]) => void) => {
        expect(name).toBe(S100_PROPERTY);
        listeners.add(cb);
        cb([...values]);
        return () => listeners.delete(cb);
      }
    },
    emit(value: unknown) {
      values.push({ value });
      listeners.forEach((cb) => cb([...values]));
    }
  };
}

describe("s101Cells", () => {
  it("gives every copy of a cell once, for the newest to be read", () => {
    const copy = "/data/charts/enc2/101FR00ABCDEF/101FR00ABCDEF.000";
    expect(
      s101Cells(
        false,
        offer(() => [[ENC], [copy], [ENC]])
      )
    ).toEqual([ENC, copy].sort());
  });

  it("reads each S-101 base cell once, Open Data Charts cells only when asked", () => {
    const api = offer(() => [
      [ENC, ENC.replace(".000", ".001")],
      [ODC],
      [ODC],
      ["/x/US5AA11M.000"]
    ]);
    expect(s101Cells(false, api)).toEqual([ENC]);
    expect(s101Cells(true, api)).toEqual([ODC, ENC].sort());
  });

  it("reads none from an offer of another version or one that throws", () => {
    expect(s101Cells(true, { ...offer(() => [[ENC]]), apiVersion: 2 })).toEqual([]);
    expect(
      s101Cells(true, {
        ...offer(() => []),
        charts: () => {
          throw new Error("stopped");
        }
      })
    ).toEqual([]);
  });

  it("are read only while Charts Provider's ENC is the chart source", () => {
    const api = offer(() => [[ENC], [ODC]]);
    const cfg = parseConfig({});
    expect(withS101Cells(cfg, api).s101Cells).toBeUndefined();
    const shared = { ...cfg, chartsProviderEnc: "*" };
    expect(withS101Cells(shared, api).s101Cells).toEqual([ENC]);
    const odcOn = {
      ...shared,
      openDataCharts: parseConfig({ openDataCharts: { enabled: true } }).openDataCharts
    };
    expect(withS101Cells(odcOn, api).s101Cells).toEqual([ODC, ENC].sort());
  });
});

describe("watchS101Cells", () => {
  it("restarts once the cells differ from those at start, after the changes settle", () => {
    const pv = propertyValues();
    const stopFollowing = watchChartsProviderS100(pv.app);
    let cells = [[ENC]];
    const api = offer(() => cells);
    pv.emit(api);
    expect(chartsProviderS100()).toBe(api);
    const clock = fakeClock(0);
    let restarts = 0;
    const stop = watchS101Cells([ENC], false, clock, () => restarts++, 5_000);
    api.tell();
    clock.advance(6_000);
    expect(restarts).toBe(0);
    cells = [[ENC], ["/c/101FR00OTHER1.000"]];
    api.tell();
    clock.advance(2_000);
    expect(restarts).toBe(0);
    clock.advance(4_000);
    expect(restarts).toBe(1);
    api.tell();
    clock.advance(10_000);
    expect(restarts).toBe(1);
    stop();
    stopFollowing();
  });

  it("restarts once a cell is written again at the same path", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "uk-s100-"));
    const file = path.join(dir, "101FR00ABCDEF.000");
    fs.writeFileSync(file, "edition 1");
    const pv = propertyValues();
    const stopFollowing = watchChartsProviderS100(pv.app);
    const api = offer(() => [[file]]);
    pv.emit(api);
    const clock = fakeClock(0);
    let restarts = 0;
    const stop = watchS101Cells([file], false, clock, () => restarts++, 5_000);
    fs.writeFileSync(file, "edition 2, longer");
    api.tell();
    clock.advance(6_000);
    expect(restarts).toBe(1);
    stop();
    stopFollowing();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restarts when an offer with other cells appears after the start", () => {
    const pv = propertyValues();
    const stopFollowing = watchChartsProviderS100(pv.app);
    const clock = fakeClock(0);
    let restarts = 0;
    const stop = watchS101Cells([], false, clock, () => restarts++, 5_000);
    clock.advance(6_000);
    expect(restarts).toBe(0);
    pv.emit(offer(() => [[ENC]]));
    clock.advance(6_000);
    expect(restarts).toBe(1);
    stop();
    stopFollowing();
    expect(chartsProviderS100()).toBeUndefined();
  });
});
