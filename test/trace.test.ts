import assert from "node:assert/strict";
import test from "node:test";
import { GENESIS_HASH, replayTrace, TraceRecorder, verifyTraceChain } from "../src/trace/index.js";
import type { TraceEntry, TraceRecordInput } from "../src/types.js";

const turn: TraceRecordInput = {
  timestamp: "2024-01-02T03:04:05.000Z",
  actorId: "actor", orgId: "org", toolName: "read", policyDecision: "allow",
  input: { z: [{ "2": 2, "10": 10 }, false], a: "line\n雪" },
  output: { ["__proto__"]: null, ok: true },
  projectionSpec: { fields: ["z", "a"] },
  preStateDigest: "before", postStateDigest: "after",
};

function recordTurns(secret?: string) {
  const recorder = new TraceRecorder({ hmacSecret: secret });
  recorder.record(turn);
  recorder.record({ ...turn, toolName: "write", policyDecision: "deny", output: false });
  recorder.record({ ...turn, toolName: "review", policyDecision: "escalate", output: null });
  return recorder;
}

test("canonical UTF-8 hashes and HMAC match fixed SHA-256 vectors", () => {
  const recorder = recordTurns("fixture");
  const first = recorder.entries()[0]!;
  assert.equal(first.inputHash, "8467681cfd45820877911f8a67ecd7c6de398a9915fde2b1074c8e12e6208ed8");
  assert.equal(first.outputHash, "39dee0764346738952b518650a5172eb39a5164ae392e828d07093802b43b0a7");
  assert.equal(first.projectionSpecHash, "5d4ede4dea72b8f3563e3c8940d5a74bdc7c3d2bbaae404157107dac1ed9c5be");
  assert.equal(first.entryHash, "5c87cb129f2564cd5ee42e1f1087f6d72029e97e594b9452bc8662e37370df72");
  assert.equal(first.signature, "97922c76b9000a2aac0fb610a4b7705b1d6e48bf37e47f504808ca3cd7f8a52c");
  const reordered = new TraceRecorder({ hmacSecret: "fixture" }).record({
    ...turn, input: { a: "line\n雪", z: [{ "10": 10, "2": 2 }, false] },
    output: { ok: true, ["__proto__"]: null },
  });
  assert.equal(reordered.entryHash, first.entryHash);
  assert.equal(reordered.signature, first.signature);
  assert.notEqual(new TraceRecorder().record({ ...turn, projectionSpec: { fields: ["a", "z"] } }).entryHash, first.entryHash);
});

test("sequence and prevHash link each turn back to genesis", () => {
  const entries = recordTurns().entries();
  assert.equal(GENESIS_HASH, "0".repeat(64));
  assert.deepEqual(entries.map(e => e.seq), [1, 2, 3]);
  assert.deepEqual(entries.map(e => e.prevHash), [GENESIS_HASH, entries[0]!.entryHash, entries[1]!.entryHash]);
  assert.ok(entries.every(e => !Object.hasOwn(e, "signature")));
  assert.deepEqual(verifyTraceChain(entries), { valid: true, checkedEntries: 3, errors: [] });
  const absent = new TraceRecorder().record({ ...turn, timestamp: undefined, projectionSpec: undefined });
  assert.equal(new Date(absent.timestamp).toISOString(), absent.timestamp);
  assert.equal(absent.projectionSpecHash, null);
  assert.notEqual(new TraceRecorder().record({ ...turn, projectionSpec: null }).projectionSpecHash, null);
});

test("nested object insertion order leaves NDJSON unchanged", () => {
  const left = new TraceRecorder();
  const right = new TraceRecorder();
  left.record({ ...turn, input: [{ outer: { z: 0, a: null } }] });
  right.record({ ...turn, input: [{ outer: { a: null, z: 0 } }] });
  assert.equal(left.toNdjson(), right.toNdjson());
});

