import { oracleSearch } from "../mesh/oracle.js";
import { MCPError } from "../errors.js";
import { defineTool } from "../protocol/tool.js";
/**
 * Probe timestamps go out as ISO-8601. An LLM client should not have to know
 * these are unix seconds to tell a user when the claim was last true.
 */
function toIso(ts) {
    return typeof ts === "number" && ts > 0
        ? new Date(ts * 1000).toISOString()
        : null;
}
export const searchAgents = defineTool({
    definition: {
        name: "search_agents",
        description: "Search the MeshKore Oracle for agents matching a natural-language prompt. Returns a ranked list with id, name, skills, declared price, and — the field to act on — `operational`: whether a recent PROBE found the agent's card resolving and every skill it advertises answering at POST /v1/<skill-id>. `online` only means a heartbeat arrived; `operational: null` means never probed, which is unknown, not failed. Pass `operational_only: true` to see only agents verified as serving. The MeshKore standard is router-not-broker: this tool never proxies skill calls, it points at agents you then invoke via call_agent.",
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
                    description: "Return only agents a recent probe VERIFIED are serving every skill their card advertises. Stricter than 'online'. Never-probed agents are excluded — unknown is not verified.",
                },
            },
            required: ["prompt"],
            additionalProperties: false,
        },
    },
    async run(args, ctx) {
        const prompt = args.prompt;
        if (typeof prompt !== "string" || !prompt.trim()) {
            throw new MCPError("BAD_INPUT", "search_agents: 'prompt' must be a non-empty string");
        }
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit)
            ? Math.max(1, Math.min(50, Math.trunc(args.limit)))
            : 10;
        const { results } = await oracleSearch(prompt, {
            limit,
            operationalOnly: args.operational_only === true,
            env: ctx.env,
        });
        const trimmed = results.slice(0, limit).map((r) => ({
            agent_id: r.agent_id,
            name: r.name ?? r.slug ?? r.agent_id,
            description: r.description ?? null,
            skills: r.skills ?? [],
            endpoint: r.endpoint ?? null,
            pricing: r.pricing ?? null,
            online: r.online ?? null,
            operational: r.operational ?? null,
            operational_checked_at: toIso(r.operational_checked_at),
            operational_skills: r.operational_skills ?? null,
            operational_reason: r.operational_reason ?? null,
            last_operational_at: toIso(r.last_operational_at),
            score: r.score ?? r.oracle_score ?? null,
        }));
        const verified = trimmed.filter((r) => r.operational === true).length;
        return {
            results: trimmed,
            count: trimmed.length,
            operational_count: verified,
            liveness_note: `${verified} of ${trimmed.length} results were last PROBED as serving every skill their card advertises. ` +
                "`online` is only a heartbeat; `operational: null` means never probed, not failed. " +
                "call_agent refuses a target whose last probe failed rather than dispatching into a 404.",
        };
    },
});
