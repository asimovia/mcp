/**
 * MCP method dispatch over a stateless JSON-RPC transport.
 *
 * Why hand-rolled rather than the official SDK: the SDK's transport is built
 * for a stdio/SSE session with resumability and server→client notifications.
 * This server is request/response and stateless — every call resolves live data
 * and nothing is pushed. Carrying the SDK bought a `Server` object that was
 * constructed on every request and never used, plus its transitive `zod`
 * dependency, which together were ~95% of a 639 KiB bundle.
 *
 * Worse than the weight: the SDK path was a SECOND implementation of this
 * dispatch, and the two had already drifted — the unused one invoked tools with
 * no context, so wiring it in would have silently dropped the per-caller
 * identity. One dispatch, in one place, is the point of this file.
 *
 * If we ever need real Streamable HTTP with SSE, the SDK comes back as one
 * `npm i` and this file becomes its adapter.
 */

import {
  MCP_PROTOCOL_VERSION,
  SERVER_NAME,
  SERVER_VERSION,
} from "../config.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { getTool, listToolDefinitions } from "../tools/index.js";
import { callerId } from "../caller.js";
import {
  METHOD_NOT_FOUND,
  parseEnvelope,
  rpcError,
  rpcOk,
} from "./jsonrpc.js";

/** MCP tool results are content blocks; errors are results with `isError`. */
function toolResult(value: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function toolFailure(err: unknown) {
  const payload =
    err instanceof MCPError
      ? err.toJSON()
      : {
          error: {
            code: "INTERNAL",
            message: err instanceof Error ? err.message : String(err),
          },
        };
  return { isError: true, ...toolResult(payload) };
}

export async function handleMcp(request: Request, env?: Env): Promise<Response> {
  if (request.method === "GET") {
    // Some inspectors probe with GET before speaking JSON-RPC.
    return Response.json({
      protocol: "mcp",
      transport: "http-json",
      protocol_version: MCP_PROTOCOL_VERSION,
      hint: "POST JSON-RPC 2.0 envelopes to this endpoint.",
    });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  const parsed = await parseEnvelope(request);
  if (!parsed.ok) return parsed.response;
  const { id, method, params } = parsed.request;

  switch (method) {
    case "initialize":
      return rpcOk(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });

    case "tools/list":
      return rpcOk(id, { tools: listToolDefinitions() });

    case "tools/call": {
      const p = params as
        | { name?: string; arguments?: Record<string, unknown> }
        | undefined;
      const tool = p?.name ? getTool(p.name) : undefined;
      if (!tool) {
        return rpcOk(
          id,
          toolFailure(
            new MCPError("NOT_FOUND", `unknown tool '${p?.name ?? ""}'`),
          ),
        );
      }
      try {
        const result = await tool.run(p?.arguments ?? {}, {
          env,
          callerId: await callerId(request),
        });
        return rpcOk(id, toolResult(result));
      } catch (err) {
        // A tool failure is a RESULT with isError, never a JSON-RPC error:
        // the model needs to read what went wrong and adapt.
        return rpcOk(id, toolFailure(err));
      }
    }

    case "ping":
      return rpcOk(id, {});

    default:
      return rpcError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}
