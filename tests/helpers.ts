/**
 * Shared test scaffolding.
 *
 * `stubNetwork` replaces global fetch with a router keyed on URL substring, so
 * a test declares only the hops it cares about and any unexpected call fails
 * loudly instead of silently escaping to the real network.
 */

import type { AgentCard } from "../src/mesh/types.js";

export interface Call {
  url: string;
  init?: RequestInit;
}

export interface StubRoute {
  /** Matched against the request URL with `includes`. */
  match: string;
  respond: (call: Call) => Response | Promise<Response>;
}

export interface Stub {
  calls: Call[];
  restore(): void;
  /** Calls whose URL contains `needle`. */
  to(needle: string): Call[];
}

export function stubNetwork(routes: StubRoute[]): Stub {
  const calls: Call[] = [];
  const original = globalThis.fetch;

  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    for (const r of routes) {
      if (url.includes(r.match)) return r.respond({ url, init });
    }
    throw new Error(`unstubbed request to ${url}`);
  }) as typeof fetch;

  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
    to: (needle) => calls.filter((c) => c.url.includes(needle)),
  };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** The three hops every call_agent test needs, with sensible defaults. */
export function meshRoutes(opts: {
  card: AgentCard;
  operational?: unknown;
  agent: (call: Call) => Response | Promise<Response>;
}): StubRoute[] {
  return [
    { match: "hub.meshkore.com/agents/", respond: () => json({}) },
    {
      match: "/v1/operational/",
      respond: () =>
        json(opts.operational ?? { agent_id: "a", operational: null }),
    },
    { match: "/.well-known/agent.json", respond: () => json(opts.card) },
    { match: "", respond: opts.agent },
  ];
}

export const CARD_SOURCE = "https://meshkore.com/agent";
