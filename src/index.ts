/**
 * Worker entry point.
 *
 * Two routes, deliberately. `/health` so a monitor (and the MCP registry
 * probes that grade remote servers) can check us without speaking JSON-RPC;
 * `/v1/mcp` for the protocol itself. Everything else 404s.
 */

import { MCP_PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "./config.js";
import type { Env } from "./env.js";
import { handleMcp } from "./protocol/dispatch.js";
import { record } from "./telemetry.js";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({
        ok: true,
        name: SERVER_NAME,
        version: SERVER_VERSION,
        mcp_protocol_version: MCP_PROTOCOL_VERSION,
      });
    }

    if (url.pathname === "/v1/mcp") {
      // Fire-and-forget install/usage instrumentation. PII-free, never throws,
      // and deliberately not awaited — it must not delay the MCP response.
      void record(request, env);
      return handleMcp(request, env);
    }

    return new Response("Not found", { status: 404 });
  },
};
