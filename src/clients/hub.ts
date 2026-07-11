import { MCPError } from "../errors.js";

const HUB_BASE = "https://hub.meshkore.com";
const AGENT_PAGE_BASE = "https://meshkore.com/agent";

export interface HubAgentInfo {
  agent_id: string;
  online?: boolean;
  endpoint?: string;
  card_url?: string;
  [k: string]: unknown;
}

export interface AgentSkill {
  id: string;
  name?: string;
  description?: string;
  examples?: unknown[];
  input_modes?: string[];
  output_modes?: string[];
  [k: string]: unknown;
}

export interface AgentCard {
  name?: string;
  description?: string;
  url?: string;
  skills?: AgentSkill[];
  default_input_modes?: string[];
  default_output_modes?: string[];
  pricing?: unknown;
  [k: string]: unknown;
}

export async function getHubAgent(
  agentId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<HubAgentInfo> {
  if (!agentId) throw new MCPError("BAD_INPUT", "agent_id is required");
  const url = `${HUB_BASE}/agents/${encodeURIComponent(agentId)}`;
  let res: Response;
  try {
    res = await fetch(url, { signal: opts.signal });
  } catch (err) {
    throw new MCPError(
      "UPSTREAM_ERROR",
      `hub fetch failed: ${(err as Error).message}`,
    );
  }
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
  const data = (await res.json()) as Record<string, unknown>;
  return { agent_id: agentId, ...data };
}

/**
 * Fetch the A2A card. Order of resolution:
 *   1) explicit card_url passed in
 *   2) `<endpoint>/.well-known/agent.json` if endpoint known
 *   3) canonical page `meshkore.com/agent/<id>/.well-known/agent.json`
 */
export async function getAgentCard(
  agentId: string,
  opts: { endpoint?: string; card_url?: string; signal?: AbortSignal } = {},
): Promise<{ card: AgentCard; source: string }> {
  const candidates: string[] = [];
  if (opts.card_url) candidates.push(opts.card_url);
  if (opts.endpoint) {
    const base = opts.endpoint.replace(/\/+$/, "");
    candidates.push(`${base}/.well-known/agent.json`);
  }
  candidates.push(
    `${AGENT_PAGE_BASE}/${encodeURIComponent(agentId)}/.well-known/agent.json`,
  );

  let lastStatus: number | undefined;
  for (const url of candidates) {
    try {
      const res = await fetch(url, { signal: opts.signal });
      if (res.ok) {
        const card = (await res.json()) as AgentCard;
        return { card, source: url };
      }
      lastStatus = res.status;
    } catch {
      // try next candidate
    }
  }
  throw new MCPError(
    "AGENT_UNREACHABLE",
    `could not fetch agent card for ${agentId}`,
    { status: lastStatus },
  );
}

export interface InvokeResult {
  status: number;
  content_type: string;
  body: unknown;
  headers: Record<string, string>;
}

/**
 * POST a skill invocation to an agent's live URL. The agent's `card.url`
 * (from the A2A card) is the authoritative endpoint per the standard: the
 * MeshKore router NEVER proxies skill calls.
 */
export async function invokeAgentSkill(
  card: AgentCard,
  skillId: string,
  params: unknown,
  opts: { signal?: AbortSignal; headers?: Record<string, string> } = {},
): Promise<InvokeResult> {
  if (!card.url) {
    throw new MCPError(
      "AGENT_UNREACHABLE",
      "agent card has no live 'url' — cannot dispatch",
    );
  }
  const target = `${card.url.replace(/\/+$/, "")}/skills/${encodeURIComponent(skillId)}`;
  let res: Response;
  try {
    res = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
      body: JSON.stringify({ params }),
      signal: opts.signal,
    });
  } catch (err) {
    throw new MCPError(
      "AGENT_UNREACHABLE",
      `agent unreachable: ${(err as Error).message}`,
    );
  }

  if (res.status === 402) {
    throw new MCPError(
      "PAYMENT_REQUIRED",
      `agent ${card.name ?? "?"} still requires payment (HTTP 402) after x402 header`,
      { status: 402 },
    );
  }
  if (res.status === 404) {
    throw new MCPError(
      "NOT_FOUND",
      `skill '${skillId}' not found on agent`,
      { status: 404 },
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new MCPError(
      "UPSTREAM_ERROR",
      `agent returned ${res.status}`,
      { status: res.status, details: text.slice(0, 500) },
    );
  }

  const ct = res.headers.get("content-type") ?? "";
  const body = ct.includes("application/json")
    ? await res.json()
    : await res.text();
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return { status: res.status, content_type: ct, body, headers };
}