test("caller mutations cannot rewrite recorded history", () => {
  const input = { values: [1, 2] };
  const output = { result: 2 };
  const recorder = new TraceRecorder();
  const entry = recorder.record({ ...turn, input, output });
  input.values.pop();
  output.result++;
  entry.seq = 5;
  (entry.input as typeof input).values.push(7);
  const copy = recorder.entries();
  (copy[0]!.output as typeof output).result = 0;
  copy.pop();
  const [stored] = recorder.entries();
  assert.deepEqual(stored!.input, { values: [1, 2] });
  assert.deepEqual(stored!.output, { result: 2 });
  assert.ok(verifyTraceChain(recorder.entries()).valid);
});

test("NDJSON preserves each signed turn, with LF or CRLF", () => {
  const recorder = recordTurns("key");
  const wire = recorder.toNdjson();
  const lines = wire.trimEnd().split("\n");
  assert.equal(lines.length, 3);
  for (const serialized of [wire, lines.join("\r\n"), "\n" + wire]) {
    const decoded = TraceRecorder.fromNdjson(serialized);
    assert.deepEqual(decoded, recorder.entries());
    assert.ok(verifyTraceChain(decoded, { hmacSecret: "key" }).valid);
  }
  assert.throws(() => TraceRecorder.fromNdjson(wire + "{"), /line 4/);
  assert.throws(() => TraceRecorder.fromNdjson("null"), /line 1/);
});

test("invalid JSON values cannot advance the chain", () => {
  const recorder = new TraceRecorder();
  const first = recorder.record(turn);
  assert.throws(() => recorder.record({ ...turn, output: [Infinity] }), TypeError);
  const second = recorder.record(turn);
  assert.equal(second.seq, 2);
  assert.equal(second.prevHash, first.entryHash);
});

test("verification returns an error for malformed entries from JSON callers", () => {
  const result = verifyTraceChain(JSON.parse("[null]"), { hmacSecret: "secret" });
  assert.deepEqual(result, {
    valid: false, checkedEntries: 1, errors: [{ seq: 1, reason: "Invalid trace entry fields" }],
  });
});

const edits: [string, (entry: TraceEntry) => void, string][] = [
  ["sequence", e => { e.seq++; }, "Expected sequence number 2"],
  ["prevHash", e => { e.prevHash = GENESIS_HASH; }, "prevHash mismatch"],
  ["input", e => { e.input = []; }, "inputHash mismatch"],
  ["output", e => { e.output = true; }, "outputHash mismatch"],
  ["actor", e => { e.actorId += "!"; }, "entryHash mismatch"],
  ["tenant", e => { e.orgId += "!"; }, "entryHash mismatch"],
  ["tool", e => { e.toolName += "!"; }, "entryHash mismatch"],
  ["policy", e => { e.policyDecision = "allow"; }, "entryHash mismatch"],
  ["timestamp", e => { e.timestamp += "!"; }, "entryHash mismatch"],
  ["inputHash", e => { e.inputHash = GENESIS_HASH; }, "entryHash mismatch"],
  ["outputHash", e => { e.outputHash = GENESIS_HASH; }, "entryHash mismatch"],
  ["projectionSpecHash", e => { e.projectionSpecHash = null; }, "entryHash mismatch"],
  ["preStateDigest", e => { e.preStateDigest += "!"; }, "entryHash mismatch"],
  ["postStateDigest", e => { e.postStateDigest += "!"; }, "entryHash mismatch"],
  ["forged entryHash", e => { e.entryHash = GENESIS_HASH; }, "entryHash mismatch"],
];
for (const [label, edit, reason] of edits) {
  test(`detects a changed ${label}`, () => {
    const entries = recordTurns().entries();
    const entry = entries[1]!;
    edit(entry);
    const result = verifyTraceChain(entries);
    assert.equal(result.valid, false);
    assert.equal(result.checkedEntries, 3);
    assert.ok(result.errors.some(error => error.seq === entry.seq && error.reason === reason));
  });
}

