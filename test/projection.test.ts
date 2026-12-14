import assert from "node:assert/strict";
import test from "node:test";
import type { ProjectionCardSpec, TenantRecord } from "../src/types.js";
import {
  canonicalJsonStringify, evaluateExpression, parseExpression, projectCard, ProjectionSecurityError, sha256Hex,
} from "../src/projection/index.js";

const value = (expr: string, env: Record<string, unknown> = {}) => evaluateExpression(expr, env).value;
const rows: TenantRecord[] = [
  { orgId: "a", id: "a1", status: "active", price: 10.25, qty: 2 },
  { orgId: "b", id: "b1", status: "active", price: 900, qty: 5 },
  { orgId: "a", id: "a2", status: "closed", price: 20, qty: 1 },
  { orgId: "a", id: "a3", status: "active", price: 1.5, qty: 4 },
];
const card: ProjectionCardSpec = {
  id: "revenue", title: "Active revenue", filterExpr: "status == 'active' && record.qty > 0",
  fields: [
    { key: "total", label: "Total", expr: "sum(records.price * records.qty)", format: "currency_usd" },
    { key: "count", label: "Orders", expr: "count(records)", format: "integer" },
    { key: "first", label: "First", expr: "records[0].id" },
  ],
};

test("precedence, associativity, literals, grouping and numeric indexing", () => {
  for (const [expr, expected] of [
    ["20 / 2 / 2 + 8 % 3 * -2", 1], ["-(1 + 2) * -3", 9], ["2e2 - 1.25e+1", 187.5],
    ["false ? 0 : true ? 1 : 2", 1], ["true || false && false", true],
    ["1 + 2 * 3 >= 7 && 1 != '1' && 8 > 7 && 7 <= 7 && 6 < 7", true],
    ['["a", [true, null], "b"][1][1]', null], ["[4, 5][2 - 1]", 5],
    ['"a\\n\\u00e9"', "a\né"], ["'can\\'t'", "can't"], ["']'", "]"], ["'+'", "+"],
    ["[1,2] == [1,2]", true], ["!false && !null", true],
  ] as const) assert.deepEqual(value(expr), expected, expr);
  assert.equal(parseExpression("a.b").kind, "member");
  assert.equal(value("missing"), null);
  assert.equal(value("[1][9]"), null);
});

test("short-circuiting skips unselected work but validates all syntax", () => {
  assert.equal(value("false && (1 / 0)"), false);
  assert.equal(value("true || (1 / 0)"), true);
  assert.equal(value("false ? (1 / 0) : 42"), 42);
  assert.equal(value("coalesce(null, false, 1 / 0)"), false);
  assert.equal(value("coalesce(null, null)"), null);
  assert.throws(() => parseExpression("true ? 1 : unknownFn()"), ProjectionSecurityError);
});

test("built-ins and array columns work through the public evaluator", () => {
  for (const [expr, expected] of [
    ["sum(pluck(where(records, 'status', 'closed'), 'price'))", 20],
    ["avg([2,3,4])", 3], ["min(4, 1, 7)", 1], ["max([-9,-8])", -8],
    ["sum([])", 0], ["avg([])", null], ["min([])", null], ["max([])", null],
    ["count(where(records, 'orgId', 'b'))", 1], ["round(2.375, 2)", 2.38],
    ["round(3.7) + floor(2.8) + ceil(-2.8) + abs(-3)", 7],
    ["concat(upper('ab'), lower('CD'), 3)", "ABcd3"], ["len('text')", 4],
    ["len([1, 2])", 2], ["len(records[0])", 5], ["formatCurrency(-1234.5)", "-$1,234.50"],
    ["records.qty", [2, 5, 1, 4]], ["3 * [2,3] - 1", [5, 8]],
  ] as const) assert.deepEqual(value(expr, { records: rows }), expected, expr);
});

