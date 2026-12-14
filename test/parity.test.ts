import assert from "node:assert/strict";
import test from "node:test";
import {
  createHttpMcpAdapter, createHttpRestAdapter, createReferenceBackends, runParitySuite,
} from "../src/parity/index.js";
import type {
  ActorRole, JsonValue, ParityCaseSpec, TestActor, TransportAdapter, TransportInvocation, TransportOutcome,
} from "../src/types.js";

const admin: TestActor = { id: "a", role: "admin", orgId: "home", token: "test-only" };
const spec: ParityCaseSpec = {
  operationId: "stock", mcpTool: "read_stock", path: "/items", method: "GET",
  args: { name: "lamp & bulb" }, actors: [admin], targetOrgId: "other",
};
const call: TransportInvocation = { ...spec, actor: admin };
type Changes = Partial<Omit<TransportOutcome, "transport">>;

function outcome(transport: TransportAdapter["transport"], changes: Changes = {}): TransportOutcome {
  return { transport, ok: true, statusCode: 200, payload: {}, postStateDigest: "initial", durationMs: 0, ...changes };
}

function compare(rest: Changes, mcp: Changes, role: ActorRole = "admin", ignorePaths: string[] = []) {
  const adapter = (transport: TransportAdapter["transport"], changes: Changes): TransportAdapter =>
    ({ transport, async invoke() { return outcome(transport, changes); } });
  return runParitySuite(adapter("rest", rest), adapter("mcp", mcp),
    [{ ...spec, actors: [{ ...admin, role }], ignorePaths }]);
}

test("reference matrix checks all actors and operations from the same starting state", async () => {
  const { rest, mcp, defaultCases } = createReferenceBackends();
  const report = await runParitySuite(rest, mcp, defaultCases);
  assert.equal(report.totalChecks, 25);
  assert.equal(report.passedChecks, 25);
  assert.equal(report.failedChecks, 0);
  assert.equal(report.criticalFindings, 0);
  assert.deepEqual(report.findings, []);
  const statuses = new Map<string, number[]>([
    ["list_items", [200, 200, 200, 401, 403]],
    ["get_item", [200, 200, 403, 401, 403]],
    ["create_item", [201, 201, 403, 401, 403]],
    ["update_price", [200, 403, 403, 401, 403]],
    ["delete_item", [204, 403, 403, 401, 403]],
  ]);
  for (const [operation, expected] of statuses) {
    const results = report.results.filter(result => result.operationId === operation);
    assert.deepEqual(results.map(result => result.rest.statusCode), expected);
    assert.deepEqual(results.map(result => result.actor.role), ["admin", "member", "viewer", "unauthenticated", "cross_tenant"]);
    for (const result of results) {
      assert.equal(result.passed, true);
      assert.equal(result.rest.statusCode, result.mcp.statusCode);
      assert.match(result.rest.postStateDigest, /^[a-f0-9]{64}$/);
    }
  }
  assert.equal(JSON.stringify(report).includes("fixture-ada"), false);
});

test("reference inventory persists mutations until reset and isolates the transports", async () => {
  const { rest, mcp, defaultCases } = createReferenceBackends();
  const read = defaultCases.find(c => c.operationId === "get_item")!;
  const update = defaultCases.find(c => c.operationId === "update_price")!;
  const actor = read.actors.find(a => a.role === "admin")!;
  const before = await rest.invoke({ ...read, actor });
  const write = await rest.invoke({ ...update, actor });
  assert.equal(write.ok, true);
  assert.notEqual(write.postStateDigest, before.postStateDigest);
  const after = await rest.invoke({ ...read, actor });
  assert.deepEqual(after.payload, write.payload);
  assert.notDeepEqual(after.payload, before.payload);
  const independent = await mcp.invoke({ ...read, actor });
  assert.deepEqual(independent.payload, before.payload);
  assert.equal(independent.postStateDigest, before.postStateDigest);
  await rest.resetState!();
  const restored = await rest.invoke({ ...read, actor });
  assert.deepEqual(restored.payload, before.payload);
  assert.equal(restored.postStateDigest, before.postStateDigest);
});

