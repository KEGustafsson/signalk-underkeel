/**
 * On a Node that cannot load `@dirkwa/s-100` (an ES module, loaded by `require()` from 22.12
 * on), S-101 cells are no cells, so S-57 cells are read as before.
 */

it("leaves S-101 cells out where the S-101 reader cannot load", () => {
  jest.isolateModules(() => {
    jest.doMock("@dirkwa/s-100/s101", () => {
      throw Object.assign(new Error("require() of ES Module"), { code: "ERR_REQUIRE_ESM" });
    });
    const { isCellFile } = jest.requireActual<typeof import("../../src/ingest/cell-source")>(
      "../../src/ingest/cell-source"
    );
    expect(isCellFile("/c/101FR00ABCDEF/101FR00ABCDEF.000")).toBe(false);
    expect(isCellFile("/c/US5AA11M/US5AA11M.000")).toBe(true);
  });
});
