import type { Request, RequestHandler, Response } from "express";
import { gzip as gzipAsync } from "zlib";
import type { Envelope } from "../engine/envelope";
import { publicReason } from "../foundation/public-text";

export const API_BASE = "/v1";

export interface ApiReply {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
  /** The body already serialised as JSON, sent as it is instead of `body`. */
  json?: string;
}

export interface TileReply {
  status: number;
  contentType: string;
  body: Uint8Array | { errors: string[] };
  /** Kept with the body for as long as it is: where the route leaves its gzip for the next reply. */
  memo?: { gzip?: Uint8Array };
}

export interface ApiProvider {
  status(summary: boolean): unknown;
  envelope(): { rev: number; envelope: Envelope };
  /**
   * `signal` aborts when the client goes away; `client` is its remote address, which the
   * request queue holds to its share of the waiting places (`request-queue.ts`).
   */
  routeCheck(body: unknown, signal: AbortSignal, client?: string): Promise<ApiReply>;
  routeRepair(body: unknown, signal: AbortSignal, client?: string): Promise<ApiReply>;
  departureWindow(body: unknown, signal: AbortSignal, client?: string): Promise<ApiReply>;
  query(body: unknown, signal: AbortSignal, client?: string): Promise<ApiReply>;
  ukcTile(z: number, x: number, y: number): TileReply;
  ukcTileChanges(query: Record<string, unknown>): ApiReply;
  ukcStyle(): unknown;
  acks(): ApiReply;
  addAck(body: unknown): ApiReply;
  deleteAck(id: string): ApiReply;
  /** Marks the place the boat is moored at (`berth-service.ts`). */
  markBerth(): Promise<ApiReply>;
  discrepancies(): ApiReply;
  csb(): ApiReply;
  /** The configuration, what the plugin sees and the setup checks, for the setup panel. */
  settings(): ApiReply;
  /** Applies a patch to the configuration and restarts the plugin with it. */
  saveSettings(body: unknown): ApiReply;
}

type Registrar = {
  get(path: string, ...handlers: RequestHandler[]): unknown;
  post(path: string, ...handlers: RequestHandler[]): unknown;
  delete(path: string, ...handlers: RequestHandler[]): unknown;
};

/** Request bodies above this size are refused before parsing. */
export const MAX_BODY_BYTES = 256 * 1024;

/** A request body that is too large or not JSON: the client's fault, answered 400. */
class BodyError extends Error {}

/**
 * The parsed JSON body. Signal K runs express.json() before plugin routes.
 * It parses only `application/json` and leaves `{}` for any other type,
 * `application/geo+json` too, with the stream unread; so `req.body` is
 * taken only once the stream has been read, and otherwise the raw stream
 * is read here, with a size cap.
 */
export function readJsonBody(req: Request): Promise<unknown> {
  const unread = req.readableEnded === false;
  if (!unread && req.body !== undefined && typeof req.body === "object") {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new BodyError("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new BodyError("request body is not JSON"));
      }
    });
    req.on("error", reject);
  });
}

/**
 * The router Signal K hands to `registerWithRouter`. Routes registered on
 * it directly are admin-only; `access("readonly")` opens one to any logged
 * in user. Servers older than the access API only have the plain router.
 */
export interface RouterLike extends Registrar {
  access?(level: "readonly" | "readwrite"): Registrar;
}

function readonly(router: RouterLike): Registrar {
  return router.access ? router.access("readonly") : router;
}

/** Without the access API the plain router is admin-only, which is stricter still. */
function readwrite(router: RouterLike): Registrar {
  return router.access ? router.access("readwrite") : router;
}

type Handler = (req: Request, res: Response) => unknown;

/**
 * `registrar` with every handler registered on it guarded: a throw, or a promise it returns
 * rejecting, is answered by `fail`, so no route can leave one to Express's default handler,
 * which answers with the stack outside production.
 */
function guarded(registrar: Registrar, log: (message: string) => void): Registrar {
  const guard =
    (handler: Handler): RequestHandler =>
    (req, res) => {
      const failed = (err: unknown): void => fail(res, err, log);
      try {
        const done = handler(req, res);
        if (done instanceof Promise) {
          done.catch(failed);
        }
      } catch (err) {
        failed(err);
      }
    };
  return {
    get: (path, ...handlers) => registrar.get(path, ...handlers.map((h) => guard(h as Handler))),
    post: (path, ...handlers) => registrar.post(path, ...handlers.map((h) => guard(h as Handler))),
    delete: (path, ...handlers) =>
      registrar.delete(path, ...handlers.map((h) => guard(h as Handler)))
  };
}

