import { Server } from "@modelcontextprotocol/sdk/server/index.js";

export const server = new Server(
  { name: "meshkore-mcp", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

// mcp-2 wires the tool registry (agents.search, agents.get, mesh.status, …)
// and the streamable-http transport that pipes Request → server → Response.
// For mcp-1 the endpoint is reserved but not implemented.
export async function handleMcp(_request: Request): Promise<Response> {
  return new Response(
    JSON.stringify({
      error: "not_implemented",
      message: "MCP transport wired in mcp-2",
    }),
    { status: 501, headers: { "content-type": "application/json" } },
  );
}
