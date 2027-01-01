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
  addEventListener(_type, click) {
    this.click = click;
  },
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
let offer = false;
/** The berth marked where the boat lies. */
let marked = null;
/** What marking it answers. */
let berthStatus = 201;
/** Runs while the plugin works on it. */
let meanwhile = async () => undefined;
globalThis.fetch = async (_url, init) => {
  if (init.method === "POST") {
    await meanwhile();
    return { status: berthStatus, json: async () => ({ id: "b1", name: "Berth 2026-12-30" }) };
  }
  if (init.method === "DELETE") {
    return { status: 200, json: async () => ({ name: marked }) };
  }
  if (plugin === "down") {
    await wait(50);
    return { ok: false, status: 503, json: async () => ({}) };
  }
  const state = plugin === "up" ? "normal" : "unknown";
  return { ok: true, status: 200, json: async () => ({ engine: { state }, mooringZones: { offer, berth: marked } }) };
};

let notice = "Under-keel clearance normal";
let changed = () => undefined;
/** What the host can do, and what the panel asked of it. */
let host = [];
let asked = [];
let answer = async () => ({});
globalThis.__client = {
  hasCapability: (c) => host.includes(c),
  call: (method, params) => {
    asked.push([method, params]);
    return answer();
  },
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
const berth = document.getElementById("berth");
const button = () => [berth.hidden ? "hidden" : "offered", document.getElementById("berth-note").textContent];
out.notOffered = button();
offer = true;
listeners.forEach((f) => f());
await wait(20);
out.offered = button();
berthStatus = 401;
await berth.click();
out.loggedOut = button();
// A status that comes in meanwhile takes the offer back, and a refusal does not renew it.
meanwhile = async () => {
  offer = false;
  listeners.forEach((f) => f());
  await wait(20);
};
await berth.click();
out.takenBack = button()[0];
meanwhile = async () => undefined;
offer = true;
listeners.forEach((f) => f());
await wait(20);
// No answer: whether it was marked is not known.
const answers = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (init.method === "POST") {
    throw new Error("timeout");
  }
  return answers(url, init);
};
console.warn = () => undefined;
await berth.click();
out.unanswered = button();
globalThis.fetch = answers;
host = ["resources.display"];
berthStatus = 409;
await berth.click();
out.refusedShows = [...asked];
berthStatus = 201;
await berth.click();
out.marked = button();
out.shown = [...asked];
// A host that fails to show the area, and one that cannot: the berth is marked all the same.
answer = async () => {
  throw new Error("resources.typeNotSupported");
};
await berth.click();
await wait(20);
out.notShown = button()[1].slice(0, 6);
host = [];
asked = [];
await berth.click();
out.cannotShow = [button()[1].slice(0, 6), asked];
// Marked, the berth can be removed in the same place.
const remove = document.getElementById("berth-remove");
const shown = () => [berth.hidden ? "hidden" : "offered", remove.hidden ? "hidden" : "offered"];
offer = false;
marked = "Berth 2026-12-30";
listeners.forEach((f) => f());
await wait(20);
out.inBerth = shown();
await remove.click();
out.removed = [remove.hidden, document.getElementById("berth-note").textContent, asked];
console.log(JSON.stringify(out));
process.exit(0);
`;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "underkeel-panel-"));
  for (const file of ["panel.js", "berth.js"]) {
    fs.copyFileSync(path.join(PUBLIC, file), path.join(dir, file));
  }
  fs.mkdirSync(path.join(dir, "vendor", "plotterext-bus"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "vendor", "plotterext-bus", "extension.js"),
    "export const connectExtension = async () => globalThis.__client;\n"
  );
  fs.writeFileSync(path.join(dir, "driver.mjs"), DRIVER);
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("details panel", () => {
  test("shows the message only beside a current status, marks the berth, has it drawn and removes it", () => {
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
      refreshed: ["Under-keel warning", "normal"],
      notOffered: ["hidden", ""],
      offered: ["offered", ""],
      loggedOut: ["offered", "Log in to Signal K first."],
      takenBack: "hidden",
      unanswered: ["offered", "The plugin did not answer: it may or may not be done."],
      refusedShows: [],
      marked: ["hidden", expect.stringMatching(/^Marked as “Berth 2026-12-30”/)],
      shown: [["resources.show", { type: "regions", ids: ["b1"] }]],
      notShown: "Marked",
      cannotShow: ["Marked", []],
      inBerth: ["hidden", "offered"],
      removed: [true, "“Berth 2026-12-30” is removed. The alarm can sound here again.", []]
    });
  });
});