test("detects a reordered chain and a deleted middle entry", () => {
  const [a, b, c] = recordTurns().entries() as [TraceEntry, TraceEntry, TraceEntry];
  for (const entries of [[b, a, c], [a, c]]) {
    const result = verifyTraceChain(entries);
    assert.equal(result.valid, false);
    assert.ok(result.errors.some(e => e.reason.includes("sequence")));
    assert.ok(result.errors.some(e => e.reason.includes("prevHash")));
  }
});

test("HMAC verification reports bad secrets, missing signatures and malformed signatures", () => {
  const entries = recordTurns("").entries();
  assert.ok(verifyTraceChain(entries, { hmacSecret: "" }).valid);
  assert.deepEqual(verifyTraceChain(entries, { hmacSecret: "wrong" }).errors,
    [1, 2, 3].map(seq => ({ seq, reason: "Invalid HMAC signature" })));
  delete entries[0]!.signature;
  entries[1]!.signature = GENESIS_HASH;
  entries[2]!.signature = "invalid hex";
  assert.deepEqual(verifyTraceChain(entries, { hmacSecret: "" }), {
    valid: false, checkedEntries: 3, errors: [
      { seq: 1, reason: "Missing HMAC signature" },
      { seq: 2, reason: "Invalid HMAC signature" },
      { seq: 3, reason: "Invalid HMAC signature" },
    ],
  });
});

test("recomputed public hashes cannot authenticate a changed turn with its original signature", () => {
  const original = new TraceRecorder({ hmacSecret: "key" }).record(turn);
  const changed = new TraceRecorder().record({ ...turn, actorId: "different" });
  changed.signature = original.signature;
  assert.ok(verifyTraceChain([changed]).valid);
  assert.deepEqual(verifyTraceChain([changed], { hmacSecret: "key" }).errors, [
    { seq: 1, reason: "Invalid HMAC signature" },
  ]);
});

test("replay awaits each turn in sequence and matches equivalent JSON bit-exactly", async () => {
  const visited: number[] = [];
  const report = await replayTrace(recordTurns().entries(), async entry => {
    assert.equal(entry.seq, visited.length + 1);
    await Promise.resolve();
    visited.push(entry.seq);
    const output = entry.seq === 1 ? { ok: true, ["__proto__"]: null } : entry.output;
    return { ...entry, output };
  });
  assert.deepEqual(visited, [1, 2, 3]);
  assert.deepEqual(report, { replayedEntries: 3, matchedEntries: 3, deterministic: true, divergences: [] });
});

test("replay reports each divergent field and still counts later matching turns", async () => {
  const entries = recordTurns().entries();
  const report = await replayTrace(entries, async entry => {
    if (entry.seq === 2) {
      entry.postStateDigest = "changed";
      return { ...entry, output: null, policyDecision: "allow" };
    }
    return entry;
  });
  assert.deepEqual(report, {
    replayedEntries: 3, matchedEntries: 2, deterministic: false,
    divergences: [
      { seq: 2, toolName: "write", field: "outputHash", expected: entries[1]!.outputHash, actual: entries[2]!.outputHash },
      { seq: 2, toolName: "write", field: "postStateDigest", expected: "after", actual: "changed" },
      { seq: 2, toolName: "write", field: "policyDecision", expected: "deny", actual: "allow" },
    ],
  });
  assert.ok(verifyTraceChain(entries).valid);
});

test("empty traces round-trip, verify and replay", async () => {
  const recorder = new TraceRecorder();
  assert.equal(recorder.toNdjson(), "");
  assert.deepEqual(TraceRecorder.fromNdjson(" \r\n"), []);
  assert.deepEqual(verifyTraceChain([]), { valid: true, checkedEntries: 0, errors: [] });
  assert.deepEqual(await replayTrace([], async () => assert.fail()), {
    replayedEntries: 0, matchedEntries: 0, deterministic: true, divergences: [],
  });
});