for (const [seedBug, kind, severity, failed] of [
  ["cross_tenant_leak", "TENANT_LEAK", "critical", 1],
  ["role_escalation", "AUTH_BYPASS", "critical", 1],
  ["numeric_drift", "SCHEMA_COERCION_DRIFT", "medium", 2],
  ["post_state_drift", "POST_STATE_DRIFT", "high", 1],
] as const) {
  test(`reference bug ${seedBug} produces only ${kind}`, async () => {
    const { rest, mcp, defaultCases } = createReferenceBackends({ seedBug });
    const report = await runParitySuite(rest, mcp, defaultCases);
    assert.equal(report.failedChecks, failed);
    assert.equal(report.passedChecks, 25 - failed);
    assert.equal(report.criticalFindings, severity === "critical" ? failed : 0);
    assert.equal(report.findings.length, failed);
    assert.ok(report.findings.every(finding => finding.kind === kind && finding.severity === severity));
  });
}

test("cross-tenant leaks are detected in either direction, even in denied response bodies", async () => {
  const denied = { statusCode: 403, ok: false };
  for (const extra of [{}, { ...denied, payload: { records: [{ orgId: "third" }] } },
    { ...denied, payload: { owner: "other" } }]) {
    for (const [left, right] of [[denied, extra], [extra, denied]] as const) {
      const report = await compare(left, right, "cross_tenant", ["records", "owner"]);
      assert.deepEqual(report.findings.map(f => f.kind), ["TENANT_LEAK"]);
    }
  }
});

test("access checks use both the status and success flag for each restricted role", async () => {
  for (const role of ["member", "viewer", "unauthenticated"] as const) {
    for (const denied of [{ ok: false }, { statusCode: 401 }, { statusCode: 403 }]) {
      assert.deepEqual((await compare(denied, {}, role)).findings.map(f => f.kind), ["AUTH_BYPASS"]);
    }
  }
});

test("status drift detects success and HTTP class differences, and ignores same-class changes", async () => {
  for (const changes of [{ ok: false }, { statusCode: 302 }]) {
    const report = await compare({}, changes);
    assert.deepEqual(report.findings.map(f => [f.kind, f.severity]), [["STATUS_DRIFT", "high"]]);
  }
  assert.equal((await compare({}, { statusCode: 201, durationMs: 99 })).passedChecks, 1);
});

test("payload comparison ignores object order and exact dot paths, with array order preserved", async () => {
  const rest = { payload: { b: 1, a: 2, items: [{ id: 1, request: 9 }], meta: { nonce: 5 }, "meta.nonce": 3 } };
  const mcp = { payload: { a: 2, b: 1, items: [{ id: 1 }], meta: { nonce: true }, "meta.nonce": 3 } };
  const paths = ["meta.nonce", "items.0.request"];
  const report = await compare(rest, mcp, "admin", paths);
  assert.equal(report.passedChecks, 1);
  assert.deepEqual(report.results[0]!.rest.payload, rest.payload);
  mcp.payload["meta.nonce"] = 4;
  assert.equal((await compare(rest, mcp, "admin", paths)).findings[0]?.kind, "PAYLOAD_DRIFT");
  assert.equal((await compare({ payload: [1, 2] }, { payload: [2, 1] })).findings[0]?.kind, "PAYLOAD_DRIFT");
});

test("primitive coercions, structural payload changes, and post-state differences are independent", async () => {
  for (const [l, r] of [[true, "true"], [42, "42"], [false, null]] as const) {
    const report = await compare({ payload: { rows: [l], note: {} } },
      { payload: { rows: [r], note: [] }, postStateDigest: "changed" });
    assert.deepEqual(report.findings.map(f => f.kind).sort(), ["PAYLOAD_DRIFT", "POST_STATE_DRIFT", "SCHEMA_COERCION_DRIFT"]);
    assert.equal(report.failedChecks, 1);
  }
});

test("a shared store resets immediately before each invocation and reports preserve snapshots", async () => {
  const state = { count: 30 };
  const log: string[] = [];
  function adapter(transport: "rest" | "mcp"): TransportAdapter {
    return { transport,
      async resetState() { log.push(transport + " reset"); state.count = 0; },
      async invoke(invocation) {
        assert.equal(invocation.args.name, "lamp & bulb");
        delete invocation.args.name;
        log.push(transport);
        state.count++;
        return outcome(transport, { payload: state, postStateDigest: String(state.count) });
      },
    };
  }
  const report = await runParitySuite(adapter("rest"), adapter("mcp"), [spec, spec]);
  assert.deepEqual(log, ["rest reset", "rest", "mcp reset", "mcp", "rest reset", "rest", "mcp reset", "mcp"]);
  assert.equal(report.passedChecks, 2);
  state.count = 7;
  assert.deepEqual(report.results[0]!.rest.payload, { count: 1 });
});

