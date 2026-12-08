import fs from "fs";
import path from "path";
import M = require("../../public/setup-model.js");
import { WARNING_PRESETS } from "../../src/config-presets";

/** The setup panel's logic: its edits as a patch, the drawing scale and the style in words. */

describe("setup edits", () => {
  const saved = { vessel: { draft: 2, margin: 0.3 }, warningStyle: "balanced" };

  test("a changed value goes into the patch, an unchanged one stays out", () => {
    let p = M.setEdit({}, saved, "vessel.draft", 2.2);
    expect(p).toEqual({ vessel: { draft: 2.2 } });
    p = M.setEdit(p, saved, "vessel.draft", 2);
    expect(p).toEqual({});
    expect(M.setEdit({}, saved, "warningStyle", "balanced")).toEqual({});
  });

  // An emptied draft must reach the server as a removal, so Signal K's draft applies again.
  test("emptying a saved field removes it; emptying an unsaved one sends nothing", () => {
    expect(M.setEdit({}, saved, "vessel.draft", undefined)).toEqual({ vessel: { draft: null } });
    expect(M.setEdit({}, saved, "vessel.keel", "")).toEqual({});
    expect(M.current(saved, { vessel: { draft: null } }, "vessel.draft")).toBeUndefined();
    expect(M.current(saved, {}, "vessel.margin")).toBe(0.3);
  });

  test("leaves the patch it was given unchanged", () => {
    const p = { vessel: { margin: 0.2 } };
    M.setEdit(p, saved, "vessel.margin", 0.5);
    expect(p).toEqual({ vessel: { margin: 0.2 } });
  });

  // The panel keeps its edits after a save until the settings read back hold them.
  test("what the read-back settings do not hold stays in the patch", () => {
    const patch = { vessel: { draft: 2.2, margin: null }, warningStyle: "early" };
    expect(M.unsaved(patch, { vessel: { draft: 2.2 }, warningStyle: "early" })).toEqual({});
    expect(M.unsaved(patch, saved)).toEqual({
      vessel: { draft: 2.2, margin: null },
      warningStyle: "early"
    });
    expect(M.unsaved(patch, { vessel: { draft: 2.2, margin: 0.3 } })).toEqual({
      vessel: { margin: null },
      warningStyle: "early"
    });
    expect(patch).toEqual({ vessel: { draft: 2.2, margin: null }, warningStyle: "early" });
  });

  test("typed metres take a comma or a point; anything else is no number", () => {
    expect([M.metres("2,15"), M.metres(" 1.8 "), M.metres(""), M.metres("deep")]).toEqual([
      2.15,
      1.8,
      undefined,
      undefined
    ]);
  });

  test("typed text that is not a number is refused and changes nothing; only an empty field clears", () => {
    expect(["-0.6", "\u22120.6", "+1", ".5", "2,", "1.25"].map((t) => M.typedMetres(t))).toEqual(
      [-0.6, -0.6, 1, 0.5, 2, 1.25].map((value) => ({ ok: true, value }))
    );
    expect(M.typedMetres("  ")).toEqual({ ok: true, value: undefined });
    for (const t of ["2.3 m", "0.8m", "0x10", "1e2", "--1", "1.2.3", "Infinity", "deep"]) {
      expect([t, M.typedMetres(t)]).toEqual([
        t,
        { ok: false, error: expect.stringContaining("is not a number of metres") }
      ]);
      // Never a deletion: a refused value is not an edit, and the saved draft stays.
      expect(M.metres(t)).toBeUndefined();
    }
  });

  test("a decimal too large for a number is refused, and a number not finite deletes nothing", () => {
    const nines = "9".repeat(309);
    expect(Number(nines)).toBe(Infinity);
    expect(M.typedMetres(nines)).toEqual({
      ok: false,
      error: expect.stringContaining("is not a number of metres")
    });
    const edited = { vessel: { margin: 0.5 } };
    for (const v of [Infinity, -Infinity, NaN]) {
      expect([v, M.setEdit({}, saved, "vessel.draft", v)]).toEqual([v, {}]);
      expect([v, M.setEdit(edited, saved, "vessel.margin", v)]).toEqual([v, edited]);
    }
  });

  test("a value the page writes into a field clears the refusal shown on it", () => {
    const attrs: Record<string, string> = { "aria-invalid": "true" };
    const input = { value: "deep", setAttribute: (k: string, v: string) => (attrs[k] = v) };
    M.showValue(input, 2.15);
    expect([input.value, attrs["aria-invalid"]]).toEqual(["2.15", "false"]);
    M.showValue(input, undefined);
    expect(input.value).toBe("");
  });

  test("the page writes a field's value only through showValue", () => {
    const page = fs.readFileSync(path.join(__dirname, "..", "..", "public", "setup.js"), "utf8");
    // A value set without it would keep aria-invalid from a refused entry.
    expect(page).not.toMatch(/\.value\s*=[^=]/);
    expect(page).toMatch(/M\.showValue\(/);
  });

  test("the page edits a typed number only through typedMetres, which refuses text", () => {
    const page = fs.readFileSync(path.join(__dirname, "..", "..", "public", "setup.js"), "utf8");
    // M.metres reads refused text as no value, and an edit of no value clears the setting.
    expect(page).not.toMatch(/M\.metres\(/);
    expect(page).toMatch(/M\.typedMetres\(/);
  });

  test("a drag moves in 5 cm steps and never below the floor", () => {
    expect([M.snap(1.234), M.snap(-0.4), M.snap(0.02, 0.1)]).toEqual([1.25, 0, 0.1]);
  });

  test("the drawing fits draft, margin and room below in the given height", () => {
    expect(M.boatScale(2, 0.5, 140)).toBeCloseTo(140 / 2.8, 9);
    expect(M.boatScale(0, 0, 140)).toBe(140);
  });
});

describe("warning style in words", () => {
  test("balanced at 6 kn warns about 370 m before shoal water", () => {
    expect(M.styleLines(WARNING_PRESETS.balanced, 6)).toEqual({
      alert: "1 % chance of touching",
      warn: "5 % chance, within 2 min",
      alarm: "20 % chance within 60 s, or aground in 30 s",
      ahead: "Looks 0.3 NM ahead. At 6 kn it warns about 370 m before shoal water."
    });
    expect(M.styleLines(WARNING_PRESETS.early, 6).alert).toBe("0.5 % chance of touching");
  });
});

describe("save outcome", () => {
  test.each([
    [202, null, true, /^Sent\. The plugin saves the settings and restarts/],
    [401, null, false, /administrator/],
    [403, null, false, /administrator/],
    [400, { errors: ["vessel.draft must be a number"] }, false, /Not saved: vessel\.draft/],
    [500, null, false, /HTTP 500/]
  ])("HTTP %s", (status, body, ok, text) => {
    const m = M.saveMessage(status as number, body);
    expect(m.ok).toBe(ok);
    expect(m.text).toMatch(text as RegExp);
  });
});
