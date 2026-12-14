#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import {
  projectCard, TraceRecorder, verifyTraceChain,
  type JsonObject, type JsonValue, type ProjectionCardSpec, type ProjectionFieldSpec, type TenantRecord, type TraceVerificationResult,
} from "./index.js";
import { formatDemo, referenceParity, runDemo, type SeedBug } from "../examples/demo.js";

const usage = `Usage: mcp-wire-parity <command> [options]

  demo [--json]
      Project a tenant's records, compare REST and MCP, then verify and replay a trace.
  parity [--seed-bug <bug>] [--json]
      Compare the in-memory reference backends. Default bug: none.
      Bugs: none, cross_tenant_leak, role_escalation, numeric_drift, post_state_drift
  project --spec <json-file> --records <json-file> --org <orgId> [--json]
      Evaluate a card specification over a JSON array of records and print its citations.
  verify-trace --file <ndjson-file> [--hmac-secret <secret>] [--json]
      Verify one JSON trace entry per line, optionally checking its HMAC.

  --help, -h   Show this help.
  --json       Write a machine-readable result to stdout.

Exit codes: 0 success, 1 failed verification or drift, 2 invalid arguments or input.`;

const optionsByCommand = new Map<string, string[]>([
  ["demo", []],
  ["parity", ["--seed-bug"]],
  ["project", ["--spec", "--records", "--org"]],
  ["verify-trace", ["--file", "--hmac-secret"]],
]);

function parseOptions(command: string, args: string[]) {
  const allowed = optionsByCommand.get(command);
  if (!allowed) throw new Error("Unknown command. Run --help for usage.");
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const key = args[i]!;
    if (options.has(key)) throw new Error(`Duplicate option ${key}.`);
    if (key === "--json") {
      options.set(key, "true");
      continue;
    }
    if (!allowed.includes(key)) throw new Error(`Unexpected argument for ${command}. Run --help for usage.`);
    const value = args[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}.`);
    options.set(key, value);
  }
  return options;
}

function required(options: Map<string, string>, key: string) {
  const value = options.get(key);
  if (!value) throw new Error(`Missing required option ${key}.`);
  return value;
}

function readJson(path: string): JsonValue {
  const contents = readFileSync(resolve(path), "utf8");
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error(`Invalid JSON in ${path}.`);
  }
}

function isObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readSpec(path: string): ProjectionCardSpec {
  const spec = readJson(path);
  if (!isObject(spec) || typeof spec.id !== "string" || typeof spec.title !== "string"
    || !Array.isArray(spec.fields) || (spec.filterExpr !== undefined && typeof spec.filterExpr !== "string")) {
    throw new Error("Expected a card spec with a string id, title, optional filterExpr, and fields array.");
  }
  const fields = spec.fields.map<ProjectionFieldSpec>((field, i) => {
    if (!isObject(field) || typeof field.key !== "string" || typeof field.label !== "string"
      || typeof field.expr !== "string") {
      throw new Error(`Expected string key, label, and expr in fields[${i}].`);
    }
    const { key, label, expr, format } = field;
    if (format !== undefined && format !== "plain" && format !== "currency_usd"
      && format !== "percent" && format !== "integer") {
      throw new Error(`Unknown format in fields[${i}].`);
    }
    return { key, label, expr, format };
  });
  return { id: spec.id, title: spec.title, filterExpr: spec.filterExpr, fields };
}

function isRecord(value: JsonValue): value is TenantRecord {
  return isObject(value) && typeof value.id === "string" && typeof value.orgId === "string";
}

function verifyFile(path: string, hmacSecret?: string): TraceVerificationResult {
  const contents = readFileSync(resolve(path), "utf8");
  try {
    return verifyTraceChain(TraceRecorder.fromNdjson(contents), { hmacSecret });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Invalid NDJSON trace.";
    return { valid: false, checkedEntries: 0, errors: [{ seq: 0, reason }] };
  }
}

function seedBug(value = "none"): SeedBug {
  switch (value) {
    case "none":
    case "cross_tenant_leak":
    case "role_escalation":
    case "numeric_drift":
    case "post_state_drift":
      return value;
    default:
      throw new Error("Unknown --seed-bug value. Run --help for the list.");
  }
}

async function main([command, ...args]: string[]) {
  if (!command || command === "--help" || command === "-h") {
    console.log(usage);
    return 0;
  }
  const options = parseOptions(command, args);
  const json = options.has("--json");
  switch (command) {
    case "demo": {
      const demo = await runDemo();
      console.log(json ? JSON.stringify(demo) : formatDemo(demo));
      return demo.passed ? 0 : 1;
    }
    case "parity": {
      const report = await referenceParity(seedBug(options.get("--seed-bug")));
      if (json) {
        console.log(JSON.stringify(report));
      } else {
        console.log(`${report.passedChecks}/${report.totalChecks} parity checks passed. ${report.failedChecks} failed.`);
        for (const finding of report.findings) {
          console.log(`${finding.kind}  ${finding.operationId} (${finding.actorRole})  ${finding.message}`);
        }
      }
      return report.failedChecks === 0 ? 0 : 1;
    }
    case "project": {
      const spec = readSpec(required(options, "--spec"));
      const records = readJson(required(options, "--records"));
      if (!Array.isArray(records) || !records.every(isRecord)) {
        throw new Error("Expected --records to contain an array of records with string id and orgId.");
      }
      const card = projectCard(spec, records, required(options, "--org"));
      console.log(JSON.stringify(card, null, json ? undefined : 2));
      return 0;
    }
    case "verify-trace": {
      const result = verifyFile(required(options, "--file"), options.get("--hmac-secret"));
      if (json) {
        console.log(JSON.stringify(result));
      } else {
        console.log(`Trace ${result.valid ? "valid" : "invalid"}. Checked ${result.checkedEntries} entries.`);
        for (const error of result.errors) console.log(`Entry ${error.seq}: ${error.reason}`);
      }
      return result.valid ? 0 : 1;
    }
    default:
      throw new Error("Unknown command. Run --help for usage.");
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(process.argv.includes("--json") ? JSON.stringify({ error: message }) : message);
  process.exitCode = 2;
}
