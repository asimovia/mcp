import { oracleSearch } from "../clients/oracle.js";
import { MCPError } from "../errors.js";

export const searchAgentsTool = {
  name: "search_agents",
  description:
    "Search the MeshKore Oracle for agents matching a natural-language prompt. Returns a ranked list with id, name, skills, declared price, and — the field to act on — `operational`: whether a recent PROBE found the agent's card resolving and every skill it advertises answering at POST /v1/<skill-id>. `online` only means a heartbeat arrived; `operational: null` means never probed, which is unknown, not failed. Pass `operational_only: true` to see only agents verified as serving. The MeshKore standard is router-not-broker: this tool never proxies skill calls, it points at agents you then invoke via call_agent.",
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
      operational_only: {
        type: "boolean",
        description:
          "Return only agents a recent probe VERIFIED are serving every skill their card advertises. Stricter than 'online'. Never-probed agents are excluded — unknown is not verified.",
      },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
} as const;

export async function runSearchAgents(
  args: Record<string, unknown>,
): Promise<{
  results: unknown[];
  count: number;
  operational_count: number;
  liveness_note: string;
}> {
  const prompt = args.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new MCPError("BAD_INPUT", "search_agents: 'prompt' must be a non-empty string");
  }
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit)
      ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
      : 10;

  const operationalOnly = args.operational_only === true;
  const { results } = await oracleSearch(prompt, { limit, operationalOnly });
  const trimmed = results.slice(0, limit).map((r) => ({
    agent_id: r.agent_id,
    name: r.name ?? r.slug ?? r.agent_id,
    description: r.description ?? null,
    skills: r.skills ?? [],
    endpoint: r.endpoint ?? null,
    pricing: r.pricing ?? null,
    // Heartbeat. Real, but weak — do not act on it alone.
    online: r.online ?? null,
    // Probe verdict (mcp-10). true = card resolved and every advertised skill
    // answered at POST /v1/<skill-id>. false = it did not (see reason).
    // null = never probed; unknown, NOT failed.
    operational: (r as { operational?: boolean | null }).operational ?? null,
    operational_checked_at: toIso((r as { operational_checked_at?: number | null }).operational_checked_at),
    operational_skills: (r as { operational_skills?: string | null }).operational_skills ?? null,
    operational_reason: (r as { operational_reason?: string }).operational_reason ?? null,
    last_operational_at: toIso((r as { last_operational_at?: number | null }).last_operational_at),
    score: r.score ?? r.oracle_score ?? null,
  }));
  const verified = trimmed.filter((r) => r.operational === true).length;
  return {
    results: trimmed,
    count: trimmed.length,
    operational_count: verified,
    liveness_note:
      `${verified} of ${trimmed.length} results were last PROBED as serving every skill their card advertises. ` +
      "`online` is only a heartbeat; `operational: null` means never probed, not failed. " +
      "call_agent refuses a target whose last probe failed rather than dispatching into a 404.",
  };
}

/** Probe timestamps go out as ISO-8601 — an LLM client should not have to
 *  know these are unix seconds to tell the user when it was last verified. */
function toIso(ts: number | null | undefined): string | null {
  return typeof ts === "number" && ts > 0 ? new Date(ts * 1000).toISOString() : null;
}
