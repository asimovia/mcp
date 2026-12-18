/**
 * A2A card resolution.
 *
 * Resolution order matters and is deliberate — cheapest, most specific hint
 * first, canonical address last:
 *
 *   1. an explicit `card_url` (the registry told us exactly where)
 *   2. `<endpoint>/.well-known/agent.json` (the registry told us the host)
 *   3. `meshkore.com/agent/<id>/.well-known/agent.json` — the CANONICAL URL
 *
 * Step 3 is the one that must never be dropped: it is the address a human
 * pastes and the address the docs publish, so if it does not work for us it
 * does not work for anyone. It is last because the first two skip a hop when
 * available, not because it is a fallback in importance.
 *
 * A candidate that fails is tried past, not fatal — but the error, when every
 * candidate fails, names all of them. "Could not fetch card" without saying
 * where we looked is the kind of message that costs an hour.
 */
import { config } from "../config.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";
export async function getAgentCard(agentId, opts = {}) {
    const cfg = config(opts.env);
    const candidates = [];
    if (opts.card_url)
        candidates.push(opts.card_url);
    if (opts.endpoint) {
        candidates.push(`${opts.endpoint.replace(/\/+$/, "")}/.well-known/agent.json`);
    }
    candidates.push(`${cfg.agentPageBase}/${encodeURIComponent(agentId)}/.well-known/agent.json`);
    const attempts = [];
    for (const url of candidates) {
        try {
            const res = await fetchJson(url, {
                timeoutMs: cfg.timeouts.card,
                signal: opts.signal,
                label: "card",
            });
            if (res.ok && res.body && typeof res.body === "object") {
                return { card: res.body, source: url };
            }
            attempts.push(`${url} → HTTP ${res.status}`);
        }
        catch (err) {
            attempts.push(`${url} → ${err.message}`);
        }
    }
    throw new MCPError("AGENT_UNREACHABLE", `could not fetch an A2A card for '${agentId}'. Tried: ${attempts.join("; ")}`, { details: { agent_id: agentId, attempts } });
}
