import type { JsonPrimitive, ProjectionBounds } from "../types.js";
import { allowName, finite, limits, reject } from "./safety.js";

export type AstNode =
  | { kind: "literal"; value: JsonPrimitive }
  | { kind: "identifier"; name: string }
  | { kind: "array"; items: AstNode[] }
  | { kind: "unary"; op: string; operand: AstNode }
  | { kind: "binary"; op: string; left: AstNode; right: AstNode }
  | { kind: "conditional"; condition: AstNode; yes: AstNode; no: AstNode }
  | { kind: "member"; object: AstNode; key: string }
  | { kind: "index"; object: AstNode; index: AstNode }
  | { kind: "call"; name: string; args: AstNode[] };

type Token = { kind: "name" | "number" | "string" | "symbol" | "end"; text: string; at: number };
const number = /(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const name = /[A-Za-z_$][A-Za-z0-9_$]*/y;
const escapes = new Map(Object.entries({ n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "'": "'", '"': '"', "\\": "\\", "/": "/" }));

class Lexer {
  private offset = 0;
  constructor(private readonly source: string) {}

  next(): Token {
    const s = this.source;
    while (this.offset < s.length && /\s/.test(s[this.offset]!)) this.offset++;
    const at = this.offset;
    if (at === s.length) return { kind: "end", text: "", at };
    const c = s[at]!;
    if (c === '"' || c === "'") {
      this.offset++;
      let text = "";
      while (this.offset < s.length) {
        const ch = s[this.offset++]!;
        if (ch === c) return { kind: "string", text, at };
        if (ch < " ") reject("Control character in string at " + at);
        if (ch !== "\\") { text += ch; continue; }
        const escape = s[this.offset++]!;
        if (escape === "u") {
          const hex = s.slice(this.offset, this.offset + 4);
          if (!/^[0-9a-f]{4}$/i.test(hex)) reject("Invalid Unicode escape at " + at);
          text += String.fromCharCode(parseInt(hex, 16));
          this.offset += 4;
        } else {
          text += escapes.get(escape) ?? reject("Invalid string escape at " + at);
        }
      }
      reject("Unterminated string at " + at);
    }
    for (const [kind, re] of [["number", number], ["name", name]] as const) {
      re.lastIndex = at;
      const match = re.exec(s);
      if (match) {
        this.offset = re.lastIndex;
        return { kind, text: match[0], at };
      }
    }
    const pair = s.slice(at, at + 2);
    const text = ["==", "!=", "<=", ">=", "&&", "||"].includes(pair) ? pair : c;
    if (text.length === 1 && !"+-*/%!<>?:.,()[]".includes(c)) reject("Unexpected token at " + at);
    this.offset += text.length;
    return { kind: "symbol", text, at };
  }
}

const precedence = new Map([
  ["||", 1], ["&&", 2], ["==", 3], ["!=", 3], ["<", 4], [">", 4], ["<=", 4], [">=", 4],
  ["+", 5], ["-", 5], ["*", 6], ["/", 6], ["%", 6],
]);

class Parser {
  private token: Token;
  constructor(private readonly lexer: Lexer, private readonly maxDepth: number) {
    this.token = lexer.next();
  }
  private advance(): Token {
    const token = this.token;
    this.token = this.lexer.next();
    return token;
  }
  private take(symbol: string): boolean {
    if (this.token.kind !== "symbol" || this.token.text !== symbol) return false;
    this.advance();
    return true;
  }
  private expect(symbol: string): void {
    if (!this.take(symbol)) reject("Expected " + symbol + " at " + this.token.at);
  }
  parse(): AstNode {
    const tree = this.expression(0, 1);
    if (this.token.kind !== "end") reject("Trailing token at " + this.token.at);
    return tree;
  }
  // Precedence climbing parses the left-associative operators in a loop.
  private expression(min: number, depth: number): AstNode {
    if (depth > this.maxDepth) reject("Expression nesting exceeds maxAstDepth");
    let node = this.primary(depth);
    while (this.token.kind === "symbol") {
      const op = this.token.text;
      const rank = precedence.get(op);
      if (rank === undefined || rank < min) break;
      this.advance();
      node = { kind: "binary", op, left: node, right: this.expression(rank + 1, depth + 1) };
    }
    if (min === 0 && this.take("?")) {
      const yes = this.expression(0, depth + 1);
      this.expect(":");
      node = { kind: "conditional", condition: node, yes, no: this.expression(0, depth + 1) };
    }
    return node;
  }
  private list(end: string, depth: number): AstNode[] {
    const items: AstNode[] = [];
    if (this.take(end)) return items;
    do { items.push(this.expression(0, depth + 1)); } while (this.take(","));
    this.expect(end);
    return items;
  }
  private primary(depth: number): AstNode {
    const token = this.advance();
    let node: AstNode;
    if (token.kind === "number") node = { kind: "literal", value: finite(Number(token.text)) };
    else if (token.kind === "string") node = { kind: "literal", value: token.text };
    else if (token.kind === "name") {
      if (["true", "false", "null"].includes(token.text)) {
        node = { kind: "literal", value: token.text === "null" ? null : token.text === "true" };
      } else if (this.take("(")) {
        node = { kind: "call", name: token.text, args: this.list(")", depth) };
      } else node = { kind: "identifier", name: token.text };
    } else if (token.kind === "symbol" && token.text === "(") {
      node = this.expression(0, depth + 1);
      this.expect(")");
    } else if (token.kind === "symbol" && token.text === "[") {
      node = { kind: "array", items: this.list("]", depth) };
    } else if (token.kind === "symbol" && (token.text === "-" || token.text === "!")) {
      node = { kind: "unary", op: token.text, operand: this.expression(7, depth + 1) };
    } else return reject("Expected expression at " + token.at);
    for (;;) {
      if (this.take(".")) {
        if (this.token.kind !== "name") reject("Expected property name at " + this.token.at);
        node = { kind: "member", object: node, key: this.advance().text };
      } else if (this.take("[")) {
        const index = this.expression(0, depth + 1);
        this.expect("]");
        node = { kind: "index", object: node, index };
      } else return node;
    }
  }
}

const arities = new Map<string, [number, number]>([
  ...["sum", "avg", "min", "max", "coalesce"].map(n => [n, [1, Infinity]] as [string, [number, number]]),
  ...["count", "floor", "ceil", "abs", "len", "lower", "upper", "formatCurrency"].map(n => [n, [1, 1]] as [string, [number, number]]),
  ["round", [1, 2]], ["concat", [0, Infinity]], ["pluck", [2, 2]], ["where", [3, 3]],
]);

function validate(tree: AstNode, limit: number): void {
  const stack = [{ node: tree, depth: 1 }];
  while (stack.length) {
    const { node, depth } = stack.pop()!;
    if (depth > limit) reject("AST exceeds maxAstDepth");
    let children: AstNode[] = [];
    switch (node.kind) {
      case "literal": break;
      case "identifier": allowName(node.name); break;
      case "array": children = node.items; break;
      case "unary": children = [node.operand]; break;
      case "binary": children = [node.left, node.right]; break;
      case "conditional": children = [node.condition, node.yes, node.no]; break;
      case "member": allowName(node.key); children = [node.object]; break;
      case "index": {
        const i = node.index;
        if (i.kind === "literal" && (typeof i.value !== "number" || !Number.isSafeInteger(i.value) || i.value < 0)) {
          reject("Expected a nonnegative integer index");
        }
        children = [node.object, i];
        break;
      }
      case "call": {
        allowName(node.name);
        const arity = arities.get(node.name);
        if (!arity) reject("Unknown function: " + node.name);
        if (node.args.length < arity[0] || node.args.length > arity[1]) reject("Invalid arity for " + node.name);
        const field = node.args[1];
        if ((node.name === "pluck" || node.name === "where") && field?.kind === "literal") {
          if (typeof field.value !== "string") reject("Expected field name");
          allowName(field.value);
        }
        children = node.args;
        break;
      }
    }
    for (const child of children) stack.push({ node: child, depth: depth + 1 });
  }
}

export function parseExpression(expr: string, bounds?: ProjectionBounds): AstNode {
  const config = limits(bounds);
  if (typeof expr !== "string" || expr.length > config.maxExprLength) reject("Invalid expression or maxExprLength exceeded");
  try {
    const tree = new Parser(new Lexer(expr), config.maxAstDepth).parse();
    validate(tree, config.maxAstDepth);
    return tree;
  } catch (error) {
    if (error instanceof RangeError) reject("Expression exceeds parser capacity");
    throw error;
  }
}
