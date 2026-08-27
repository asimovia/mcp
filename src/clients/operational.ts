/**
 * The Oracle's probe verdict (mcp-10).
 *
 * `online` means a heartbeat arrived. `operational` means the agent's card
 * resolves and every skill it advertises answers at POST /v1/<skill-id>.
 * `call_agent` checks this BEFORE dispatching so a caller gets a clear reason
 * instead of a 404 from someone else's server.
 *
 * Fails OPEN on purpose, and only on purpose: an unknown verdict (never probed,
 * or the Oracle is down) must not block a call. Only an explicit, recent
 * `operational: false` refuses. Absence of evidence is not evidence.
 */

const ORACLE_BASE = "https://oracle.meshkore.com";
/** A verdict older than this is treated as stale → unknown → do not block. */
const MAX_VERDICT_AGE_SECS = 6 * 60 * 60;
const TIMEOUT_MS = 4_000;

export interface OperationalVerdict {
  agent_id: string;
  operational: boolean | null;
  reason?: string;
  skills_ok?: number;
  skills_total?: number;
  checked_at?: number | null;
  last_operational_at?: number | null;
  stale?: boolean;
}

export async function getOperational(
  agentId: string,
): Promise<OperationalVerdict> {
  const unknown: OperationalVerdict = { agent_id: agentId, operational: null };
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(
      `${ORACLE_BASE}/v1/operational/${encodeURIComponent(agentId)}`,
      { headers: { accept: "application/json" }, signal: ac.signal },
    );
    if (!r.ok) return unknown;
    const v = (await r.json()) as OperationalVerdict;
    if (typeof v.operational !== "boolean") return unknown;
    const age =
      typeof v.checked_at === "number"
        ? Math.floor(Date.now() / 1000) - v.checked_at
        : Infinity;
    if (age > MAX_VERDICT_AGE_SECS) return { ...v, operational: null, stale: true };
    return v;
  } catch {
    return unknown;
  } finally {
    clearTimeout(t);
  }
}
