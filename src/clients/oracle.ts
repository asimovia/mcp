import { MCPError } from "../errors.js";

const ORACLE_URL =
  "https://meshkore-oracle.rjj.workers.dev/v1/search";

export interface OracleAgentHit {
  agent_id: string;
  name?: string;
  slug?: string;
  score?: number;
  skills?: string[];
  endpoint?: string;
  card_url?: string;
  description?: string;
  online?: boolean;
  reputation?: number;
  [k: string]: unknown;
}

export interface OracleSearchResponse {
  results: OracleAgentHit[];
  raw: unknown;
}

export async function oracleSearch(
  prompt: string,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<OracleSearchResponse> {
  if (!prompt || typeof prompt !== "string") {
    throw new MCPError("BAD_INPUT", "search_agents: 'prompt' is required");
  }

  const body: Record<string, unknown> = { prompt };
  if (opts.limit) body.limit = opts.limit;

  let res: Response;
  try {
    res = await fetch(ORACLE_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
  } catch (err) {
    throw new MCPError(
      "UPSTREAM_ERROR",
      `oracle fetch failed: ${(err as Error).message}`,
    );
  }

  if (!res.ok) {
    throw new MCPError(
      "UPSTREAM_ERROR",
      `oracle returned ${res.status}`,
      { status: res.status },
    );
  }

  const raw = (await res.json()) as unknown;
  const results = extractResults(raw);
  return { results, raw };
}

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
      !!x && typeof x === "object" && typeof (x as { agent_id?: unknown }).agent_id === "string",
  );
}
