/**
 * The MCP wire and the tool registry.
 *
 * New coverage: the previous suite tested tools directly and never exercised
 * the transport, which is how a SECOND, drifted dispatch implementation lived
 * in the repo unnoticed.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { handleMcp } from "../src/protocol/dispatch.js";
import { TOOLS, getTool, listToolDefinitions } from "../src/tools/index.js";
import { MCP_PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/config.js";
import { json, meshRoutes, stubNetwork } from "./helpers.js";
import type { AgentCard } from "../src/mesh/types.js";

const rpc = (method: string, params?: unknown, id: unknown = 1) =>
  new Request("https://mcp.test/v1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });

test("initialize advertises the server identity from ONE source", async () => {
  const res = await handleMcp(rpc("initialize"));
  const body = (await res.json()) as any;
  assert.equal(body.result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(body.result.serverInfo.name, SERVER_NAME);
  assert.equal(body.result.serverInfo.version, SERVER_VERSION);
});

test("tools/list publishes exactly the registry, with schemas", async () => {
  const res = await handleMcp(rpc("tools/list"));
  const body = (await res.json()) as any;
  const names = body.result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names, TOOLS.map((t) => t.definition.name));
  assert.deepEqual(names, ["search_agents", "call_agent", "list_skills"]);
  for (const t of body.result.tools) {
    assert.ok(t.description.length > 40, `${t.name} needs a real description`);
    assert.equal((t.inputSchema as { type: string }).type, "object");
  }
});

test("every registered tool is reachable by name, and unknown ones are not", () => {
  for (const t of TOOLS) assert.ok(getTool(t.definition.name));
  assert.equal(getTool("nope"), undefined);
  assert.equal(listToolDefinitions().length, TOOLS.length);
});

test("an unknown tool is a tool RESULT with isError, not a JSON-RPC error", async () => {
  const res = await handleMcp(rpc("tools/call", { name: "nope" }));
  const body = (await res.json()) as any;
  assert.equal(body.error, undefined, "must not be a protocol-level error");
  assert.equal(body.result.isError, true);
  assert.match(body.result.content[0].text, /unknown tool/);
});

test("a tool failure is also a result with isError — the model must read it", async () => {
  const stub = stubNetwork([{ match: "", respond: () => json({}) }]);
  try {
    const res = await handleMcp(
      rpc("tools/call", { name: "search_agents", arguments: {} }),
    );
    const body = (await res.json()) as any;
    assert.equal(body.result.isError, true);
    assert.match(body.result.content[0].text, /BAD_INPUT/);
  } finally {
    stub.restore();
  }
});

test("tools/call threads the caller identity through to the agent", async () => {
  const card: AgentCard = {
    name: "bot",
    url: "https://example.com/agent",
    skills: [{ id: "echo" }],
  };
  const stub = stubNetwork(meshRoutes({ card, agent: () => json({ ok: true }) }));
  try {
    const req = new Request("https://mcp.test/v1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", "mcp-session-id": "sess-1" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "call_agent", arguments: { agent_id: "a", skill: "echo" } },
      }),
    });
    await handleMcp(req);
    const headers = new Headers(stub.to("/v1/echo")[0]!.init!.headers as HeadersInit);
    assert.match(headers.get("x-caller-id") ?? "", /^mcp-[0-9a-f]{16}$/);
  } finally {
    stub.restore();
  }
});

test("malformed input maps to the right JSON-RPC codes", async () => {
  const bad = new Request("https://mcp.test/v1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{ not json",
  });
  assert.equal(((await (await handleMcp(bad)).json()) as any).error.code, -32700);

  const wrong = new Request("https://mcp.test/v1/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "1.0", method: "x" }),
  });
  assert.equal(((await (await handleMcp(wrong)).json()) as any).error.code, -32600);

  const unknown = (await (await handleMcp(rpc("does/not/exist"))).json()) as any;
  assert.equal(unknown.error.code, -32601);
});

test("ping answers, GET is a hint, other verbs are 405", async () => {
  assert.deepEqual(((await (await handleMcp(rpc("ping"))).json()) as any).result, {});

  const get = await handleMcp(new Request("https://mcp.test/v1/mcp"));
  assert.equal(get.status, 200);
  assert.equal(((await get.json()) as any).protocol, "mcp");

  const del = await handleMcp(
    new Request("https://mcp.test/v1/mcp", { method: "DELETE" }),
  );
  assert.equal(del.status, 405);
});
