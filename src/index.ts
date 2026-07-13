import type { Env } from "./env";
import { handleMcp } from "./mcp";
import { record } from "./telemetry";

const VERSION = "0.1.0";
const MCP_PROTOCOL_VERSION = "2024-11-05";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        version: VERSION,
        mcp_protocol_version: MCP_PROTOCOL_VERSION,
      });
    }

    if (url.pathname === "/v1/mcp") {
      // Fire-and-forget install/usage instrumentation (mcp-5). PII-free and
      // never throws; must not delay the MCP response.
      void record(request, env);
      return handleMcp(request, env);
    }

    return new Response("Not found", { status: 404 });
  },
};
