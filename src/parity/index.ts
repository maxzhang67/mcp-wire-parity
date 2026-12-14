import type {
  DriftKind, JsonObject, JsonValue, ParityCaseSpec, ParityDriftFinding, ParitySuiteReport,
  TestActor, TransportAdapter, TransportInvocation, TransportOutcome,
} from "../types.js";

export { createHttpRestAdapter, createHttpMcpAdapter } from "./http.js";
export { createReferenceBackends } from "./reference-server.js";

function object(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exposesTenant(value: JsonValue, actorOrg: string, target?: string): boolean {
  if (target !== undefined && target !== actorOrg && value === target) return true;
  if (value === null || typeof value !== "object") return false;
  if (object(value) && typeof value.orgId === "string" && value.orgId !== actorOrg) return true;
  return Object.values(value).some(child => exposesTenant(child, actorOrg, target));
}

type PayloadKind = "SCHEMA_COERCION_DRIFT" | "PAYLOAD_DRIFT";

// Traverse object keys as a set and array indexes in place. Ignoring a path also
// ignores its presence on just one side, without modifying either response.
function payloadDifferences(left: JsonValue, right: JsonValue, ignorePaths: string[]) {
  const differences = new Map<PayloadKind, string>();
  function visit(a: JsonValue | undefined, b: JsonValue | undefined, path: string[], ignores: string[][]) {
    if (a === b || ignores.some(parts => parts.length === 0)) return;
    if (a !== null && b !== null && typeof a === "object" && typeof b === "object"
      && Array.isArray(a) === Array.isArray(b)) {
      const child = (parent: JsonObject | JsonValue[], key: string) =>
        Object.hasOwn(parent, key) ? (Array.isArray(parent) ? parent[Number(key)] : parent[key]) : undefined;
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        visit(child(a, key), child(b, key), [...path, key],
          ignores.filter(parts => parts[0] === key).map(parts => parts.slice(1)));
      }
      return;
    }
    const primitive = (v: JsonValue | undefined) => v !== undefined && (v === null || typeof v !== "object");
    const kind = primitive(a) && primitive(b) && typeof a !== typeof b ? "SCHEMA_COERCION_DRIFT" : "PAYLOAD_DRIFT";
    if (!differences.has(kind)) differences.set(kind, path.join(".") || "(root)");
  }
  visit(left, right, [], ignorePaths.map(path => path.split(".")));
  return differences;
}

function compare(spec: ParityCaseSpec, actor: TestActor, rest: TransportOutcome, mcp: TransportOutcome) {
  const findings: ParityDriftFinding[] = [];
  const summary = (o: TransportOutcome) => ({
    ok: o.ok, statusCode: o.statusCode, postStateDigest: o.postStateDigest,
  });
  function add(kind: DriftKind, severity: ParityDriftFinding["severity"], message: string) {
    findings.push({ kind, severity, operationId: spec.operationId, actorRole: actor.role,
      actorOrgId: actor.orgId, message, restSummary: summary(rest), mcpSummary: summary(mcp) });
  }
  const denied = (o: TransportOutcome) => !o.ok || o.statusCode === 401 || o.statusCode === 403;
  const restDenied = denied(rest);
  const mcpDenied = denied(mcp);
  const statusDiffers = rest.ok !== mcp.ok || Math.floor(rest.statusCode / 100) !== Math.floor(mcp.statusCode / 100);
  const crossTenant = actor.role === "cross_tenant";
  const restLeak = crossTenant && exposesTenant(rest.payload, actor.orgId, spec.targetOrgId);
  const mcpLeak = crossTenant && exposesTenant(mcp.payload, actor.orgId, spec.targetOrgId);

  // An access difference explains a mismatched status and response body.
  // Independent state changes must still be reported, even for failed calls.
  if (crossTenant && (restDenied !== mcpDenied || restLeak !== mcpLeak)) {
    add("TENANT_LEAK", "critical", "The transports differ in cross-tenant access or returned tenant data.");
  } else if (restDenied && !mcpDenied && ["viewer", "member", "unauthenticated"].includes(actor.role)) {
    add("AUTH_BYPASS", "critical", "REST denied the actor and MCP allowed the operation.");
  } else if (statusDiffers) {
    add("STATUS_DRIFT", "high", "The success flag or HTTP status class differs.");
  } else {
    for (const [kind, path] of payloadDifferences(rest.payload, mcp.payload, spec.ignorePaths ?? [])) {
      add(kind, "medium", kind === "SCHEMA_COERCION_DRIFT"
        ? `Primitive types differ at ${path}.` : `Payloads differ at ${path}.`);
    }
  }
  if (rest.postStateDigest !== mcp.postStateDigest) {
    add("POST_STATE_DRIFT", "high", "Post-operation state digests differ.");
  }
  return findings;
}

async function invokeFromReset(adapter: TransportAdapter, invocation: TransportInvocation) {
  await adapter.resetState?.();
  return structuredClone(await adapter.invoke(structuredClone(invocation)));
}

export async function runParitySuite(restAdapter: TransportAdapter, mcpAdapter: TransportAdapter,
  cases: ParityCaseSpec[]): Promise<ParitySuiteReport> {
  const report: ParitySuiteReport = {
    totalChecks: 0, passedChecks: 0, failedChecks: 0, criticalFindings: 0, findings: [], results: [],
  };
  for (const spec of cases) {
    for (const actor of spec.actors) {
      const { operationId, method, path, mcpTool, args } = spec;
      const invocation = { operationId, method, path, mcpTool, args, actor };
      const rest = await invokeFromReset(restAdapter, invocation);
      const mcp = await invokeFromReset(mcpAdapter, invocation);
      const findings = compare(spec, actor, rest, mcp);
      const passed = findings.length === 0;
      report.results.push({ operationId, actor: { id: actor.id, role: actor.role, orgId: actor.orgId },
        passed, rest, mcp, findings });
      report.findings.push(...findings);
      report.totalChecks++;
      if (passed) report.passedChecks++;
      else report.failedChecks++;
      report.criticalFindings += findings.filter(finding => finding.severity === "critical").length;
    }
  }
  return report;
}
