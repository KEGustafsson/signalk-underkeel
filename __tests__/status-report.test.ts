import type { ApiProvider } from "../src/api/routes";
import { registerRoutes } from "../src/api/routes";
import type { WfsService } from "../src/wfs-service";
import { RequestThread } from "../src/request-thread";
import { statusReport } from "../src/status-report";
import { fakeRouter } from "./helpers/plugin-harness";

/** `GET /status` is read-only: the server's directories stay off the wire. */

const stopped = {
  state: "off" as const,
  reason: "plugin stopped",
  since: new Date(0).toISOString()
};

describe("status report request thread", () => {
  test("its state is reported, and off without one", () => {
    const report = (thread?: RequestThread) =>
      (
        statusReport({ load: undefined, monitor: undefined, thread, stopped, now: 0 }) as {
          requestThread: string;
        }
      ).requestThread;
    expect(report()).toBe("off");
    const none = new RequestThread(() => undefined);
    expect(report(none)).toBe("idle");
    none.stop();
    expect(report(none)).toBe("off");
  });
});

describe("status report index", () => {
  const reason = (cells: object[], why?: string) =>
    (
      statusReport({
        load: {
          index: { catalogue: { cells }, pyramid: { count: 1 }, hazards: { size: 0 } } as never,
          indexDir: "/x",
          built: true,
          reason: why
        },
        monitor: undefined,
        stopped,
        now: 0
      }) as { index: { reason?: string } }
    ).index.reason;

  test("an overlay passed over is named beside what else there is to say of the index", () => {
    const cells = [{ name: "US5DETHE" }, { name: "3UABUOYS", overlay: true }];
    const note = "passed over 3UABUOYS: an overlay that charts no depths, dangers or bridges";
    expect(reason(cells.slice(0, 1))).toBeUndefined();
    expect(reason(cells)).toBe(note);
    expect(reason(cells, "rebuilt the index: its cells changed")).toBe(
      `rebuilt the index: its cells changed; ${note}`
    );
  });
});

describe("status report paths", () => {
  test("the index directory and the full paths in reasons are not reported", () => {
    const wfs = {
      status: () => ({
        notice: "n",
        busy: false,
        lastError: "EPERM: open 'C:\\srv\\sk\\wfs\\box.json'"
      })
    } as unknown as WfsService;
    const body = JSON.stringify(
      statusReport({
        load: {
          indexDir: "/srv/signalk/.signalk/plugin-config-data/signalk-underkeel/index",
          built: false,
          reason: "no cells in /srv/signalk/charts"
        },
        monitor: undefined,
        wfs,
        stopped,
        now: 0
      })
    );
    expect(body).not.toMatch(/srv|box\.json|charts/);
    expect(body).toContain("no cells in <path>");
    expect(body).toContain("EPERM: open '<path>'");
  });

  test("a replaced setting or a zone error naming a file is reported without the path", () => {
    const numeric = "vessel.margin 12 is out of range (0–10): 10 used";
    const report = statusReport({
      load: undefined,
      monitor: undefined,
      replaced: [
        numeric,
        'vessel.draft "/srv/captain/private/draft.json" is not a number: left unset'
      ],
      zoneErrors: [
        "silent area home: ENOENT: no such file or directory, open '/srv/sk/regions/home'"
      ],
      stopped,
      now: 0
    }) as { settings: { replaced: string[] }; mooringZones: { errors: string[] } };
    expect(report.settings.replaced).toEqual([
      numeric,
      'vessel.draft "<path>" is not a number: left unset'
    ]);
    expect(report.mooringZones.errors).toEqual([
      "silent area home: ENOENT: no such file or directory, open '<path>'"
    ]);
  });

  test("a failed index load reads the same in the status as in the 503 for it", async () => {
    const reason = "chart index failed: ENOENT: no such file or directory, scandir '/srv/usb/ENC'";
    const report = statusReport({
      load: { indexDir: "/srv/index", built: false, reason },
      monitor: undefined,
      stopped,
      now: 0
    }) as { index: { reason: string } };
    const api = {
      query: () => Promise.resolve({ status: 503, body: { errors: [reason] } })
    } as unknown as ApiProvider;
    const { router, post } = fakeRouter();
    registerRoutes(router as never, api);
    const reply = await post("/v1/query", {});
    expect(report.index.reason).toBe("chart index failed (see the server log)");
    expect(reply).toEqual({ code: 503, body: { errors: [report.index.reason] } });
  });
});
