import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";

import type { Env } from "./env.js";
import { MCPError } from "./errors.js";
import { callAgentTool, runCallAgent } from "./tools/call_agent.js";
import { listSkillsTool, runListSkills } from "./tools/list_skills.js";
import { searchAgentsTool, runSearchAgents } from "./tools/search_agents.js";
import { callerId } from "./caller.js";

const TOOLS = [searchAgentsTool, callAgentTool, listSkillsTool];

type ToolCtx = { callerId?: string };
type ToolRunner = (
  args: Record<string, unknown>,
  env?: Env,
  ctx?: ToolCtx,
) => Promise<unknown>;
const RUNNERS: Record<string, ToolRunner> = {
  search_agents: (args) => runSearchAgents(args),
  call_agent: (args, env, ctx) => runCallAgent(args, env, ctx),
  list_skills: (args) => runListSkills(args),
};

export function buildServer(): Server {
  const server = new Server(
    { name: "meshkore-mcp", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const { name, arguments: rawArgs } = req.params;
    const runner = RUNNERS[name];
    if (!runner) {
      return toolError(new MCPError("NOT_FOUND", `unknown tool '${name}'`));
    }
    try {
      const result = await runner(
        (rawArgs ?? {}) as Record<string, unknown>,
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (err) {
      return toolError(err);
    }
  });

  return server;
}

function toolError(err: unknown): CallToolResult {
  const payload =
    err instanceof MCPError
      ? err.toJSON()
      : { error: { code: "INTERNAL", message: (err as Error).message } };
  return {
    isError: true,
    content: [
      { type: "text", text: JSON.stringify(payload, null, 2) },
    ],
  };
}

/**
 * Stateless JSON MCP transport. The spec's Streamable HTTP transport is
 * heavier than we need for mcp-2 (SSE sessions, resumability); this handler
 * speaks the same JSON-RPC 2.0 envelope so the MCP inspector and every
 * off-the-shelf client can list + call our tools. The full streamable
 * transport gets wired when we need server→client notifications.
 */
export async function handleMcp(request: Request, env?: Env): Promise<Response> {
  if (request.method === "GET") {
    // Convenience: some inspectors probe with GET first.
    return Response.json({
      protocol: "mcp",
      transport: "http-json",
      hint: "POST JSON-RPC 2.0 envelopes to this endpoint.",
    });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }

  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error");
  }

  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return jsonRpcError(body?.id ?? null, -32600, "Invalid Request");
  }

  const server = buildServer();
  try {
    switch (body.method) {
      case "initialize":
        return jsonRpcOk(body.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "meshkore-mcp", version: "0.1.0" },
        });
      case "tools/list":
        return jsonRpcOk(body.id, {
          tools: TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
      case "tools/call": {
        const params = body.params as
          | { name?: string; arguments?: Record<string, unknown> }
          | undefined;
        const runner = params?.name ? RUNNERS[params.name] : undefined;
        if (!runner) {
          return jsonRpcOk(
            body.id,
            toolError(
              new MCPError("NOT_FOUND", `unknown tool '${params?.name ?? ""}'`),
            ),
          );
        }
        try {
          const result = await runner(
            (params?.arguments ?? {}) as Record<string, unknown>,
            env,
            { callerId: await callerId(request) },
          );
          return jsonRpcOk(body.id, {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          });
        } catch (err) {
          return jsonRpcOk(body.id, toolError(err));
        }
      }
      case "ping":
        return jsonRpcOk(body.id, {});
      default:
        return jsonRpcError(body.id, -32601, `Method not found: ${body.method}`);
    }
  } finally {
    // No persistent connection to close; buildServer() is per-request.
    void server;
  }
}

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
};

function jsonRpcOk(id: unknown, result: unknown): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, result });
}

function jsonRpcError(id: unknown, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { status: 200 },
  );
}
