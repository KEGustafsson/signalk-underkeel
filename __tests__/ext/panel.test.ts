import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

/**
 * The details panel (public/panel.js) run in a child Node process, as the runtime is
 * (`runtime.test.ts`): the driver fakes the host client, document and fetch, runs one
 * scenario and prints the panel's message after each step as JSON.
 */

const PUBLIC = path.resolve(__dirname, "..", "..", "public");

const DRIVER = String.raw`
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const [, , shared] = process.argv;
globalThis.UKC = require(shared);
globalThis.UKC_THEME = { followHost: async () => undefined };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const elements = new Map();
const element = () => ({
  textContent: "",
  dataset: {},
  hidden: false,
  addEventListener: () => undefined,
  replaceChildren: () => undefined
});
const listeners = [];
globalThis.document = {
  hidden: false,
  getElementById: (id) => (elements.has(id) ? elements.get(id) : elements.set(id, element()).get(id)),
  addEventListener: (_t, f) => listeners.push(f)
};
globalThis.location = { assign: () => undefined };
globalThis.setInterval = () => 0;

let up = true;
globalThis.fetch = async () =>
  up
    ? { ok: true, status: 200, json: async () => ({ engine: { state: "normal" } }) }
    : { ok: false, status: 503, json: async () => ({}) };

globalThis.__client = {
  hasCapability: () => false,
  call: async () => undefined,
  subscribe: async () => undefined,
  state: {
    get: async () => ({ ukcNotice: { message: "Under-keel clearance normal", state: "normal" } })
  }
};

const out = {};
await import(new URL("./panel.js", import.meta.url).href);
await wait(20);
out.up = document.getElementById("message").textContent;
// The plugin stops answering; the panel polls again when shown.
up = false;
listeners.forEach((f) => f());
await wait(20);
out.down = document.getElementById("message").textContent;
out.chip = document.getElementById("state").dataset.state;
up = true;
listeners.forEach((f) => f());
await wait(20);
out.back = document.getElementById("message").textContent;
console.log(JSON.stringify(out));
process.exit(0);
`;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-panel-"));
  fs.copyFileSync(path.join(PUBLIC, "panel.js"), path.join(dir, "panel.js"));
  fs.mkdirSync(path.join(dir, "vendor", "plotterext-bus"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "vendor", "plotterext-bus", "extension.js"),
    "export const connectExtension = async () => globalThis.__client;\n"
  );
  fs.writeFileSync(path.join(dir, "driver.mjs"), DRIVER);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("details panel", () => {
  test("the notification's message is shown beside a current status, never beside unknown", () => {
    const stdout = execFileSync(
      process.execPath,
      [path.join(dir, "driver.mjs"), path.join(PUBLIC, "ukc-shared.js")],
      { cwd: dir, timeout: 20000, encoding: "utf8" }
    );
    expect(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({
      up: "Under-keel clearance normal",
      down: "",
      chip: "unknown",
      back: "Under-keel clearance normal"
    });
  });
});
