import fs from "fs";
import path from "path";
import { ACK_LIMITS } from "../../src/api/ack-request";
import { QUERY_LIMITS } from "../../src/api/query-request";
import { MAX_MOUNTS } from "../../src/request-thread";
import { THREAD_CACHE } from "../../src/request-thread-runtime";

/**
 * The navigation-safety README is the contract's standalone record of the
 * limits that can refuse a valid request, so its `POST /query` rows must
 * state the values the parser enforces.
 */

const README = fs.readFileSync(
  path.join(__dirname, "..", "..", "schemas", "navigation-safety", "README.md"),
  "utf8"
);
const queryRows = README.split("\n").filter((line) => line.includes("of `POST /query`"));

test.each([
  ["positions", `4..${QUERY_LIMITS.maxPoints} positions`],
  ["box across", `bounding box ≤ ${QUERY_LIMITS.maxPolygonMetres / 1000} km across`],
  ["widened box", `widened by the buffer ≤ ${QUERY_LIMITS.maxAreaKm2} km²`],
  ["vertices × area", `vertices × that widened box ≤ ${QUERY_LIMITS.maxVertexKm2} km²`]
])("the README's query row for %s matches QUERY_LIMITS", (_name, text) => {
  expect(queryRows.some((row) => row.includes(text))).toBe(true);
});

test("the README's acknowledgement polygon row matches ACK_LIMITS", () => {
  const row = README.split("\n").find((line) => line.includes("`polygon` of `POST /acks`"));
  const max = ACK_LIMITS.maxPoints;
  expect(row).toContain(`4..${max + 1} positions (${max} vertices)`);
});

/**
 * The plugin's README states what the request thread costs in memory, so its figures must be
 * those the thread holds to.
 */
test("the README's memory figures for the request thread match the code", () => {
  const readme = fs
    .readFileSync(path.join(__dirname, "..", "..", "README.md"), "utf8")
    .replace(/\s+/g, " ");
  const words = ["none", "one", "two", "three", "four", "five"];
  expect(readme).toContain(`chart index it works on, ${words[MAX_MOUNTS]} at most`);
  const budget = THREAD_CACHE.budgetBytes / 2 ** 20;
  expect(readme).toContain(`a cache of depth blocks trimmed to ${budget} MiB`);
});
