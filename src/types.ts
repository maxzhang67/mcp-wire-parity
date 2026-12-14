/**
 * Shared public types for mcp-wire-parity.
 * All modules (projection, parity, trace, cli) conform strictly to these interfaces.
 */

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export type JsonObject = { [key: string]: JsonValue };
export type JsonArray = JsonValue[];

// ============================================================================
// 1. Grounded Zero-Hallucination Projection Engine Types
// ============================================================================

export interface TenantRecord extends JsonObject {
  id: string;
  orgId: string;
}

export interface ProjectionFieldSpec {
  /** Output key name on the projected card */
  key: string;
  /** Human-readable display label */
  label: string;
  /** Pure bounded expression evaluated against the tenant-scoped dataset (e.g., "sum(records.price * records.qty)") */
  expr: string;
  /** Optional display format hint */
  format?: "plain" | "currency_usd" | "percent" | "integer";
}

export interface ProjectionCardSpec {
  id: string;
  title: string;
  /** Optional filter expression evaluated per record (e.g., "status == 'active'") */
  filterExpr?: string;
  fields: ProjectionFieldSpec[];
}

export interface ProjectionBounds {
  maxExprLength?: number;
  maxAstDepth?: number;
  maxEvalSteps?: number;
  maxRecords?: number;
}

export interface ProvenanceCitation {
  fieldKey: string;
  expr: string;
  sourceRecordIds: string[];
  sourceSnapshotSha256: string;
}

export interface ProjectedField {
  key: string;
  label: string;
  value: JsonValue;
  formatted: string;
  citation: ProvenanceCitation;
}

export interface ProjectedCard {
  specId: string;
  title: string;
  orgId: string;
  matchedRecordCount: number;
  sourceSnapshotSha256: string;
  fields: ProjectedField[];
  evalStepsUsed: number;
}

// ============================================================================
// 2. Dual-Transport REST <-> MCP Parity & Authorization Drift Types
// ============================================================================

export type ActorRole = "admin" | "member" | "viewer" | "unauthenticated" | "cross_tenant";

export interface TestActor {
  id: string;
  role: ActorRole;
  orgId: string;
  token?: string;
}

export interface TransportInvocation {
  operationId: string;
  actor: TestActor;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  mcpTool: string;
  args: JsonObject;
}

export interface TransportOutcome {
  transport: "rest" | "mcp";
  ok: boolean;
  statusCode: number;
  errorCode?: string;
  payload: JsonValue;
  postStateDigest: string;
  durationMs: number;
}

export interface TransportAdapter {
  readonly transport: "rest" | "mcp";
  invoke(invocation: TransportInvocation): Promise<TransportOutcome>;
  resetState?(): Promise<void>;
}

export type DriftKind =
  | "AUTH_BYPASS"
  | "TENANT_LEAK"
  | "STATUS_DRIFT"
  | "PAYLOAD_DRIFT"
  | "POST_STATE_DRIFT"
  | "SCHEMA_COERCION_DRIFT";

export interface ParityDriftFinding {
  kind: DriftKind;
  severity: "critical" | "high" | "medium";
  operationId: string;
  actorRole: ActorRole;
  actorOrgId: string;
  message: string;
  restSummary: JsonValue;
  mcpSummary: JsonValue;
}

export interface ParityCaseSpec {
  operationId: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  mcpTool: string;
  args: JsonObject;
  actors: TestActor[];
  /** Optional target orgId to detect cross-tenant leaks explicitly */
  targetOrgId?: string;
  /** Dot-paths ignored during canonical payload comparison (e.g., ["meta.requestId"]) */
  ignorePaths?: string[];
}

export interface ParityCaseResult {
  operationId: string;
  actor: TestActor;
  passed: boolean;
  rest: TransportOutcome;
  mcp: TransportOutcome;
  findings: ParityDriftFinding[];
}

export interface ParitySuiteReport {
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  criticalFindings: number;
  findings: ParityDriftFinding[];
  results: ParityCaseResult[];
}

// ============================================================================
// 3. Hash-Chained Deterministic Agent Replay & Attestation Types
// ============================================================================

export type PolicyDecision = "allow" | "deny" | "escalate";

export interface TraceRecordInput {
  actorId: string;
  orgId: string;
  toolName: string;
  policyDecision: PolicyDecision;
  input: JsonValue;
  output: JsonValue;
  preStateDigest: string;
  postStateDigest: string;
  projectionSpec?: JsonValue;
  timestamp?: string;
}

export interface TraceEntry {
  seq: number;
  timestamp: string;
  actorId: string;
  orgId: string;
  toolName: string;
  policyDecision: PolicyDecision;
  input: JsonValue;
  output: JsonValue;
  inputHash: string;
  outputHash: string;
  projectionSpecHash: string | null;
  preStateDigest: string;
  postStateDigest: string;
  prevHash: string;
  entryHash: string;
  signature?: string;
}

export interface TraceVerificationResult {
  valid: boolean;
  checkedEntries: number;
  errors: Array<{
    seq: number;
    reason: string;
  }>;
}

export interface ReplayDivergence {
  seq: number;
  toolName: string;
  field: "outputHash" | "postStateDigest" | "policyDecision";
  expected: string;
  actual: string;
}

export interface ReplayReport {
  replayedEntries: number;
  matchedEntries: number;
  deterministic: boolean;
  divergences: ReplayDivergence[];
}
