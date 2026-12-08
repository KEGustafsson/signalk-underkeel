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

// "up" answers normal, "unknown" answers with the engine unknown, "down" answers 503 after 50 ms.
let plugin = "up";
globalThis.fetch = async () => {
  if (plugin === "down") {
    await wait(50);
    return { ok: false, status: 503, json: async () => ({}) };
  }
  const state = plugin === "up" ? "normal" : "unknown";
  return { ok: true, status: 200, json: async () => ({ engine: { state } }) };
};

let notice = "Under-keel clearance normal";
let changed = () => undefined;
globalThis.__client = {
  hasCapability: () => false,
  call: async () => undefined,
  subscribe: async (_events, f) => {
    changed = () => f("state.changed", { scope: "extension", keys: ["ukcNotice"] });
  },
  state: {
    get: async () => ({ ukcNotice: { message: notice, state: "normal" } })
  }
};

const out = {};
await import(new URL("./panel.js", import.meta.url).href);
await wait(20);
out.up = document.getElementById("message").textContent;
const message = () => document.getElementById("message").textContent;
const chip = () => document.getElementById("state").dataset.state;
// The plugin stops answering; the panel polls again when shown.
plugin = "down";
listeners.forEach((f) => f());
await wait(80);
out.down = [message(), chip()];
// A notification while the status read is still out: the notice read answers first.
changed();
await wait(20);
out.noticeWhileDown = [message(), chip()];
await wait(60);
// The plugin answers, with the engine unknown.
plugin = "unknown";
listeners.forEach((f) => f());
await wait(20);
out.unknown = [message(), chip()];
changed();
await wait(20);
out.noticeWhileUnknown = [message(), chip()];
plugin = "up";
listeners.forEach((f) => f());
await wait(20);
out.back = [message(), chip()];
notice = "Under-keel warning";
changed();
await wait(20);
out.refreshed = [message(), chip()];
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
      down: ["", "unknown"],
      noticeWhileDown: ["", "unknown"],
      unknown: ["", "unknown"],
      noticeWhileUnknown: ["", "unknown"],
      back: ["Under-keel clearance normal", "normal"],
      refreshed: ["Under-keel warning", "normal"]
    });
  });
});
