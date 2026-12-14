import { createHash } from "node:crypto";
import type {
  JsonValue, ProjectedCard, ProjectionBounds, ProjectionCardSpec, ProjectionFieldSpec, TenantRecord,
} from "../types.js";
import { Evaluator, usd } from "./evaluator.js";
import { parseExpression } from "./parser.js";
import { element, encodeJson, jsonValue, limits, own, reject } from "./safety.js";

export { parseExpression };
export type { AstNode } from "./parser.js";
export { ProjectionSecurityError } from "./safety.js";

export function canonicalJsonStringify(value: unknown): string {
  return encodeJson(value);
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function evaluateExpression(expr: string, env: Record<string, unknown>, bounds?: ProjectionBounds): {
  value: JsonValue; stepsUsed: number;
} {
  const config = limits(bounds);
  const tree = parseExpression(expr, config);
  const evaluator = new Evaluator(config);
  const value = evaluator.evaluate(tree, name => {
    const input = jsonValue(own(env, name));
    if (Array.isArray(input) && input.length > config.maxRecords) reject("Exceeded maxRecords");
    return input;
  });
  return { value: evaluator.result(value), stepsUsed: evaluator.stepsUsed };
}

const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
function format(value: JsonValue, hint: ProjectionFieldSpec["format"]): string {
  if (!hint || hint === "plain" || value === null) {
    return typeof value === "string" ? value : canonicalJsonStringify(value);
  }
  if (typeof value !== "number") reject("Numeric display format requires a number");
  switch (hint) {
    case "currency_usd": return usd.format(value);
    case "percent": return percent.format(value);
    case "integer": return integer.format(value);
    default: return reject("Unknown display format");
  }
}

export function projectCard(
  spec: ProjectionCardSpec, allRecords: TenantRecord[], orgId: string, bounds?: ProjectionBounds,
): ProjectedCard {
  const config = limits(bounds);
  if (typeof orgId !== "string") reject("Expected a string orgId");
  if (!Array.isArray(allRecords) || allRecords.length > config.maxRecords) reject("Invalid dataset or maxRecords exceeded");
  const scoped: TenantRecord[] = [];
  for (let i = 0; i < allRecords.length; i++) {
    const row = element(allRecords, i);
    if (row === null || typeof row !== "object" || Array.isArray(row)) reject("Invalid tenant record");
    if (own(row, "orgId") !== orgId) continue;
    if (typeof own(row, "id") !== "string") reject("Expected a string record id");
    scoped.push(row as TenantRecord);
  }
  const sourceSnapshotSha256 = sha256Hex(canonicalJsonStringify(scoped));
  const filter = spec.filterExpr === undefined ? undefined : parseExpression(spec.filterExpr, config);
  const evaluator = new Evaluator(config);
  const matched = filter ? scoped.filter(row => evaluator.evaluate(filter, name =>
    name === "record" ? row : jsonValue(own(row, name)))) : scoped;
  const sourceRecordIds = matched.map(row => row.id);
  const projected = spec.fields.map(field => {
    const tree = parseExpression(field.expr, config);
    const value = evaluator.result(evaluator.evaluate(tree, name => name === "records" ? matched : null));
    return {
      key: field.key, label: field.label, value, formatted: format(value, field.format),
      citation: { fieldKey: field.key, expr: field.expr, sourceRecordIds, sourceSnapshotSha256 },
    };
  });
  return {
    specId: spec.id, title: spec.title, orgId, matchedRecordCount: matched.length,
    sourceSnapshotSha256, fields: projected, evalStepsUsed: evaluator.stepsUsed,
  };
}
