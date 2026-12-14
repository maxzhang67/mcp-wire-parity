import { createHash } from "node:crypto";
import type { JsonObject, JsonValue, ParityCaseSpec, TestActor, TransportAdapter } from "../types.js";
import { createHttpMcpAdapter, createHttpRestAdapter } from "./http.js";

type SeedBug = "none" | "cross_tenant_leak" | "role_escalation" | "numeric_drift" | "post_state_drift";
interface Item extends JsonObject {
  id: string;
  orgId: string;
  name: string;
  price: number;
  quantity: number;
}
interface Reply {
  status: number;
  payload: JsonValue;
}
const referenceUrl = "https://inventory.example.invalid";
const targetOrgId = "harbor";
const actors: TestActor[] = [
  { id: "ada", role: "admin", orgId: targetOrgId, token: "fixture-ada" },
  { id: "ben", role: "member", orgId: targetOrgId, token: "fixture-ben" },
  { id: "cam", role: "viewer", orgId: targetOrgId, token: "fixture-cam" },
  { id: "guest", role: "unauthenticated", orgId: "" },
  { id: "dev", role: "cross_tenant", orgId: "inland", token: "fixture-dev" },
];

function initialState() {
  const items: Item[] = [
    { id: "lamp", orgId: targetOrgId, name: "Desk lamp", price: 42, quantity: 8 },
    { id: "chair", orgId: targetOrgId, name: "Desk chair", price: 115, quantity: 4 },
    { id: "table", orgId: "inland", name: "Packing table", price: 190, quantity: 2 },
  ];
  return { items, ledger: [] as JsonObject[] };
}

function failure(status: number, code: string): Reply {
  return { status, payload: { code } };
}

function backend(transport: TransportAdapter["transport"], bug: SeedBug): TransportAdapter {
  let state = initialState();
  function execute(actor: TestActor | undefined, operation: string, args: JsonObject): Reply {
    if (!actor) return failure(401, "UNAUTHENTICATED");
    const { id, orgId, price } = args;
    if (orgId !== actor.orgId && !(bug === "cross_tenant_leak" && operation === "list_items")) {
      return failure(403, "FORBIDDEN");
    }
    const item = state.items.find(record => record.orgId === orgId && record.id === id);
    switch (operation) {
      case "list_items":
        // The public catalog omits quantities. Full stock records require membership.
        return { status: 200, payload: { items: state.items.filter(record => record.orgId === orgId)
          .map(({ id, orgId, name, price }) => ({ id, orgId, name, price })) } };
      case "get_item":
        if (actor.role === "viewer" && bug !== "role_escalation") return failure(403, "FORBIDDEN");
        if (!item) return failure(404, "NOT_FOUND");
        return { status: 200, payload: bug === "numeric_drift" ? { ...item, price: String(item.price) } : item };
      case "create_item": {
        if (actor.role === "viewer") return failure(403, "FORBIDDEN");
        const { name, quantity } = args;
        if (typeof orgId !== "string" || typeof id !== "string" || !id || typeof name !== "string" || !name
          || typeof price !== "number" || !Number.isFinite(price) || price < 0
          || typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 0) {
          return failure(400, "INVALID_ITEM");
        }
        if (item) return failure(409, "ALREADY_EXISTS");
        const created = { id, orgId, name, price, quantity };
        state.items.push(created);
        state.ledger.push({ operation, orgId, id, actorId: actor.id });
        return { status: 201, payload: created };
      }
      case "update_price":
        if (actor.role !== "admin") return failure(403, "FORBIDDEN");
        if (!item) return failure(404, "NOT_FOUND");
        if (typeof price !== "number" || !Number.isFinite(price) || price < 0) return failure(400, "INVALID_PRICE");
        if (bug !== "post_state_drift") {
          state.ledger.push({ operation, orgId: item.orgId, id: item.id, actorId: actor.id, oldPrice: item.price, price });
        }
        item.price = price;
        return { status: 200, payload: item };
      case "delete_item":
        if (actor.role !== "admin") return failure(403, "FORBIDDEN");
        if (!item) return failure(404, "NOT_FOUND");
        state.items.splice(state.items.indexOf(item), 1);
        state.ledger.push({ operation, orgId: item.orgId, id: item.id, actorId: actor.id });
        return { status: 204, payload: null };
      default:
        return failure(404, "UNKNOWN_OPERATION");
    }
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const auth = request.headers.get("authorization");
    const actor = actors.find(candidate => candidate.token && auth === `Bearer ${candidate.token}`);
    let reply: Reply;
    let rpcId: JsonValue = null;
    if (transport === "mcp") {
      const rpc = await request.json();
      rpcId = rpc.id;
      reply = rpc.jsonrpc === "2.0" && rpc.method === "tools/call"
        ? execute(actor, rpc.params.name, rpc.params.arguments) : failure(400, "INVALID_CALL");
    } else {
      const url = new URL(request.url);
      const route = /^\/orgs\/([^/]+)\/items(?:\/([^/]+))?$/.exec(url.pathname);
      if (!route) {
        reply = failure(404, "UNKNOWN_ROUTE");
      } else {
        const [, org, id] = route;
        const operations: Record<string, string> = id
          ? { GET: "get_item", PATCH: "update_price", DELETE: "delete_item" }
          : { GET: "list_items", POST: "create_item" };
        const args = request.body === null ? Object.fromEntries(url.searchParams) : await request.json();
        args.orgId = decodeURIComponent(org!);
        if (id) args.id = decodeURIComponent(id);
        reply = execute(actor, operations[request.method] ?? "", args);
      }
    }
    const digest = createHash("sha256").update(JSON.stringify(state)).digest("hex");
    const headers = { "x-post-state-digest": digest, "content-type": "application/json" };
    if (transport === "rest") {
      return new Response(reply.status === 204 ? null : JSON.stringify(reply.payload), { status: reply.status, headers });
    }
    return Response.json({ jsonrpc: "2.0", id: rpcId, result: {
      isError: reply.status >= 400, _meta: { statusCode: reply.status, postStateDigest: digest },
      content: [{ type: "text", text: JSON.stringify(reply.payload) }],
    } });
  };
  const adapter = transport === "rest" ? createHttpRestAdapter(referenceUrl, { fetchImpl })
    : createHttpMcpAdapter(referenceUrl + "/mcp", { fetchImpl });
  return { ...adapter, async resetState() { state = initialState(); } };
}

export function createReferenceBackends(options: { seedBug?: SeedBug } = {}): {
  rest: TransportAdapter; mcp: TransportAdapter; defaultCases: ParityCaseSpec[];
} {
  const collection = "/orgs/" + targetOrgId + "/items";
  const item = collection + "/lamp";
  function spec(operationId: string, method: ParityCaseSpec["method"], path: string, args: JsonObject): ParityCaseSpec {
    return { operationId, mcpTool: operationId, method, path, args: { orgId: targetOrgId, ...args },
      actors: structuredClone(actors), targetOrgId };
  }
  return {
    rest: backend("rest", "none"),
    mcp: backend("mcp", options.seedBug ?? "none"),
    defaultCases: [
      spec("list_items", "GET", collection, {}),
      spec("get_item", "GET", item, { id: "lamp" }),
      spec("create_item", "POST", collection, { id: "shelf", name: "Shelf", price: 89, quantity: 3 }),
      spec("update_price", "PATCH", item, { id: "lamp", price: 45 }),
      spec("delete_item", "DELETE", item, { id: "lamp" }),
    ],
  };
}