test("tenant restriction precedes filters, fields, counts, and provenance", () => {
  const output = projectCard(card, rows, "a");
  assert.deepEqual([output.orgId, output.specId, output.title, output.matchedRecordCount],
    ["a", "revenue", "Active revenue", 2]);
  assert.deepEqual(output.fields.map(f => [f.value, f.formatted]), [[26.5, "$26.50"], [2, "2"], ["a1", "a1"]]);
  const hash = sha256Hex(canonicalJsonStringify(rows.filter(r => r.orgId === "a")));
  assert.equal(output.sourceSnapshotSha256, hash);
  for (const [i, field] of output.fields.entries()) {
    assert.deepEqual(field.citation, {
      fieldKey: field.key, expr: card.fields[i]!.expr, sourceRecordIds: ["a1", "a3"], sourceSnapshotSha256: hash,
    });
  }
  assert.ok(output.evalStepsUsed > 0);
  assert.deepEqual(projectCard(card, rows.filter(r => r.orgId !== "b"), "a"), output);
  const change = rows.map(r => r.id === "a2" ? { ...r, price: 0 } : r);
  assert.notEqual(projectCard(card, change, "a").sourceSnapshotSha256, hash);
  const absent = projectCard(card, rows, "A");
  assert.deepEqual(absent.fields.map(f => f.value), [0, 0, null]);
  assert.ok(absent.fields.every(f => f.citation.sourceRecordIds.length === 0));
  assert.equal(absent.sourceSnapshotSha256, sha256Hex("[]"));
  // This filter would fail immediately if it saw a foreign record.
  const guarded = { ...card, filterExpr: "orgId == 'a' ? true : 1 / 0" };
  assert.equal(projectCard(guarded, rows, "a").matchedRecordCount, 3);
  const foreign = { orgId: "b", id: "foreign", get payload(): string { throw Error("foreign payload read"); } };
  assert.deepEqual(projectCard(card, [foreign, ...rows], "a"), output);
});

test("snapshot hashing sorts nested object keys, preserves array order and uses UTF-8", () => {
  const data = { "2": true, z: [2, 1], "10": { é: "é", a: -0 } };
  assert.equal(canonicalJsonStringify(data), '{"10":{"a":0,"é":"é"},"2":true,"z":[2,1]}');
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex("é"), "4a99557e4033c3539de2eb65472017cad5f9557f7a0625a09f1c3f6e2ba69c4c");
  const permuted = rows.map(r => Object.fromEntries(Object.entries(r).reverse()) as TenantRecord);
  assert.deepEqual(projectCard(card, rows, "a"), projectCard(card, permuted, "a"));
  assert.notEqual(projectCard(card, rows, "a").sourceSnapshotSha256,
    projectCard(card, [...rows].reverse(), "a").sourceSnapshotSha256);
});

test("formats ratios, grouped integers, plain text and canonical structured results", () => {
  const spec: ProjectionCardSpec = { id: "", title: "", fields: [
    { key: "p", label: "", expr: "0.125", format: "percent" },
    { key: "i", label: "", expr: "1234.8", format: "integer" },
    { key: "s", label: "", expr: "'hello'", format: "plain" },
    { key: "j", label: "", expr: "[true, null]" },
  ] };
  assert.deepEqual(projectCard(spec, [], "").fields.map(f => f.formatted), ["12.5%", "1,235", "hello", "[true,null]"]);
});

test("forbidden names are rejected statically in live and dead branches and dynamically as fields", () => {
  for (const key of ["__proto__", "prototype", "constructor", "toString", "valueOf", "__defineGetter__",
    "globalThis", "process", "require", "eval", "Function"]) {
    for (const expr of [key, `false && row.${key}`, `${key}()`, `pluck([], '${key}')`, `where([], '${key}', 0)`]) {
      assert.throws(() => parseExpression(expr), ProjectionSecurityError, expr);
    }
    for (const expr of ["pluck([], key)", "where([], key, 0)", "row[key]"]) {
      assert.throws(() => value(expr, { row: [], key }), ProjectionSecurityError);
    }
  }
  assert.throws(() => value("pluck([], concat('con', 'structor'))"), ProjectionSecurityError);
  assert.throws(() => projectCard({ ...card, filterExpr: "record.constructor" }, [], "a"), ProjectionSecurityError);
});

test("object reads use own data descriptors and returned structures are detached", () => {
  let hits = 0;
  const row = { get denied() { hits++; return 123; } };
  for (const expr of ["row.denied", "row", "pluck([row], 'denied')"]) {
    assert.throws(() => value(expr, { row }), ProjectionSecurityError);
  }
  assert.throws(() => value("x", { get x() { hits++; return 123; } }), ProjectionSecurityError);
  const arr = [1];
  Object.defineProperty(arr, 0, { get() { hits++; return 2; } });
  assert.throws(() => value("arr[0]", { arr }), ProjectionSecurityError);
  assert.equal(hits, 0);
  assert.equal(value("row.hasOwnProperty", { row: {} }), null);
  const hidden = Object.defineProperty({}, "amount", { value: 90 });
  assert.equal(value("row.amount", { row: hidden }), null);
  const tagged = Object.assign([1], { extra: 10 });
  assert.deepEqual(value("pluck(items, 'extra')", { items: [tagged] }), [null]);
  assert.throws(() => value("fn", { fn: () => 1 }), ProjectionSecurityError);
  const record = { nested: [1] };
  const copy = value("record", { record }) as typeof record;
  copy.nested.push(2);
  assert.deepEqual(record.nested, [1]);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  for (const invalid of [cyclic, undefined, Infinity, NaN, 1n, new Date(), [, 1]]) {
    assert.throws(() => canonicalJsonStringify(invalid), ProjectionSecurityError);
  }
});