test("REST preserves base paths and query strings and sends explicit actor credentials", async () => {
  const adapter = createHttpRestAdapter("https://unit.invalid/api", { headers: { "x-trace": "abc" },
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      const address = new URL(request.url);
      assert.equal(address.pathname, "/api/items");
      assert.equal(address.searchParams.get("q"), "x");
      assert.equal(address.searchParams.get("name"), "lamp & bulb");
      assert.equal(request.method, "GET");
      assert.equal(request.body, null);
      assert.equal(request.headers.get("authorization"), "Bearer test-only");
      assert.equal(request.headers.get("x-trace"), "abc");
      return Response.json({ items: [] }, { headers: { "x-post-state-digest": "stock" } });
    } });
  const result = await adapter.invoke({ ...call, path: "/items?q=x" });
  assert.deepEqual(result.payload, { items: [] });
  assert.equal(result.postStateDigest, "stock");
  assert.ok(result.durationMs >= 0);
});

test("REST sends JSON mutations, preserves HTTP failures and handles a bodyless response", async () => {
  const adapter = createHttpRestAdapter("https://unit.invalid", { headers: { Authorization: "Bearer default" },
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      assert.equal(request.headers.has("authorization"), false);
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      assert.equal(request.method, "PATCH");
      assert.deepEqual(await request.json(), call.args);
      assert.equal(request.headers.get("content-type"), "application/json");
      return Response.json({ code: "DENIED" }, { status: 403 });
    } });
  const guest = { ...admin, role: "unauthenticated" as const };
  const failure = await adapter.invoke({ ...call, method: "PATCH", actor: guest });
  assert.equal(failure.ok, false);
  assert.equal(failure.statusCode, 403);
  assert.equal(failure.errorCode, "DENIED");
  assert.equal((await adapter.invoke({ ...call, method: "DELETE", actor: guest })).payload, null);
});

function mockMcp(build: (id: number) => Response) {
  return createHttpMcpAdapter("https://unit.invalid/mcp", { headers: { "x-test": "yes" },
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.get("authorization"), "Bearer test-only");
      assert.equal(request.headers.get("x-test"), "yes");
      const { id, ...rpc } = await request.json();
      assert.deepEqual(rpc, { jsonrpc: "2.0", method: "tools/call", params: { name: call.mcpTool, arguments: call.args } });
      return build(id);
    } });
}

test("MCP decodes structured results, text JSON, plain text and multi-block content", async () => {
  const content = [{ type: "text", text: "first" }, { type: "text", text: "second" }];
  for (const [result, expected] of [
    [{ structuredContent: { quantity: 5 }, content }, { quantity: 5 }],
    [{ content: [{ type: "text", text: "[42]" }] }, [42]],
    [{ content: [{ type: "text", text: "hello" }] }, "hello"],
    [{ content }, content],
    [null, null],
  ] as [JsonValue, JsonValue][]) {
    const reply = await mockMcp(id => Response.json({ jsonrpc: "2.0", id, result })).invoke(call);
    assert.equal(reply.ok, true);
    assert.deepEqual(reply.payload, expected);
  }
});

test("MCP handles JSON-RPC, tool-level and HTTP errors", async () => {
  const rpc = await mockMcp(id => Response.json({ jsonrpc: "2.0", id,
    error: { code: -32000, message: "Denied", data: { statusCode: 403, payload: null, postStateDigest: "v1" } },
  })).invoke(call);
  assert.deepEqual([rpc.ok, rpc.statusCode, rpc.errorCode, rpc.payload, rpc.postStateDigest], [false, 403, "-32000", null, "v1"]);
  const tool = await mockMcp(id => Response.json({ jsonrpc: "2.0", id, result: {
    isError: true, content: [{ type: "text", text: "Denied" }], _meta: { statusCode: 401, errorCode: "DENIED" },
  } })).invoke(call);
  assert.deepEqual([tool.ok, tool.statusCode, tool.errorCode, tool.payload], [false, 401, "DENIED", "Denied"]);
  const http = await mockMcp(() => new Response("Unavailable", { status: 503 })).invoke(call);
  assert.deepEqual([http.ok, http.statusCode, http.payload], [false, 503, "Unavailable"]);
});

test("MCP rejects invalid or mismatched successful envelopes", async () => {
  for (const envelope of [{ result: 1 }, { jsonrpc: "2.0", id: 99, result: 1 },
    { jsonrpc: "2.0", id: 1, error: {}, result: {} }, { jsonrpc: "2.0", id: 1 }]) {
    await assert.rejects(mockMcp(() => Response.json(envelope)).invoke(call), /JSON-RPC/);
  }
});
