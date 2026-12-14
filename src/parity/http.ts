import type { JsonObject, JsonValue, TestActor, TransportAdapter } from "../types.js";

interface HttpOptions {
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
}

function requestHeaders(options: HttpOptions, actor: TestActor) {
  const headers = new Headers(options.headers);
  if (actor.role === "unauthenticated") {
    headers.delete("authorization");
    headers.delete("cookie");
  } else if (actor.token !== undefined) {
    headers.set("authorization", `Bearer ${actor.token}`);
  }
  return headers;
}

function decode(text: string): JsonValue {
  try { return JSON.parse(text); }
  catch { return text; }
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBody(response: Response): Promise<JsonValue> {
  const text = await response.text();
  return text === "" ? null : decode(text);
}

/** Paths are relative to baseUrl. GET/DELETE arguments become query parameters. */
export function createHttpRestAdapter(baseUrl: string, options: HttpOptions = {}): TransportAdapter {
  const base = new URL(baseUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const send = options.fetchImpl ?? fetch;
  return {
    transport: "rest",
    async invoke({ actor, method, path, args }) {
      const started = performance.now();
      const url = new URL(path.replace(/^\/+/, ""), base);
      if (url.origin !== base.origin) throw new Error("REST path must use the configured origin.");
      const headers = requestHeaders(options, actor);
      let body: string | undefined;
      if (method === "GET" || method === "DELETE") {
        for (const [key, value] of Object.entries(args)) {
          url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
        }
      } else {
        body = JSON.stringify(args);
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
      }
      const response = await send(url, { method, headers, body });
      const payload = await readBody(response);
      return { transport: "rest", ok: response.ok, statusCode: response.status, payload,
        errorCode: !response.ok && isObject(payload) && typeof payload.code === "string" ? payload.code : undefined,
        postStateDigest: response.headers.get("x-post-state-digest") ?? "", durationMs: performance.now() - started };
    },
  };
}

function toolPayload(result: JsonValue): JsonValue {
  if (!isObject(result)) return result;
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (!Array.isArray(result.content)) return result;
  const [block] = result.content;
  if (result.content.length === 1 && isObject(block) && block.type === "text" && typeof block.text === "string") {
    return decode(block.text);
  }
  return result.content;
}

function rpcErrorStatus(code: number) {
  if (code >= 400 && code <= 599) return code;
  if (code === -32601) return 404;
  if ([-32700, -32600, -32602].includes(code)) return 400;
  return 500;
}

/** JSON-response tools/call transport. Optional state digests come from the
 * x-post-state-digest header or result._meta.postStateDigest. */
export function createHttpMcpAdapter(mcpUrl: string, options: HttpOptions = {}): TransportAdapter {
  const send = options.fetchImpl ?? fetch;
  let nextId = 0;
  return {
    transport: "mcp",
    async invoke({ actor, mcpTool, args }) {
      const started = performance.now();
      const id = ++nextId;
      const headers = requestHeaders(options, actor);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream");
      const response = await send(mcpUrl, { method: "POST", headers, body: JSON.stringify({
        jsonrpc: "2.0", id, method: "tools/call", params: { name: mcpTool, arguments: args },
      }) });
      const envelope = await readBody(response);
      let ok = response.ok;
      let statusCode = response.status;
      let payload = envelope;
      let errorCode: string | undefined;
      let meta: JsonObject | undefined;

      if (isObject(envelope) && envelope.jsonrpc === "2.0") {
        // A parse/invalid-request error may have a null id when the server
        // could not recover it from the request.
        const hasError = Object.hasOwn(envelope, "error");
        const error = envelope.error;
        const unknownId = envelope.id === null && isObject(error) && (error.code === -32700 || error.code === -32600);
        if ((envelope.id !== id && !unknownId) || Object.hasOwn(envelope, "result") === hasError) {
          throw new Error("Invalid JSON-RPC response id or result/error envelope.");
        }
        if (hasError) {
          if (!isObject(error) || typeof error.code !== "number" || typeof error.message !== "string") {
            throw new Error("Invalid JSON-RPC error.");
          }
          ok = false;
          meta = isObject(error.data) ? error.data : undefined;
          errorCode = typeof meta?.errorCode === "string" ? meta.errorCode : String(error.code);
          payload = meta && Object.hasOwn(meta, "payload") ? meta.payload! : error.data ?? error.message;
          if (response.ok) statusCode = rpcErrorStatus(error.code);
        } else {
          const result = envelope.result!;
          meta = isObject(result) && isObject(result._meta) ? result._meta : undefined;
          if (isObject(result) && result.isError === true) {
            ok = false;
            if (response.ok) statusCode = 400;
            if (typeof meta?.errorCode === "string") errorCode = meta.errorCode;
          }
          payload = toolPayload(result);
        }
        if (response.ok && typeof meta?.statusCode === "number" && Number.isInteger(meta.statusCode)
          && meta.statusCode >= 100 && meta.statusCode <= 599) {
          statusCode = meta.statusCode;
          ok = ok && statusCode >= 200 && statusCode < 300;
        }
      } else if (response.ok) {
        throw new Error("Expected a JSON-RPC 2.0 response.");
      }
      const digest = response.headers.get("x-post-state-digest");
      return { transport: "mcp", ok, statusCode, payload, errorCode,
        postStateDigest: digest ?? (typeof meta?.postStateDigest === "string" ? meta.postStateDigest : ""),
        durationMs: performance.now() - started };
    },
  };
}
