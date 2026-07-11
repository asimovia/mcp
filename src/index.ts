import { handleMcp } from "./mcp";

const VERSION = "0.1.0";
const MCP_PROTOCOL_VERSION = "2024-11-05";

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        version: VERSION,
        mcp_protocol_version: MCP_PROTOCOL_VERSION,
      });
    }

    if (url.pathname === "/v1/mcp") {
      return handleMcp(request);
    }

    return new Response("Not found", { status: 404 });
  },
};
