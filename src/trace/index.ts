import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  JsonValue, PolicyDecision, ReplayReport, TraceEntry, TraceRecordInput,
  TraceVerificationResult,
} from "../types.js";

export const GENESIS_HASH = "0".repeat(64);

type SigningOptions = { hmacSecret?: string };

function canonical(value: JsonValue): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + Array.from(value, canonical).join(",") + "]";
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype === Object.prototype || prototype === null) {
      // Emit keys directly because JSON.stringify reorders integer-like object keys.
      const fields = Object.keys(value).sort().map(key =>
        JSON.stringify(key) + ":" + canonical(value[key]!)
      );
      return "{" + fields.join(",") + "}";
    }
  }
  throw new TypeError("Trace values must be JSON data with finite numbers");
}

function sha256(serialized: string): string {
  return createHash("sha256").update(serialized).digest("hex");
}

function digest(value: JsonValue): string {
  return sha256(canonical(value));
}

function entryDigest(entry: Omit<TraceEntry, "entryHash">): string {
  const {
    seq, timestamp, actorId, orgId, toolName, policyDecision, inputHash, outputHash,
    projectionSpecHash, preStateDigest, postStateDigest, prevHash,
  } = entry;
  return digest({
    seq, timestamp, actorId, orgId, toolName, policyDecision, inputHash, outputHash,
    projectionSpecHash, preStateDigest, postStateDigest, prevHash,
  });
}

function sign(entryHash: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(entryHash).digest();
}

// Called on parsed JSON or on entries supplied to the public verifier.
function isEntry(value: unknown): value is TraceEntry {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return Number.isSafeInteger(entry.seq)
    && ["allow", "deny", "escalate"].some(decision => entry.policyDecision === decision)
    && ["timestamp", "actorId", "orgId", "toolName", "inputHash", "outputHash",
      "preStateDigest", "postStateDigest", "prevHash", "entryHash"]
      .every(key => typeof entry[key] === "string")
    && Object.hasOwn(entry, "input") && Object.hasOwn(entry, "output")
    && (entry.projectionSpecHash === null || typeof entry.projectionSpecHash === "string")
    && (entry.signature === undefined || typeof entry.signature === "string");
}

export class TraceRecorder {
  readonly #entries: TraceEntry[] = [];
  readonly #secret: string | undefined;

  constructor(options: SigningOptions = {}) {
    this.#secret = options.hmacSecret;
  }

  record(input: TraceRecordInput): TraceEntry {
    const serializedInput = canonical(input.input);
    const serializedOutput = canonical(input.output);
    const fields = {
      seq: this.#entries.length + 1,
      timestamp: input.timestamp ?? new Date().toISOString(),
      actorId: input.actorId,
      orgId: input.orgId,
      toolName: input.toolName,
      policyDecision: input.policyDecision,
      input: JSON.parse(serializedInput) as JsonValue,
      output: JSON.parse(serializedOutput) as JsonValue,
      inputHash: sha256(serializedInput),
      outputHash: sha256(serializedOutput),
      projectionSpecHash: input.projectionSpec === undefined ? null : digest(input.projectionSpec),
      preStateDigest: input.preStateDigest,
      postStateDigest: input.postStateDigest,
      prevHash: this.#entries.at(-1)?.entryHash ?? GENESIS_HASH,
    };
    const entry: TraceEntry = { ...fields, entryHash: entryDigest(fields) };
    if (this.#secret !== undefined) entry.signature = sign(entry.entryHash, this.#secret).toString("hex");
    this.#entries.push(entry);
    return structuredClone(entry);
  }

  entries(): TraceEntry[] {
    return structuredClone(this.#entries);
  }

  toNdjson(): string {
    return this.#entries.map(entry => canonical({ ...entry }) + "\n").join("");
  }

  static fromNdjson(ndjson: string): TraceEntry[] {
    const entries: TraceEntry[] = [];
    for (const [index, line] of ndjson.split("\n").entries()) {
      if (!line.trim()) continue;
      try {
        const entry: unknown = JSON.parse(line);
        if (!isEntry(entry)) throw new TypeError("Invalid trace entry fields");
        entries.push(entry);
      } catch (cause) {
        throw new SyntaxError(`Invalid trace entry on line ${index + 1}`, { cause });
      }
    }
    return entries;
  }
}

export function verifyTraceChain(entries: TraceEntry[], options: SigningOptions = {}): TraceVerificationResult {
  const errors: TraceVerificationResult["errors"] = [];
  let prevHash: string | undefined = GENESIS_HASH;
  for (const [index, entry] of entries.entries()) {
    if (!isEntry(entry)) {
      errors.push({ seq: index + 1, reason: "Invalid trace entry fields" });
      prevHash = undefined;
      continue;
    }
    const report = (reason: string) => errors.push({ seq: entry.seq, reason });
    if (entry.seq !== index + 1) report(`Expected sequence number ${index + 1}`);
    if (entry.prevHash !== prevHash) report("prevHash mismatch");
    try {
      if (digest(entry.input) !== entry.inputHash) report("inputHash mismatch");
      if (digest(entry.output) !== entry.outputHash) report("outputHash mismatch");
      if (entryDigest(entry) !== entry.entryHash) report("entryHash mismatch");
    } catch {
      report("Invalid canonical JSON in trace entry");
    }
    if (options.hmacSecret !== undefined) {
      if (entry.signature === undefined) {
        report("Missing HMAC signature");
      } else if (!/^[0-9a-f]{64}$/.test(entry.signature)
        || !timingSafeEqual(Buffer.from(entry.signature, "hex"), sign(entry.entryHash, options.hmacSecret))) {
        report("Invalid HMAC signature");
      }
    }
    prevHash = entry.entryHash;
  }
  return { valid: errors.length === 0, checkedEntries: entries.length, errors };
}

export async function replayTrace(
  entries: TraceEntry[],
  executor: (entry: TraceEntry) => Promise<{ output: JsonValue; postStateDigest: string; policyDecision: PolicyDecision }>,
): Promise<ReplayReport> {
  const divergences: ReplayReport["divergences"] = [];
  let matchedEntries = 0;
  for (const entry of entries) {
    const result = await executor(structuredClone(entry));
    const actual = {
      outputHash: digest(result.output),
      postStateDigest: result.postStateDigest,
      policyDecision: result.policyDecision,
    };
    const before = divergences.length;
    for (const field of ["outputHash", "postStateDigest", "policyDecision"] as const) {
      if (entry[field] !== actual[field]) {
        divergences.push({ seq: entry.seq, toolName: entry.toolName, field, expected: entry[field], actual: actual[field] });
      }
    }
    if (before === divergences.length) matchedEntries++;
  }
  return { replayedEntries: entries.length, matchedEntries, deterministic: divergences.length === 0, divergences };
}
