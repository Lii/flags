// The HTTP API.
//
// Admin (needs the admin key, when one is set):
//   GET    /flags                 GET /flags/:key
//   PUT    /flags/:key            body: the flag. If-Match: <version> to guard against
//                                 concurrent edits; If-None-Match: * to only create.
//   DELETE /flags/:key
//   GET    /segments              GET/PUT/DELETE /segments/:key, as for flags
//   GET    /audit?kind=&key=&limit=
//
// SDKs and apps (need the SDK key, when one is set):
//   POST   /evaluate              { context, flags? } -> value, variation and reason per flag
//   GET    /sdk/flags             every flag and segment, for evaluating locally
//   GET    /sdk/stream            the same as server-sent events: a "put" with
//                                 everything, then a "patch" for every change

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { ValidationError, type Context } from "./flag";
import { ConflictError, NotFoundError, StaleVersionError, type Store } from "./store";

export interface Options {
  adminKey?: string;
  sdkKey?: string;
  heartbeatMs?: number;
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function keyMatches(req: IncomingMessage, expected: string | undefined): boolean {
  if (!expected) return true;
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 1_000_000) throw new HttpError(413, "request body is too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "body must be JSON");
  }
}

/** If-Match: 3 means "only if it is still version 3"; If-None-Match: * means "only if it does not exist". */
function expectedVersion(req: IncomingMessage): number | undefined {
  if (req.headers["if-none-match"] === "*") return 0;
  const match = req.headers["if-match"];
  if (match === undefined) return undefined;
  const version = Number(String(match).replace(/"/g, ""));
  if (!Number.isInteger(version) || version < 0) throw new HttpError(400, "If-Match must be a version number");
  return version;
}

function toContext(input: unknown): Context {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new HttpError(400, "context must be an object");
  const context = input as Record<string, unknown>;
  if (typeof context.key !== "string" || context.key === "") throw new HttpError(400, "context.key must be a non-empty string");
  return context as Context;
}

export function createApp(store: Store, options: Options = {}) {
  const streams = new Set<ServerResponse>();

  function stream(res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const snapshot = store.snapshot();
    res.write(`event: put\nid: ${snapshot.sequence}\ndata: ${JSON.stringify(snapshot)}\n\n`);
    const unsubscribe = store.subscribe((change, sequence) => {
      res.write(`event: patch\nid: ${sequence}\ndata: ${JSON.stringify(change)}\n\n`);
    });
    // Comments keep proxies from closing an idle connection.
    const heartbeat = setInterval(() => res.write(": ping\n\n"), options.heartbeatMs ?? 15_000);
    streams.add(res);
    res.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(res);
    });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<[number, unknown, Record<string, string>?] | null> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method ?? "GET";
    const [root, key] = parts;

    if (root === "sdk" || root === "evaluate") {
      if (!keyMatches(req, options.sdkKey) && !keyMatches(req, options.adminKey)) throw new HttpError(401, "a valid SDK key is required");
      if (root === "evaluate" && method === "POST" && parts.length === 1) {
        const body = (await readJson(req)) as { context?: unknown; flags?: unknown };
        const context = toContext(body?.context);
        const all = store.evaluateAll(context);
        if (Array.isArray(body.flags)) {
          return [200, Object.fromEntries(body.flags.filter((k): k is string => typeof k === "string" && k in all).map((k) => [k, all[k]]))];
        }
        return [200, all];
      }
      if (method === "GET" && key === "flags" && parts.length === 2) return [200, store.snapshot()];
      if (method === "GET" && key === "stream" && parts.length === 2) {
        stream(res);
        return null;
      }
      throw new HttpError(404, "not found");
    }

    if (!keyMatches(req, options.adminKey)) throw new HttpError(401, "a valid admin key is required");
    const actor = String(req.headers["x-actor"] ?? "api").slice(0, 100);

    if (root === "audit" && parts.length === 1 && method === "GET") {
      const kind = url.searchParams.get("kind");
      return [200, store.audit({
        kind: kind === "flag" || kind === "segment" ? kind : undefined,
        key: url.searchParams.get("key") ?? undefined,
        limit: Number(url.searchParams.get("limit") ?? 50) || 50,
      })];
    }

    if (root === "flags" || root === "segments") {
      const isFlag = root === "flags";
      if (parts.length === 1 && method === "GET") return [200, isFlag ? store.listFlags() : store.listSegments()];
      if (parts.length !== 2) throw new HttpError(404, "not found");
      if (method === "GET") {
        const item = isFlag ? store.flag(key) : store.segment(key);
        if (!item) throw new NotFoundError(`${isFlag ? "flag" : "segment"} ${key} does not exist`);
        return [200, item, { etag: `"${item.version}"` }];
      }
      if (method === "PUT") {
        const expected = expectedVersion(req);
        const existed = Boolean(isFlag ? store.flag(key) : store.segment(key));
        const body = await readJson(req);
        const item = isFlag ? store.putFlag(key, body, actor, expected) : store.putSegment(key, body, actor, expected);
        return [existed ? 200 : 201, item, { etag: `"${item.version}"` }];
      }
      if (method === "DELETE") {
        const expected = expectedVersion(req);
        if (isFlag) store.deleteFlag(key, actor, expected);
        else store.deleteSegment(key, actor, expected);
        return [204, null];
      }
    }
    throw new HttpError(404, "not found");
  }

  const server = createServer((req, res) => {
    route(req, res)
      .then((result) => {
        if (result) send(res, ...result);
      })
      .catch((error: unknown) => {
        if (error instanceof HttpError) return send(res, error.status, { error: error.message });
        if (error instanceof ValidationError) return send(res, 400, { error: error.message });
        if (error instanceof NotFoundError) return send(res, 404, { error: error.message });
        if (error instanceof StaleVersionError) return send(res, 412, { error: error.message });
        if (error instanceof ConflictError) return send(res, 409, { error: error.message });
        console.error(error);
        send(res, 500, { error: "internal error" });
      });
  });

  /** Ends open streams so the server can close. */
  const closeStreams = () => {
    for (const res of streams) res.end();
  };
  return Object.assign(server, { closeStreams });
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (status === 204) {
    res.writeHead(204, headers).end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(body));
}
