import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TraceRecorder, type ParitySuiteReport } from "../src/index.js";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
function run(...args: string[]) {
  return execFileSync(process.execPath, [cli, ...args], { encoding: "utf8", stdio: "pipe" });
}

function failedOutput(expectedStatus: number, ...args: string[]): string {
  try {
    run(...args);
  } catch (error) {
    const failure = error as SpawnSyncReturns<string>;
    assert.equal(failure.status, expectedStatus, failure.stderr);
    return failure.stdout;
  }
  assert.fail(`Expected an exit status of ${expectedStatus}.`);
}

test("demo projects the scoped sum, detects the seeded leak, and replays both reads", () => {
  const { passed, projection, parity, trace } = JSON.parse(run("demo", "--json"));
  assert.equal(passed, true);
  assert.equal(projection.fields[0].value, 8);
  assert.deepEqual(projection.fields[0].citation.sourceRecordIds.toSorted(), ["bin-1", "bin-2"]);
  assert.equal(parity.clean.failedChecks, 0);
  assert.ok(parity.seeded.failedChecks > 0);
  assert.equal(trace.verification.valid, true);
  assert.equal(trace.replay.deterministic, true);
  assert.equal(trace.replay.matchedEntries, 2);
});

test("clean reference parity exits successfully", () => {
  const report: ParitySuiteReport = JSON.parse(run("parity", "--seed-bug", "none", "--json"));
  assert.ok(report.totalChecks > 0);
  assert.equal(report.passedChecks, report.totalChecks);
  assert.equal(report.failedChecks, 0);
});

test("cross-tenant drift exits 1 with a tenant leak finding on stdout", () => {
  const report: ParitySuiteReport = JSON.parse(failedOutput(1, "parity", "--seed-bug", "cross_tenant_leak", "--json"));
  assert.ok(report.failedChecks > 0);
  assert.ok(report.findings.some(f => f.kind === "TENANT_LEAK" && f.actorRole === "cross_tenant"));
});

test("help lists every command and supports the short spelling", () => {
  const help = run("--help");
  for (const command of ["demo", "parity", "project", "verify-trace"]) {
    assert.ok(help.includes(command));
  }
  assert.equal(run("-h"), help);
});

test("project reads both files and includes scoped citations", t => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-wire-project-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const spec = join(dir, "card.json");
  const records = join(dir, "records.json");
  writeFileSync(spec, JSON.stringify({
    id: "total", title: "Total", fields: [{ key: "n", label: "Count", expr: "count(records)" }],
  }));
  writeFileSync(records, JSON.stringify([{ id: "a", orgId: "one" }, { id: "b", orgId: "two" }]));
  const card = JSON.parse(run("project", "--spec", spec, "--records", records, "--org", "two", "--json"));
  assert.equal(card.fields[0].value, 1);
  assert.deepEqual(card.fields[0].citation.sourceRecordIds, ["b"]);
  assert.match(card.fields[0].citation.sourceSnapshotSha256, /^[0-9a-f]{64}$/);
});

test("verify-trace checks signatures and rejects modified entries", t => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-wire-trace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "audit.ndjson");
  const secret = "cli-test-secret";
  const recorder = new TraceRecorder({ hmacSecret: secret });
  const entry = recorder.record({
    actorId: "reader", orgId: "one", toolName: "count", policyDecision: "allow",
    input: null, output: 1, preStateDigest: "fixture", postStateDigest: "fixture",
  });
  writeFileSync(path, recorder.toNdjson());
  const args = ["verify-trace", "--file", path, "--json", "--hmac-secret"];
  assert.equal(JSON.parse(run(...args, secret)).valid, true);
  assert.equal(JSON.parse(failedOutput(1, ...args, "other-key")).valid, false);
  writeFileSync(path, JSON.stringify({ ...entry, output: 2 }) + "\n");
  assert.equal(JSON.parse(failedOutput(1, ...args, secret)).valid, false);
});
