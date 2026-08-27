import { getAgentCard, getHubAgent, invokeAgentSkill, skillUrl } from "../clients/hub.js";
import { getOperational } from "../clients/operational.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import type { AgentCard } from "../clients/hub.js";
import { describePricing, parsePricing, readPaymentInfo, type Pricing } from "../x402/pricing.js";

export const callAgentTool = {
  name: "call_agent",
  description:
    "Invoke a skill on a live MeshKore agent. Reads the agent's A2A card (/.well-known/agent.json) for its live URL and advertised skills, then POSTs your params to <card.url>/v1/<skill-id> — MeshKore routes, it never proxies the call. " +
    "Before dispatching it checks the Oracle's probe verdict and refuses fast, with a reason, if the agent was last seen NOT serving its advertised skills. " +
    "Payment: this tool does NOT pay on your behalf and settles nothing. It reports the price the agent's card declares so you can decide; if the agent answers HTTP 402 you get that back with its payment details. Pricing the tool cannot parse is refused outright rather than assumed free.",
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
          "The skill id to invoke, exactly as the agent's card advertises it (e.g. 'search-hotels', 'generate-tweet'). See list_skills or the `skills` field of search_agents.",
      },
      params: {
        type: "object",
        description:
          "Skill-specific parameters; sent verbatim as the JSON request body.",
        additionalProperties: true,
      },
    },
    required: ["agent_id", "skill"],
    additionalProperties: false,
  },
} as const;

/** What the caller is told about money. There is no settlement here. */
function pricingReport(pricing: Pricing, card: AgentCard) {
  const payment = readPaymentInfo(card);
  return {
    declared: pricing.kind,
    summary: describePricing(pricing),
    tiers: pricing.kind === "free" || pricing.kind === "priced" ? pricing.tiers : [],
    settled_by_meshkore: false,
    note:
      pricing.kind === "priced"
        ? "This agent declares a price. MeshKore does not pay it for you — many MeshKore agents grant a free tier per caller and will serve this call anyway; if this one does not, it answers HTTP 402 with its payment details and you settle directly with the agent."
        : "MeshKore does not handle payment for any call.",
    ...(payment ?? {}),
  };
}

export async function runCallAgent(
  args: Record<string, unknown>,
  _env?: Env,
  ctx: { callerId?: string } = {},
): Promise<{
  agent_id: string;
  skill: string;
  source: string;
  invoked_url: string;
  pricing: ReturnType<typeof pricingReport>;
  operational: { verdict: boolean | null; checked_at?: number | null; reason?: string };
  caller_id?: string;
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

  const advertised = (card.skills ?? []).some((s) => s.id === skillId);
  if (!advertised && (card.skills ?? []).length > 0) {
    throw new MCPError(
      "NOT_FOUND",
      `agent ${agentId} does not advertise skill '${skillId}'`,
      { details: { advertised: (card.skills ?? []).map((s) => s.id), card_source: source } },
    );
  }

  // ── mcp-10 · refuse fast, with a reason, instead of dispatching into a 404.
  // Only an explicit recent `false` blocks; unknown/stale never does.
  const verdict = await getOperational(agentId);
  if (verdict.operational === false) {
    throw new MCPError(
      "NOT_OPERATIONAL",
      `${agentId} is not operational, so this call was not dispatched. ` +
        `Last probed ${verdict.checked_at ? new Date(verdict.checked_at * 1000).toISOString() : "recently"}: ` +
        `${verdict.reason ?? "it did not answer its advertised skills"}. ` +
        (verdict.last_operational_at
          ? `It last worked at ${new Date(verdict.last_operational_at * 1000).toISOString()}. `
          : "") +
        `'online' on this agent only means a heartbeat arrived; 'operational' means its skills answer.`,
      { details: { verdict, would_have_posted_to: card.url ? skillUrl(card.url, skillId) : null } },
    );
  }

  // ── mcp-8 · fail CLOSED on pricing we cannot read. The previous code did
  // `Number(undefined ?? 0) === 0` and called paid agents free.
  const pricing = parsePricing(card);
  if (pricing.kind === "unrecognised") {
    throw new MCPError(
      "PRICING_UNRECOGNISED",
      `refusing to call ${agentId}: its card declares a price this tool cannot read, and ` +
        `treating an unreadable price as free is how a caller gets billed by surprise. ` +
        `${pricing.why}. Read the card at ${source} and call the agent directly if you accept its terms.`,
      { details: { raw_pricing: pricing.raw, card_source: source } },
    );
  }

  // Identify the caller so the agent can apply its own per-caller free tier.
  // Without this every MCP user collapses onto this Worker's egress IP and
  // shares a single quota bucket — see src/caller.ts.
  const headers: Record<string, string> = {};
  if (ctx.callerId) {
    headers["x-caller-id"] = ctx.callerId;
    headers["x-meshkore-caller"] = ctx.callerId;
  }
  const result = await invokeAgentSkill(card, skillId, params, {
    cardSource: source,
    headers,
  });

  return {
    agent_id: agentId,
    skill: skillId,
    source,
    invoked_url: result.url,
    pricing: pricingReport(pricing, card),
    operational: {
      verdict: verdict.operational,
      checked_at: verdict.checked_at ?? null,
      reason: verdict.reason,
    },
    ...(ctx.callerId ? { caller_id: ctx.callerId } : {}),
    result: {
      status: result.status,
      content_type: result.content_type,
      body: result.body,
    },
  };
}
