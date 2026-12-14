import type { JsonValue, ProjectionBounds } from "../types.js";
import type { AstNode } from "./parser.js";
import { allowName, element, encodeJson, finite, jsonValue, own, reject } from "./safety.js";

export const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

function numeric(v: JsonValue): number {
  return typeof v === "number" ? v : reject("Expected a number");
}
function string(v: JsonValue): string {
  return typeof v === "string" ? v : reject("Expected a string");
}
function array(v: JsonValue): JsonValue[] {
  return Array.isArray(v) ? v : reject("Expected an array");
}
function arithmetic(op: string, x: number, y: number): number {
  switch (op) {
    case "+": return finite(x + y);
    case "-": return finite(x - y);
    case "*": return finite(x * y);
    case "/": return y === 0 ? reject("Division by zero") : finite(x / y);
    case "%": return y === 0 ? reject("Remainder by zero") : finite(x % y);
    default: return reject("Unknown arithmetic operator");
  }
}
function property(value: JsonValue, key: string): JsonValue {
  // The caller has validated key, either statically or after evaluating a field argument.
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    if (key === "length") return value.length;
    const index = Number(key);
    return Number.isSafeInteger(index) && index >= 0 && index < value.length && String(index) === key
      ? element(value, index) : null;
  }
  return jsonValue(own(value, key));
}

export class Evaluator {
  stepsUsed = 0;
  constructor(private readonly config: Required<ProjectionBounds>) {}

  private spend(n = 1): void {
    if (n > this.config.maxEvalSteps - this.stepsUsed) reject("Exceeded maxEvalSteps");
    this.stepsUsed += n;
  }
  private dataset(v: JsonValue): JsonValue[] {
    const items = array(v);
    if (items.length > this.config.maxRecords) reject("Exceeded maxRecords");
    return items;
  }
  // Detach structured results from caller-owned data. Charge every visited value,
  // including repeated references, before producing the public result.
  result(v: JsonValue): JsonValue {
    if (v === null || typeof v !== "object") return v;
    return JSON.parse(encodeJson(v, () => this.spend())) as JsonValue;
  }
  private equal(a: JsonValue, b: JsonValue): boolean {
    if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return a === b;
    const charge = () => this.spend();
    return encodeJson(a, charge) === encodeJson(b, charge);
  }
  private binary(op: string, a: JsonValue, b: JsonValue): JsonValue {
    if (op === "==" || op === "!=") return this.equal(a, b) === (op === "==");
    if (["<", "<=", ">", ">="].includes(op)) {
      if (!((typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string"))) {
        reject("Comparison requires two numbers or two strings");
      }
      switch (op) {
        case "<": return a < b;
        case "<=": return a <= b;
        case ">": return a > b;
        default: return a >= b;
      }
    }
    if (!Array.isArray(a) && !Array.isArray(b)) return arithmetic(op, numeric(a), numeric(b));
    const n = Array.isArray(a) ? a.length : array(b).length;
    if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) reject("Column lengths differ");
    this.spend(n);
    const result = [];
    for (let i = 0; i < n; i++) {
      result.push(arithmetic(op, numeric(Array.isArray(a) ? element(a, i) : a), numeric(Array.isArray(b) ? element(b, i) : b)));
    }
    return result;
  }
  private aggregate(name: string, args: JsonValue[]): JsonValue {
    const items = args.length === 1 && Array.isArray(args[0]) ? this.dataset(args[0]) : args;
    this.spend(items.length);
    if (!items.length) return name === "sum" ? 0 : null;
    let total = 0;
    for (let i = 0; i < items.length; i++) {
      const n = numeric(element(items, i));
      if (name === "min") total = i === 0 ? n : Math.min(total, n);
      else if (name === "max") total = i === 0 ? n : Math.max(total, n);
      else total = finite(total + n);
    }
    return name === "avg" ? total / items.length : total;
  }
  private call(name: string, args: JsonValue[]): JsonValue {
    const first = args[0]!;
    switch (name) {
      case "sum": case "avg": case "min": case "max": return this.aggregate(name, args);
      case "count": return this.dataset(first).length;
      case "len": {
        if (typeof first === "string" || Array.isArray(first)) return first.length;
        if (first !== null && typeof first === "object") return Object.keys(first).length;
        return reject("len expects a string, array or object");
      }
      case "abs": return Math.abs(numeric(first));
      case "ceil": return Math.ceil(numeric(first));
      case "floor": return Math.floor(numeric(first));
      case "round": {
        const n = numeric(first);
        const digits = args.length === 2 ? numeric(args[1]!) : 0;
        if (!Number.isInteger(digits) || digits < 0 || digits > 100) reject("Invalid round precision");
        return digits === 0 ? Math.round(n) : Number(n.toFixed(digits));
      }
      case "formatCurrency": return usd.format(numeric(first));
      case "lower": case "upper": {
        const s = string(first);
        this.spend(Math.ceil(s.length / 1024));
        return name === "lower" ? s.toLowerCase() : s.toUpperCase();
      }
      case "concat": {
        const strings = args.map(v => {
          if (v !== null && typeof v === "object") reject("concat expects primitive values");
          const s = String(v);
          this.spend(Math.ceil(s.length / 1024));
          return s;
        });
        return strings.join("");
      }
      case "pluck": case "where": {
        const items = this.dataset(first);
        const key = string(args[1]!);
        allowName(key);
        this.spend(items.length);
        const result = [];
        for (let i = 0; i < items.length; i++) {
          const row = element(items, i);
          const field = property(row, key);
          if (name === "pluck") result.push(field);
          else if (this.equal(field, args[2]!)) result.push(row);
        }
        return result;
      }
      default: return reject("Unknown function: " + name);
    }
  }
  evaluate(tree: AstNode, lookup: (name: string) => JsonValue): JsonValue {
    const visit = (node: AstNode): JsonValue => {
      this.spend();
      switch (node.kind) {
        case "literal": return node.value;
        case "identifier": return lookup(node.name);
        case "array": return node.items.map(visit);
        case "conditional": return visit(node.condition) ? visit(node.yes) : visit(node.no);
        case "unary": {
          const x = visit(node.operand);
          return node.op === "!" ? !x : -numeric(x);
        }
        case "binary": {
          const a = visit(node.left);
          if (node.op === "&&") return Boolean(a) && Boolean(visit(node.right));
          if (node.op === "||") return Boolean(a) || Boolean(visit(node.right));
          return this.binary(node.op, a, visit(node.right));
        }
        case "index": {
          const items = array(visit(node.object));
          const i = numeric(visit(node.index));
          if (!Number.isSafeInteger(i) || i < 0) reject("Expected a nonnegative integer index");
          return i < items.length ? element(items, i) : null;
        }
        case "member": {
          const object = visit(node.object);
          if (!Array.isArray(object)) return property(object, node.key);
          if (node.key === "length") return object.length;
          this.spend(object.length);
          const result = [];
          for (let i = 0; i < object.length; i++) result.push(property(element(object, i), node.key));
          return result;
        }
        case "call": {
          if (node.name === "coalesce") {
            for (const arg of node.args) {
              const v = visit(arg);
              if (v !== null) return v;
            }
            return null;
          }
          return this.call(node.name, node.args.map(visit));
        }
      }
    };
    try {
      return visit(tree);
    } catch (error) {
      if (error instanceof RangeError) reject("Expression exceeds evaluator capacity");
      throw error;
    }
  }
}