/**
 * Any other failure is ours; its message may name files on the server, so it
 * stays off the wire and goes to the server log instead.
 */
function fail(res: Response, err: unknown, log: (message: string) => void): void {
  if (res.headersSent) {
    log(`REST handler failed after its reply: ${err instanceof Error ? err.message : String(err)}`);
  } else if (err instanceof BodyError) {
    res.status(400).json({ errors: [err.message] });
  } else {
    log(`REST handler failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    res.status(500).json({ errors: ["internal error"] });
  }
}

/**
 * Whether the request declares a JSON body. express.json() turns a form or
 * a body with no Content-Type into `{}`, which a write route would take as a
 * request with every field left to its default.
 */
function isJson(req: Request): boolean {
  const [type = ""] = String(req.headers?.["content-type"] ?? "").split(";");
  return /^application\/([\w.+-]+\+)?json$/.test(type.trim().toLowerCase());
}

/** `handler` for a request with a JSON body; any other is answered 415. */
const jsonOnly =
  (handler: Handler): Handler =>
  (req, res) =>
    isJson(req)
      ? handler(req, res)
      : res.status(415).json({ errors: ["Content-Type must be application/json"] });

/** A 5xx reply's error reasons, with internals kept off the wire. */
function publicBody(status: number, body: unknown): unknown {
  const errors = (body as { errors?: unknown } | null)?.errors;
  if (status < 500 || !Array.isArray(errors)) {
    return body;
  }
  return {
    ...(body as object),
    errors: errors.map((e) => (typeof e === "string" ? publicReason(e) : e))
  };
}

function send(res: Response, reply: ApiReply): void {
  for (const [name, value] of Object.entries(reply.headers ?? {})) {
    res.setHeader(name, value);
  }
  if (reply.json !== undefined) {
    res.status(reply.status).type("application/json").send(reply.json);
  } else if (reply.body === undefined) {
    res.status(reply.status).end();
  } else {
    res.status(reply.status).json(publicBody(reply.status, reply.body));
  }
}

/**
 * REST routes, base `/plugins/signalk-underkeel/v1` (plan §4.10). Reads
 * are open to readonly users but the CSB export, the boat's own time-stamped
 * track; adding or deleting an acknowledgement needs readwrite, and adding one
 * a JSON body, so a cross-site form cannot. The settings routes are admin-only
 * and saving needs a JSON body too. Every handler is `guarded`. `GET
 * /envelope?rev=N` answers 304 when the client already holds rev N, so
 * clients can poll on the `envelopeRev` delta without refetching.
 */
export function registerRoutes(
  router: RouterLike,
  api: ApiProvider,
  log: (message: string) => void = console.error
): void {
  const r = guarded(readonly(router), log);
  r.get(`${API_BASE}/status`, (req: Request, res: Response) => {
    res.json(api.status(req.query?.summary !== undefined));
  });
  r.get(`${API_BASE}/envelope`, (req: Request, res: Response) => {
    const current = api.envelope();
    const rev = Number(req.query?.rev);
    if (Number.isInteger(rev) && rev === current.rev) {
      res.status(304).end();
      return;
    }
    res.json(current);
  });
  for (const [route, handler] of [
    ["route-check", api.routeCheck],
    ["route-repair", api.routeRepair],
    ["departure-window", api.departureWindow],
    ["query", api.query]
  ] as const) {
    r.post(`${API_BASE}/${route}`, (req: Request, res: Response) => {
      const client = new AbortController();
      // Also after the reply is sent, when nothing is left to abort.
      res.on("close", () => client.abort(new Error("client disconnected")));
      return readJsonBody(req)
        .then((body) => handler(body, client.signal, req.ip ?? req.socket?.remoteAddress))
        .then((reply) => send(res, reply));
    });
  }
  r.get(`${API_BASE}/tiles/ukc/:z/:x/:file`, (req: Request, res: Response) => {
    const p = (req.params ?? {}) as Record<string, string | undefined>;
    const y = /^(\d{1,8})\.pbf$/.exec(p.file ?? "")?.[1];
    const reply = api.ukcTile(int(p.z), int(p.x), int(y));
    // The tiles follow the water level and vessel: Plotter Extensions §Live changes.
    res.setHeader("Cache-Control", "no-cache");
    if (reply.body instanceof Uint8Array) {
      res.setHeader("Vary", "Accept-Encoding");
      sendTile(res, reply, reply.body, acceptsGzip(req.headers?.["accept-encoding"]));
    } else {
      res.status(reply.status).json(publicBody(reply.status, reply.body));
    }
  });
  r.get(`${API_BASE}/tiles/ukc/changes`, (req: Request, res: Response) =>
    send(res, api.ukcTileChanges((req.query ?? {}) as Record<string, unknown>))
  );
  r.get(`${API_BASE}/ukc-style.json`, (_req: Request, res: Response) => {
    res.json(api.ukcStyle());
  });
  r.get(`${API_BASE}/acks`, (_req: Request, res: Response) => send(res, api.acks()));
  r.get(`${API_BASE}/livechart/discrepancies`, (_req: Request, res: Response) =>
    send(res, api.discrepancies())
  );
  const w = guarded(readwrite(router), log);
  w.get(`${API_BASE}/livechart/csb.geojson`, (_req: Request, res: Response) =>
    send(res, api.csb())
  );
  w.post(
    `${API_BASE}/acks`,
    jsonOnly((req, res) => readJsonBody(req).then((body) => send(res, api.addAck(body))))
  );
  w.delete(`${API_BASE}/acks/:id`, (req: Request, res: Response) => {
    send(res, api.deleteAck(String((req.params as Record<string, unknown> | undefined)?.id ?? "")));
  });
  w.post(
    `${API_BASE}/berth`,
    jsonOnly((_req, res) => api.markBerth().then((reply) => send(res, reply)))
  );
  registerSettings(guarded(router, log), api);
}

/** On the plain router, so admin-only: the configuration names directories on the server. */
function registerSettings(router: Registrar, api: ApiProvider): void {
  router.get(`${API_BASE}/settings`, (_req: Request, res: Response) => send(res, api.settings()));
  router.post(
    `${API_BASE}/settings`,
    jsonOnly((req, res) => readJsonBody(req).then((body) => send(res, api.saveSettings(body))))
  );
}

/**
 * Sends a tile body, gzipped when the client takes it and the body is worth it.
 * Signal K's compression() skips the tile content type and leaves an encoded body alone.
 */
function sendTile(res: Response, reply: TileReply, raw: Uint8Array, gzip: boolean): void {
  const sendBody = (body: Uint8Array, encoded: boolean): void => {
    if (encoded) {
      res.setHeader("Content-Encoding", "gzip");
    }
    res
      .status(reply.status)
      .type(reply.contentType)
      .send(Buffer.from(body.buffer, body.byteOffset, body.byteLength));
  };
  if (raw.length < GZIP_MIN_BYTES || !gzip) {
    sendBody(raw, false);
  } else if (reply.memo?.gzip) {
    sendBody(reply.memo.gzip, true);
  } else {
    // Off the event loop: a tile of some kilobytes takes a millisecond or more on a Pi.
    gzipAsync(raw, (err, packed) => {
      if (err) {
        sendBody(raw, false);
        return;
      }
      if (reply.memo) {
        reply.memo.gzip = packed;
      }
      sendBody(packed, true);
    });
  }
}

/** Smaller bodies gain less from gzip than its header costs; compression() uses the same. */
const GZIP_MIN_BYTES = 1024;

/** Whether an Accept-Encoding header accepts gzip, by name or `*`, with a q above 0. */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  let any = false;
  for (const part of String(header ?? "").split(",")) {
    const [name, ...params] = part.split(";").map((t) => t.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    const accepted = q === undefined || Number(q.slice(2)) > 0;
    if (name === "gzip") {
      return accepted;
    }
    if (name === "*") {
      any = accepted;
    }
  }
  return any;
}

/** A path segment as a non-negative integer, else NaN. */
function int(s: string | undefined): number {
  return s !== undefined && /^\d{1,8}$/.test(s) ? Number(s) : NaN;
}
