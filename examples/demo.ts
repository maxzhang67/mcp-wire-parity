import { pathToFileURL } from "node:url";
import {
  createReferenceBackends, projectCard, replayTrace, runParitySuite, TraceRecorder, verifyTraceChain,
  type ProjectionCardSpec, type TenantRecord,
} from "../src/index.js";

export type SeedBug = "none" | "cross_tenant_leak" | "role_escalation" | "numeric_drift" | "post_state_drift";

export async function referenceParity(seedBug: SeedBug) {
  const { rest, mcp, defaultCases } = createReferenceBackends({ seedBug });
  return runParitySuite(rest, mcp, defaultCases);
}

const records: TenantRecord[] = [
  { id: "bin-1", orgId: "north", units: 3 },
  { id: "bin-2", orgId: "north", units: 5 },
  { id: "bin-3", orgId: "south", units: 900 },
];
const spec = {
  id: "stock",
  title: "Stock on hand",
  fields: [{ key: "units", label: "Units", expr: "sum(records.units)" }],
} satisfies ProjectionCardSpec;

export async function runDemo() {
  const projection = projectCard(spec, records, "north");
  const field = projection.fields[0]!;
  const grounded = field.value === 8 && projection.matchedRecordCount === 2
    && [...field.citation.sourceRecordIds].sort().join(",") === "bin-1,bin-2";

  const clean = await referenceParity("none");
  const seeded = await referenceParity("cross_tenant_leak");

  // Record two read-only projections from the same fixture. The replay executor
  // resolves the tenant from the recorded call and recomputes the projected value.
  function readStock(orgId: string) {
    const card = projectCard(spec, records, orgId);
    return {
      output: card.fields[0]!.value,
      postStateDigest: card.sourceSnapshotSha256,
      policyDecision: "allow" as const,
    };
  }
  const recorder = new TraceRecorder();
  for (const orgId of ["north", "south"]) {
    const read = readStock(orgId);
    recorder.record({
      actorId: `${orgId}-reader`, orgId, toolName: "read_stock", input: orgId,
      projectionSpec: spec, preStateDigest: read.postStateDigest, ...read,
    });
  }
  const entries = TraceRecorder.fromNdjson(recorder.toNdjson());
  const verification = verifyTraceChain(entries);
  const replay = await replayTrace(entries, async entry => {
    if (entry.toolName !== "read_stock" || entry.input !== entry.orgId) {
      throw new Error("Unexpected stock read.");
    }
    return readStock(entry.orgId);
  });
  const passed = grounded && clean.totalChecks > 0 && clean.failedChecks === 0
    && seeded.findings.some(finding => finding.kind === "TENANT_LEAK")
    && verification.valid && replay.deterministic && replay.matchedEntries === 2;
  return { passed, projection, parity: { clean, seeded }, trace: { verification, replay } };
}

export function formatDemo({ passed, projection, parity, trace }: Awaited<ReturnType<typeof runDemo>>) {
  const field = projection.fields[0]!;
  return [
    `Projection   ${projection.orgId}: ${field.formatted} units from ${field.citation.sourceRecordIds.join(", ")}`,
    `Parity       ${parity.clean.passedChecks}/${parity.clean.totalChecks} clean checks passed`,
    `Seeded drift ${[...new Set(parity.seeded.findings.map(f => f.kind))].join(", ") || "none detected"}`,
    `Trace        ${trace.verification.checkedEntries} entries checked, valid=${trace.verification.valid}`,
    `Replay       ${trace.replay.matchedEntries}/${trace.replay.replayedEntries} entries matched`,
    `Demo         ${passed ? "passed" : "failed"}`,
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runDemo();
  console.log(formatDemo(result));
  process.exitCode = result.passed ? 0 : 1;
}
