import type { JsonValue, ProjectionBounds } from "../types.js";

export class ProjectionSecurityError extends Error {
  override name = "ProjectionSecurityError";
}

export function reject(message: string): never {
  throw new ProjectionSecurityError(message);
}

const forbidden = new Set([
  "__proto__", "prototype", "constructor", "toString", "valueOf", "__defineGetter__",
  "__defineSetter__", "__lookupGetter__", "__lookupSetter__", "globalThis", "process",
  "require", "eval", "Function",
]);

export function allowName(name: string): void {
  if (forbidden.has(name)) reject("Forbidden identifier or property: " + name);
}

export function limits(bounds: ProjectionBounds = {}): Required<ProjectionBounds> {
  const defaults = { maxExprLength: 512, maxAstDepth: 16, maxEvalSteps: 10000, maxRecords: 10000 };
  for (const key of Object.keys(defaults) as (keyof ProjectionBounds)[]) {
    const value = bounds[key];
    if (value === undefined) continue;
    if (!Number.isSafeInteger(value) || value < 0) reject("Invalid bound: " + key);
    defaults[key] = value;
  }
  return defaults;
}

export function finite(n: number): number {
  return Number.isFinite(n) ? n : reject("Expected a finite number");
}

// Read only own data descriptors. An accessor must never run as a side effect of a DSL read.
export function own(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor?.enumerable) return null;
  if (!Object.hasOwn(descriptor, "value")) reject("Accessors are not JSON data");
  return descriptor.value;
}

export function jsonValue(value: unknown): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return finite(value);
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (Array.isArray(value) || proto === null || proto === Object.prototype) return value as JsonValue;
  }
  return reject("Expected plain JSON data");
}

export function element(array: unknown[], index: number): JsonValue {
  const descriptor = Object.getOwnPropertyDescriptor(array, index);
  if (!descriptor) reject("Sparse arrays are not JSON data");
  if (!Object.hasOwn(descriptor, "value")) reject("Accessors are not JSON data");
  return jsonValue(descriptor.value);
}

// Iterative traversal keeps data nesting independent of the JavaScript call stack.
// Sort raw keys before encoding them, including keys that look like integers.
export function encodeJson(input: unknown, charge?: () => void): string {
  const chunks: string[] = [];
  const ancestors = new Set<object>();
  const frames: { object: object; keys?: string[]; index: number; length: number }[] = [];
  function enter(raw: unknown): void {
    charge?.();
    const value = jsonValue(raw);
    if (value === null || typeof value !== "object") {
      chunks.push(JSON.stringify(value));
      return;
    }
    if (ancestors.has(value)) reject("Cyclic JSON data");
    ancestors.add(value);
    const array = Array.isArray(value);
    const keys = array ? undefined : Object.keys(value).sort();
    frames.push({ object: value, keys, index: 0, length: array ? value.length : keys!.length });
    chunks.push(array ? "[" : "{");
  }
  enter(input);
  while (frames.length) {
    const frame = frames[frames.length - 1]!;
    if (frame.index === frame.length) {
      chunks.push(frame.keys ? "}" : "]");
      ancestors.delete(frame.object);
      frames.pop();
      continue;
    }
    const i = frame.index++;
    if (i) chunks.push(",");
    if (frame.keys) {
      const key = frame.keys[i]!;
      chunks.push(JSON.stringify(key), ":");
      enter(own(frame.object, key));
    } else {
      enter(element(frame.object as unknown[], i));
    }
  }
  return chunks.join("");
}
