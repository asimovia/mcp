import { getAgentCard, getHubAgent, invokeAgentSkill } from "../clients/hub.js";
import { MCPError } from "../errors.js";

export const callAgentTool = {
  name: "call_agent",
  description:
    "Invoke a specific skill on a MeshKore agent. Resolves the agent's live URL via its A2A card (/.well-known/agent.json), then POSTs the params to the agent directly — MeshKore does not proxy skill calls. Paid skills currently return a PAYMENT_REQUIRED error (wallet handling ships in mcp-3).",
  inputSchema: {
    type: "object",
    properties: {
      agent_id: {
        type: "string",
        description: "The MeshKore agent id (from search_agents).",
      },
      skill: {
        type: "string",
        description:
          "The skill id to invoke, e.g. 'image-gen' (see list_skills).",
      },
      params: {
        type: "object",
        description: "Skill-specific parameters; passed verbatim to the agent.",
        additionalProperties: true,
      },
    },
    required: ["agent_id", "skill"],
    additionalProperties: false,
  },
} as const;

export async function runCallAgent(
  args: Record<string, unknown>,
): Promise<{
  agent_id: string;
  skill: string;
  source: string;
  result: unknown;
}> {
  const agentId = args.agent_id;
  const skillId = args.skill;
  const params = (args.params as Record<string, unknown>) ?? {};

  if (typeof agentId !== "string" || !agentId.trim()) {
    throw new MCPError("BAD_INPUT", "call_agent: 'agent_id' is required");
  }
  if (typeof skillId !== "string" || !skillId.trim()) {
    throw new MCPError("BAD_INPUT", "call_agent: 'skill' is required");
  }

  // Best-effort hub lookup for the live endpoint. Not fatal if it 404s — the
  // card resolver falls back to the canonical meshkore.com/agent/<id> URL.
  let endpoint: string | undefined;
  let card_url: string | undefined;
  try {
    const hub = await getHubAgent(agentId);
    endpoint = typeof hub.endpoint === "string" ? hub.endpoint : undefined;
    card_url = typeof hub.card_url === "string" ? hub.card_url : undefined;
  } catch (err) {
    if (err instanceof MCPError && err.code !== "NOT_FOUND") throw err;
  }

  const { card, source } = await getAgentCard(agentId, { endpoint, card_url });

  // Confirm the skill is advertised (soft check — the router doesn't gate,
  // but a helpful error beats a mystery 404 from the agent).
  const advertised = (card.skills ?? []).some((s) => s.id === skillId);
  if (!advertised && (card.skills ?? []).length > 0) {
    throw new MCPError(
      "NOT_FOUND",
      `agent ${agentId} does not advertise skill '${skillId}'`,
      { details: { advertised: (card.skills ?? []).map((s) => s.id) } },
    );
  }

  const result = await invokeAgentSkill(card, skillId, params);
  return {
    agent_id: agentId,
    skill: skillId,
    source,
    result: {
      status: result.status,
      content_type: result.content_type,
      body: result.body,
    },
  };
}
