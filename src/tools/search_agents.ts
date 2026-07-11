import { oracleSearch } from "../clients/oracle.js";
import { MCPError } from "../errors.js";

export const searchAgentsTool = {
  name: "search_agents",
  description:
    "Search the MeshKore Oracle for live agents matching a natural-language prompt. Returns a ranked list of agents with their id, name, skills, and endpoint. The MeshKore standard is router-not-broker: this tool never proxies skill calls, it only points at live agents you can then invoke via call_agent.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Natural-language description of the agent you want.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 50,
        description: "Max number of results (default 10).",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
} as const;

export async function runSearchAgents(
  args: Record<string, unknown>,
): Promise<{ results: unknown[]; count: number }> {
  const prompt = args.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new MCPError("BAD_INPUT", "search_agents: 'prompt' must be a non-empty string");
  }
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
      : 10;

  const { results } = await oracleSearch(prompt, { limit });
  const trimmed = results.slice(0, limit).map((r) => ({
    agent_id: r.agent_id,
    name: r.name ?? r.slug ?? r.agent_id,
    description: r.description ?? null,
    skills: r.skills ?? [],
    endpoint: r.endpoint ?? null,
    online: r.online ?? null,
    score: r.score ?? null,
  }));
  return { results: trimmed, count: trimmed.length };
}
