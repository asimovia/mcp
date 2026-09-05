/**
 * The invocation rail — MeshKore standard §26.
 *
 * This is the most valuable thing in this repository and the reason the server
 * is not just another directory: it turns a card into a working call.
 *
 *   POST <card.url>/v1/<skill-id>       JSON in, JSON out
 *
 * `<skill-id>` is the `id` from the card's `skills[]`, byte for byte. A caller
 * DERIVES the path; it never guesses one, and it never carries a per-agent
 * exception. If an agent 404s here, the agent is not serving what its card
 * advertises — that is the agent's bug, and working around it in this file
 * would push someone else's drift into the network's own client, where it
 * becomes invisible.
 *
 * History worth keeping: until 2026-08-27 this posted to `/skills/<id>`, a path
 * no agent has ever served, so `call_agent` could not invoke even our own
 * reference agents. The failure message blamed the agent ("skill not found on
 * agent") for our own wrong path, which is why it survived a month unnoticed.
 * Hence the rule below: every failure names the exact URL tried.
 */

import { config } from "../config.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";
import type { AgentCard, InvokeResult } from "./types.js";

/** Build the canonical skill URL. Pure — the one line §26 actually mandates. */
export function skillUrl(cardUrl: string, skillId: string): string {
  return `${cardUrl.replace(/\/+$/, "")}/v1/${encodeURIComponent(skillId)}`;
}

export interface InvokeOptions {
  env?: Env;
  signal?: AbortSignal;
  /** Extra request headers, e.g. the caller identity. */
  headers?: Record<string, string>;
  /** Where the card came from. Quoted in errors so a failure is reproducible. */
  cardSource?: string;
}

export async function invokeAgentSkill(
  card: AgentCard,
  skillId: string,
  params: unknown,
  opts: InvokeOptions = {},
): Promise<InvokeResult> {
  if (!card.url) {
    throw new MCPError(
      "AGENT_UNREACHABLE",
      "this agent's card declares no live `url`, so there is nothing to call. " +
        "A card without a resolvable url cannot be used to construct a request " +
        "(standard §26).",
      { details: { card_source: opts.cardSource } },
    );
  }

  const cfg = config(opts.env);
  const target = skillUrl(card.url, skillId);
  const who = card.name ?? "the agent";

  // Params ARE the body. Every deployed agent parses `await req.json()` as the
  // request object; the `{params: {...}}` envelope this used to send matched
  // nothing on the network.
  const res = await fetchJson(target, {
    method: "POST",
    body: params ?? {},
    headers: opts.headers,
    timeoutMs: cfg.timeouts.invoke,
    signal: opts.signal,
    transportErrorCode: "AGENT_UNREACHABLE",
    label: who,
  });

  if (res.status === 404 || res.status === 405) {
    throw new MCPError(
      "NOT_FOUND",
      `POST ${target} returned ${res.status}. The card for ${who}` +
        `${opts.cardSource ? ` (${opts.cardSource})` : ""} advertises skill ` +
        `'${skillId}', and standard §26 requires that skill to answer at ` +
        `POST <card.url>/v1/<skill-id>. Either the card advertises a skill id ` +
        `the agent does not serve, or the agent serves it under a different ` +
        `path — either way the card cannot be used to construct a working ` +
        `call, which is the agent's bug to fix, not the caller's.`,
      {
        status: res.status,
        details: { url_tried: target, skill: skillId, card_source: opts.cardSource },
      },
    );
  }

  if (res.status === 402) {
    // The agent's own body carries the price, the address and the nonce.
    // MeshKore settles nothing — see pricing/parse.ts.
    throw new MCPError(
      "PAYMENT_REQUIRED",
      `${who} requires payment for '${skillId}' (HTTP 402 from ${target}). ` +
        `MeshKore does not pay on your behalf — settle directly with the agent ` +
        `using the payment details in its response, then call again.`,
      {
        status: 402,
        details: { url_tried: target, agent_response: res.text.slice(0, 800) },
      },
    );
  }

  if (res.status === 401 || res.status === 403) {
    // Several agents meter their free tier on a PROVEN identity rather than an
    // IP, deliberately — an IP allowance is free to farm. Their 401 body says
    // how to proceed, and flattening it to "agent returned 401" would throw
    // away the only actionable part of the answer.
    throw new MCPError(
      "AUTH_REQUIRED",
      `${who} requires an identified caller for '${skillId}' (HTTP ${res.status} ` +
        `from ${target}). MeshKore calls agents anonymously; read the agent's ` +
        `response below for how to identify or top up, then call it directly.`,
      {
        status: res.status,
        details: { url_tried: target, agent_response: res.text.slice(0, 800) },
      },
    );
  }

  if (!res.ok) {
    throw new MCPError(
      "UPSTREAM_ERROR",
      `${who} returned ${res.status} from ${target}`,
      {
        status: res.status,
        details: { url_tried: target, agent_response: res.text.slice(0, 800) },
      },
    );
  }

  return {
    url: target,
    status: res.status,
    content_type: res.contentType,
    body: res.contentType.includes("application/json") ? res.body : res.text,
    headers: res.headers,
  };
}
