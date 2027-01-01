import { randomUUID } from "crypto";
import type { ServerAPI } from "@signalk/server-api";
import type { ApiReply } from "./api/routes";
import type { Zone } from "./engine/mooring";
import { inside } from "./engine/mooring";
import type { LonLat } from "./foundation/geo";
import { project } from "./foundation/geo";
import type { Monitor } from "./monitor";
import { BERTH_TEXT } from "./zones";

/**
 * `POST /berth`: marks the place the boat is moored at. An area around it is drawn as a Signal K
 * region, seen and edited on the plotter like any other, and chosen as a mooring zone. `DELETE
 * /berth` removes the one the boat lies in again.
 */

/** Room past the hull on every side for GNSS wander and slack lines, metres. */
const ROOM = 20;
const CORNERS = 16;

type Moored = Pick<Monitor, "last" | "nav" | "zones" | "fresh">;

const covers = (z: Zone, at: LonLat): boolean =>
  inside(at, z.polygon) && !z.holes.some((h) => inside(at, h));

/** The berth marked where the boat lies, if there is one. */
export function berthHere(m: Moored): Zone | undefined {
  const { position: at } = m.fresh();
  return at && m.zones.find((z) => z.berth !== undefined && covers(z, at));
}

/** Where the boat's berth is to be marked, or why there is none to mark. */
function berthOf(m: Moored): { at: LonLat } | { why: string } {
  const { position: at } = m.fresh();
  if (!at) {
    return { why: "no position" };
  }
  if (m.nav.state?.value !== "moored") {
    return { why: "navigation.state is not moored" };
  }
  // One area for one place, however often it is asked for.
  return m.zones.some((z) => covers(z, at))
    ? { why: "the boat is in a silent area already" }
    : { at };
}

/** Whether marking the berth would silence what sounds now. */
export function offersBerth(m: Moored): boolean {
  const { state, capped } = m.last;
  return (state === "warn" || state === "alarm") && capped !== true && "at" in berthOf(m);
}

function around(center: LonLat, radius: number): LonLat[] {
  const corner = (i: number): LonLat => project(center, (2 * Math.PI * i) / CORNERS, radius);
  // Closed with the first corner itself, as GeoJSON asks.
  return Array.from({ length: CORNERS + 1 }, (_, i) => corner(i % CORNERS));
}

export interface BerthDeps {
  monitor: Moored;
  /** The boat's length, metres. */
  length: number;
  regions: Pick<ServerAPI["resourcesApi"], "setResource" | "deleteResource">;
  /** Chooses the region `id` as a mooring zone from now on, and saves that. */
  choose(id: string): Promise<void>;
  /** Takes the region `id` out of the mooring zones, and saves that. */
  drop(id: string): Promise<void>;
  now(): number;
}

export async function markBerth(d: BerthDeps): Promise<ApiReply> {
  const berth = berthOf(d.monitor);
  if ("why" in berth) {
    return { status: 409, body: { errors: [berth.why] } };
  }
  const id = randomUUID();
  const name = `Berth ${new Date(d.now()).toISOString().slice(0, 10)}`;
  const coordinates = [around(berth.at, ROOM + d.length / 2)];
  try {
    await d.regions.setResource("regions", id, {
      name,
      description: BERTH_TEXT,
      feature: { type: "Feature", geometry: { type: "Polygon", coordinates }, properties: {} }
    });
    await d.choose(id);
  } catch (err) {
    return { status: 500, body: { errors: [`berth not saved: ${(err as Error).message}`] } };
  }
  return { status: 201, body: { id, name } };
}

export async function removeBerth(d: BerthDeps): Promise<ApiReply> {
  const { name, berth } = berthHere(d.monitor) ?? {};
  if (berth === undefined) {
    return { status: 409, body: { errors: ["the boat lies in no marked berth"] } };
  }
  try {
    // The alarm first: it is back even when the server will not delete the region.
    await d.drop(berth);
    await d.regions.deleteResource("regions", berth);
  } catch (err) {
    return { status: 500, body: { errors: [`berth not removed: ${(err as Error).message}`] } };
  }
  return { status: 200, body: { name } };
}
