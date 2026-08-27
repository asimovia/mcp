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
  /** The exact URL posted to, echoed back so a caller can reproduce the call. */
  url: string;
  status: number;
  content_type: string;
  body: unknown;
  headers: Record<string, string>;
}

/**
 * POST a skill invocation to an agent's live URL. The agent's `card.url`
 * (from the A2A card) is the authoritative endpoint per the standard: the
 * MeshKore router NEVER proxies skill calls.
 *
 * The path is `POST <card.url>/v1/<skill-id>` — standard §26, published since
 * `/reference/agents/protocol-minimum` §3. Until 2026-08-27 this client sent
 * `/skills/<id>`, a path NO agent has ever served, so `call_agent` could not
 * invoke even our own reference agents. Do NOT special-case an individual
 * agent's path here: the fix for a non-conforming agent is to make the agent
 * serve what its card advertises, never to teach the network's own client to
 * chase drift.
 */
export function skillUrl(cardUrl: string, skillId: string): string {
  return `${cardUrl.replace(/\/+$/, "")}/v1/${encodeURIComponent(skillId)}`;
}

export async function invokeAgentSkill(
  card: AgentCard,
  skillId: string,
  params: unknown,
  opts: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    cardSource?: string;
  } = {},
): Promise<InvokeResult> {
  if (!card.url) {
    throw new MCPError(
      "AGENT_UNREACHABLE",
      "agent card has no live 'url' — cannot dispatch",
    );
  }
  const target = skillUrl(card.url, skillId);
  let res: Response;
  try {
    res = await fetch(target, {
      method: "POST",
      headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
      // Params go on the wire as the JSON body itself. Every deployed agent
      // parses `await req.json()` as the request object; the old
      // `{params: {...}}` envelope was invented here and matched nothing.
      body: JSON.stringify(params ?? {}),
      signal: opts.signal,
    });
  } catch (err) {
    throw new MCPError(
      "AGENT_UNREACHABLE",
      `agent unreachable: ${(err as Error).message}`,
    );
  }

  if (res.status === 402) {
    // Surface the agent's own 402 body — it carries the price and how to pay.
    // MeshKore does not settle on the caller's behalf (see call_agent).
    const detail = await res.text().catch(() => "");
    throw new MCPError(
      "PAYMENT_REQUIRED",
      `${card.name ?? "the agent"} requires payment for '${skillId}' (HTTP 402 from ${target}). ` +
        `MeshKore does not pay on your behalf — settle directly with the agent using the ` +
        `payment details on its card, then call again.`,
      { status: 402, details: { url_tried: target, agent_response: detail.slice(0, 800) } },
    );
  }
  if (res.status === 404 || res.status === 405) {
    // Name the card, the skill id and the exact URL tried. The old message —
    // "skill 'x' not found on agent" — blamed the agent for a path WE got
    // wrong, and that masking is why a broken call_agent survived a month.
    throw new MCPError(
      "NOT_FOUND",
      `POST ${target} returned ${res.status}. The A2A card for ` +
        `${card.name ?? "this agent"}${opts.cardSource ? ` (${opts.cardSource})` : ""} ` +
        `advertises skill '${skillId}', and standard §26 requires that skill to ` +
        `answer at POST <card.url>/v1/<skill-id>. Either the card advertises a ` +
        `skill id the agent does not serve, or the agent serves it under a ` +
        `different path — in both cases the card cannot be used to construct a ` +
        `working call, which is the agent's bug to fix, not the caller's.`,
      { status: res.status, details: { url_tried: target, skill: skillId, card_source: opts.cardSource } },
    );
  }
  if (res.status === 401 || res.status === 403) {
    // Several MeshKore agents meter their free tier on a PROVEN identity
    // (MeshKore-Sig / did:key) rather than an IP, deliberately — an IP
    // allowance is free to farm. An unidentified caller therefore gets a 401
    // whose body says exactly how to proceed. Swallowing that into "agent
    // returned 401" threw away the only actionable part of the answer.
    const detail = await res.text().catch(() => "");
    throw new MCPError(
      "AUTH_REQUIRED",
      `${card.name ?? "the agent"} requires an identified caller for '${skillId}' ` +
        `(HTTP ${res.status} from ${target}). MeshKore calls agents anonymously; ` +
        `read the agent's response below for how to identify or top up, then call it directly.`,
      { status: res.status, details: { url_tried: target, agent_response: detail.slice(0, 800) } },
    );
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new MCPError(
      "UPSTREAM_ERROR",
      `agent returned ${res.status} from ${target}`,
      { status: res.status, details: { url_tried: target, agent_response: text.slice(0, 800) } },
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
  return { status: res.status, content_type: ct, body, headers, url: target };
}
