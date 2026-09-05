/**
 * Hub registry lookup: agent id → where it lives.
 *
 * Advisory, never required. `call_agent` treats a miss here as "no extra hint"
 * and falls through to the canonical agent URL, because an agent that is
 * reachable at its canonical address should be callable whether or not the
 * registry happens to know about it.
 */

import { config } from "../config.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";
import type { HubAgentInfo } from "./types.js";

export async function getHubAgent(
  agentId: string,
  opts: { env?: Env; signal?: AbortSignal } = {},
): Promise<HubAgentInfo> {
  if (!agentId) throw new MCPError("BAD_INPUT", "agent_id is required");
  const cfg = config(opts.env);
  const url = `${cfg.hubBase}/agents/${encodeURIComponent(agentId)}`;

  const res = await fetchJson<Record<string, unknown>>(url, {
    timeoutMs: cfg.timeouts.platform,
    signal: opts.signal,
    label: "hub",
  });

  if (res.status === 404) {
    throw new MCPError("NOT_FOUND", `agent ${agentId} not found in hub`, {
      status: 404,
    });
  }
  if (!res.ok) {
    throw new MCPError("UPSTREAM_ERROR", `hub returned ${res.status}`, {
      status: res.status,
    });
  }
  return { agent_id: agentId, ...(res.body ?? {}) };
}
