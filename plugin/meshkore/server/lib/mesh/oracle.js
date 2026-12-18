/**
 * Natural-language agent search.
 *
 * The Oracle is a router, not a broker: it returns ranked agents with their
 * live endpoint, price and probe verdict, and the caller talks to the agent
 * directly. Nothing here proxies a skill call.
 */
import { config } from "../config.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";
export async function oracleSearch(prompt, opts = {}) {
    if (!prompt || typeof prompt !== "string") {
        throw new MCPError("BAD_INPUT", "search_agents: 'prompt' is required");
    }
    const cfg = config(opts.env);
    const filters = {};
    if (opts.limit)
        filters.limit = opts.limit;
    if (opts.operationalOnly)
        filters.operational_only = true;
    const res = await fetchJson(`${cfg.oracleBase}/v1/search`, {
        method: "POST",
        body: {
            prompt,
            ...(opts.limit ? { limit: opts.limit } : {}),
            ...(Object.keys(filters).length ? { filters } : {}),
        },
        timeoutMs: cfg.timeouts.platform,
        signal: opts.signal,
        label: "oracle",
    });
    if (!res.ok) {
        throw new MCPError("UPSTREAM_ERROR", `oracle returned ${res.status}`, {
            status: res.status,
        });
    }
    return { results: extractResults(res.body), raw: res.body };
}
/**
 * The Oracle has answered under several response shapes over its life. Accept
 * any of them rather than coupling this client to one — the cost of being
 * liberal here is four `??`; the cost of being strict is an outage on a day
 * the Oracle ships a rename.
 */
function extractResults(raw) {
    if (!raw || typeof raw !== "object")
        return [];
    const obj = raw;
    const candidates = obj.results ??
        obj.agents ??
        obj.hits ??
        obj.items;
    if (!Array.isArray(candidates))
        return [];
    return candidates.filter((x) => !!x &&
        typeof x === "object" &&
        typeof x.agent_id === "string");
}
