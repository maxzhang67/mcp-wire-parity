# mcp-wire-parity

[![License MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Compute tenant-scoped cards from source records, check that REST endpoints and Model Context Protocol (MCP) tools enforce the same policy, and replay an agent's tool calls against a saved trace. The package is written in TypeScript and has no runtime dependencies.

A response can fetch the right rows and still copy a quantity incorrectly into a card. Here, the card specification contains an expression such as `sum(records.units)`. Code evaluates it against the selected tenant's rows and attaches a citation. The result reaches the UI without a model transcribing the number.

Authorization can drift when an API operation is also exposed as an MCP tool. An admin's happy path looks identical even if a viewer can read a restricted item over one transport. The parity suite runs the same actor and operation through both adapters and compares the outcomes, including the state left by writes.

## Run the demo

Run the demo from a checkout with Node.js 20 or later and npm installed.

```sh
npm ci
npm run demo
```

The demo uses local inventory fixtures. Two north-tenant bins hold 3 and 5 units. A south-tenant bin holds 900. The north card displays **8** and cites the two north bins. The clean parity suite passes, the seeded suite reports `TENANT_LEAK`, and replay reproduces two recorded reads. The demo exits successfully when all three checks behave as expected.

## Architecture

| Module | Inputs | Result |
| --- | --- | --- |
| Projection | Card specification, records, requesting organization | Computed fields, display values, source IDs and snapshot digest |
| Parity | REST and MCP adapters, operation mappings, test actors | Per-actor outcomes and findings for access, status, payload, type or state differences |
| Trace | Tool input and output, actor, policy decision, state digests | Hash-linked NDJSON entries, integrity checks and replay divergences |

Each module can be used independently through the package's ESM entry point. The examples below run as ES modules from a built checkout.

### Project a tenant's records

```js
import { projectCard } from "mcp-wire-parity";

const spec = {
  id: "stock",
  title: "Stock on hand",
  fields: [{ key: "units", label: "Units", expr: "sum(records.units)" }],
};
const records = [
  { id: "bin-1", orgId: "north", units: 3 },
  { id: "bin-2", orgId: "north", units: 5 },
  { id: "bin-3", orgId: "south", units: 900 },
];

const card = projectCard(spec, records, "north");
const { value, citation } = card.fields[0];
console.log(value, citation.sourceRecordIds); // 8, ["bin-1", "bin-2"]
console.log(citation.expr, citation.sourceSnapshotSha256);
```

Use `filterExpr` on the spec to narrow the tenant's records further. Each projected field carries the expression and source snapshot digest alongside its value, so a consumer can identify the dataset used for the calculation. Render the field's `formatted` property to use its display formatting.

### Compare REST and MCP

```js
import { createReferenceBackends, runParitySuite } from "mcp-wire-parity";

const { rest, mcp, defaultCases } = createReferenceBackends({
  seedBug: "cross_tenant_leak",
});
const report = await runParitySuite(rest, mcp, defaultCases);
for (const finding of report.findings) {
  console.log(finding.operationId, finding.actorRole, finding.kind);
}
```

The reference backends use independent in-memory stores. They exercise REST requests and JSON-RPC `tools/call` messages through a local fetch implementation. Set `seedBug` to `"none"` for the baseline.

For your own test service, construct adapters with `createHttpRestAdapter(baseUrl)` and `createHttpMcpAdapter(mcpUrl)`. Pass a case per operation with its REST method and path, MCP tool name, shared arguments, and actors. The HTTP MCP adapter expects JSON responses. Supply equivalent, isolated starting state for each transport. A custom adapter can implement `resetState()` for this purpose. To compare write effects, expose a comparable state digest on both sides, for example through `x-post-state-digest`.

### Record, verify and replay a tool call

```js
import { writeFileSync } from "node:fs";
import { TraceRecorder, verifyTraceChain, replayTrace } from "mcp-wire-parity";

const recorder = new TraceRecorder();
const stock = { units: 8, digest: "fixture-v1" };
function readStock() {
  return { output: stock.units, postStateDigest: stock.digest, policyDecision: "allow" };
}

recorder.record({
  actorId: "north-reader", orgId: "north", toolName: "read_stock",
  input: null, preStateDigest: stock.digest, ...readStock(),
});
const ndjson = recorder.toNdjson();
writeFileSync("audit.ndjson", ndjson);
const entries = TraceRecorder.fromNdjson(ndjson);
if (!verifyTraceChain(entries).valid) throw new Error("Trace integrity check failed");

const replay = await replayTrace(entries, async entry => {
  if (entry.toolName !== "read_stock") throw new Error("Unknown tool");
  return readStock();
});
console.log(replay.matchedEntries); // 1
```

Replay calls your executor in sequence and compares its output hash, post-state digest and policy decision with the recording. A divergence identifies the entry, tool and field. Restore the fixture, policy and tool version needed for a meaningful replay. The complete runnable example exercises all three modules together. [View the demo](examples/demo.ts).

## CLI

After `npm run build`, you can run the compiled CLI directly.

```sh
node dist/src/cli.js --help
node dist/src/cli.js demo --json
node dist/src/cli.js parity --seed-bug none
node dist/src/cli.js parity --seed-bug cross_tenant_leak --json
node dist/src/cli.js project --spec card.json --records records.json --org north --json
node dist/src/cli.js verify-trace --file audit.ndjson --json
node dist/src/cli.js verify-trace --file signed.ndjson --hmac-secret "$TRACE_SECRET"
```

For `project`, save the projection example's spec object in `card.json` and its record array in `records.json` using JSON syntax. For `verify-trace`, supply the NDJSON emitted by a recorder. The package binary is named `mcp-wire-parity`.

| Parity seed | Fixture behavior |
| --- | --- |
| `none` | Both transports enforce the reference policy |
| `cross_tenant_leak` | The MCP list operation exposes another tenant's items |
| `role_escalation` | A viewer can read restricted item details via MCP |
| `numeric_drift` | MCP returns a price as a string |
| `post_state_drift` | A price update returns the expected item but omits a ledger entry |

With `--json`, reports go to stdout so scripts can inspect findings even on a failed check. Exit **0** indicates success. Exit **1** indicates parity drift, a failed demo check or an invalid trace. Exit **2** indicates a command or input error, such as a missing file.

## Security model

- **Projection** scopes records by the supplied organization before evaluating field expressions. Derive that organization from an authenticated context. Supply trustworthy source records and review the spec's formulas. A citation explains how a value was derived, while source accuracy and field-level permissions remain application responsibilities. The bounded expression evaluator limits expression length, depth, evaluation steps and record count.
- **Parity** measures differences across the cases and actors you supply. Two transports can agree on the same incorrect policy. Include independent expected-authorization tests, especially for shared policy code. Run write cases against isolated test data.
- **Traces** link entries with SHA-256. For authentication, give the recorder a secret using `new TraceRecorder({ hmacSecret })` and require the same secret in `verifyTraceChain(entries, { hmacSecret })`. Without a trusted hash or signing key, someone with write access can replace an unsigned chain. Retain the expected final hash separately to detect a truncated or substituted chain. Trace files contain tool inputs and outputs in plaintext. Limit what you record and who can read them. The library API accepts the secret without putting it in command-line arguments.

## Contributing and license

Development setup and test instructions are in the [contributing guide](CONTRIBUTING.md). Report security issues through the [private reporting contact](SECURITY.md). Funding plans cover open-source verification benchmarks and project maintenance. [Funding manifest](funding.json).

Released under the [MIT License](LICENSE).