test("all bounds enforce exact limits and include data traversal and cumulative card work", () => {
  assert.deepEqual(evaluateExpression("1+2", {}, { maxExprLength: 3, maxAstDepth: 2, maxEvalSteps: 3 }), { value: 3, stepsUsed: 3 });
  assert.throws(() => evaluateExpression("1+2", {}, { maxEvalSteps: 2 }), ProjectionSecurityError);
  for (const expr of [" ".repeat(512) + "1", "(".repeat(25) + "1" + ")".repeat(25), "!".repeat(16) + "1",
    Array(17).fill("1").join("+"), "a" + ".x".repeat(16)]) {
    assert.throws(() => parseExpression(expr), ProjectionSecurityError);
  }
  assert.throws(() => value("1" + " ".repeat(512)), ProjectionSecurityError);
  for (const arg of [-1, NaN, Infinity, 1.5]) assert.throws(() => parseExpression("1", { maxAstDepth: arg }), ProjectionSecurityError);
  assert.throws(() => evaluateExpression("sum(records)", { records: Array(50).fill(1) }, { maxEvalSteps: 20 }), ProjectionSecurityError);
  assert.throws(() => evaluateExpression("count(records)", { records: rows }, { maxRecords: 3 }), ProjectionSecurityError);
  assert.throws(() => evaluateExpression("rows[0]", { rows }, { maxRecords: 3 }), ProjectionSecurityError);
  assert.throws(() => projectCard(card, Array(10001).fill(rows[0]), "a"), ProjectionSecurityError);
  assert.throws(() => evaluateExpression("sum(rows)", { rows: Array(10000).fill(1) }), ProjectionSecurityError);
  assert.throws(() => projectCard(card, rows, "a", { maxRecords: 3 }), ProjectionSecurityError);
  assert.throws(() => projectCard(card, rows, "a", { maxEvalSteps: 8 }), ProjectionSecurityError);
  const budget = projectCard(card, rows, "a").evalStepsUsed;
  assert.equal(projectCard(card, rows, "a", { maxEvalSteps: budget }).evalStepsUsed, budget);
  assert.throws(() => projectCard(card, rows, "a", { maxEvalSteps: budget - 1 }), ProjectionSecurityError);
});

test("malformed syntax, invalid indexing and non-finite arithmetic fail closed", () => {
  for (const expr of ["", "1 2", "1.", "01", "1e", "1e999", "a()", "sum()", "sum([1,])", "['x'",
    "'unterminated", "'\\x41'", "[]['length']", "[0][-1]", "[0][0.5]", "1 === 1", "1 / -0", "2 % 0",
    "1e308 * 2", "true + 1", "[1,2] * [3]", "row.method()", "(()=>1)()", "({})", "new Function('')"]) {
    assert.throws(() => value(expr), ProjectionSecurityError, expr);
  }
});

test("deterministic generated expressions agree with an independent arithmetic oracle", () => {
  let state = 142857;
  function pick(n: number): number {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state >>> 8) % n;
  }
  function expression(depth: number): [string, number] {
    if (!depth || pick(3) === 0) {
      const n = pick(15);
      return [String(n), n];
    }
    const [left, a] = expression(depth - 1);
    const [right, b] = expression(depth - 1);
    const op = ["+", "-", "*"][pick(3)]!;
    return [`(${left}${op}${right})`, op === "+" ? a + b : op === "-" ? a - b : a * b];
  }
  for (let i = 0; i < 500; i++) {
    const [source, expected] = expression(4);
    assert.equal(value(source), expected, source);
    const at = pick(source.length + 1);
    const mutated = source.slice(0, at) + "@" + source.slice(at);
    assert.throws(() => parseExpression(mutated), ProjectionSecurityError, mutated);
  }
});
