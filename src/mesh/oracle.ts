/**
 * Natural-language agent search.
 *
 * The Oracle is a router, not a broker: it returns ranked agents with their
 * live endpoint, price and probe verdict, and the caller talks to the agent
 * directly. Nothing here proxies a skill call.
 */

import { config } from "../config.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";

export interface OracleAgentHit {
  agent_id: string;
  name?: string;
  slug?: string;
  description?: string;
  skills?: unknown[];
  endpoint?: string;
  pricing?: unknown;
  /** Heartbeat. Real, but weak — do not act on it alone. */
  online?: boolean;
  /** Probe verdict (§27). null = never probed, NOT failed. */
  operational?: boolean | null;
  operational_checked_at?: number | null;
  operational_skills?: string | null;
  operational_reason?: string;
  last_operational_at?: number | null;
  oracle_score?: number;
  score?: number;
  [k: string]: unknown;
}

export interface OracleSearchOptions {
  limit?: number;
  /** Only agents a probe VERIFIED are serving. Excludes never-probed. */
  operationalOnly?: boolean;
  env?: Env;
  signal?: AbortSignal;
}

export async function oracleSearch(
  prompt: string,
  opts: OracleSearchOptions = {},
): Promise<{ results: OracleAgentHit[]; raw: unknown }> {
  if (!prompt || typeof prompt !== "string") {
    throw new MCPError("BAD_INPUT", "search_agents: 'prompt' is required");
  }
  const cfg = config(opts.env);

  const filters: Record<string, unknown> = {};
  if (opts.limit) filters.limit = opts.limit;
  if (opts.operationalOnly) filters.operational_only = true;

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
function extractResults(raw: unknown): OracleAgentHit[] {
  if (!raw || typeof raw !== "object") return [];
  const obj = raw as Record<string, unknown>;
  const candidates =
    (obj.results as unknown) ??
    (obj.agents as unknown) ??
    (obj.hits as unknown) ??
    (obj.items as unknown);
  if (!Array.isArray(candidates)) return [];
  return candidates.filter(
    (x): x is OracleAgentHit =>
      !!x &&
      typeof x === "object" &&
      typeof (x as { agent_id?: unknown }).agent_id === "string",
  );
}
