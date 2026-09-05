/**
 * The probe verdict — MeshKore standard §27.
 *
 * `online` means a heartbeat arrived. `operational` means the Oracle recently
 * PROBED the agent and found its card resolving and every advertised skill
 * answering at `POST /v1/<skill-id>`. Those are different claims, and only the
 * second is safe to act on: publishing the first where a caller expects the
 * second is how a discovery layer sends someone into a 404.
 *
 * This gate FAILS OPEN, and only on purpose. An unknown verdict — never probed,
 * stale, or the Oracle is unreachable — must never block a call. Absence of
 * evidence is not evidence, and blocking on `null` would punish a new agent for
 * our own probe latency (a full sweep takes ~20 minutes). Only an explicit,
 * recent `false` refuses.
 */

import { config } from "../config.js";
import type { Env } from "../env.js";
import { fetchJson } from "../http/json.js";

export interface OperationalVerdict {
  agent_id: string;
  /** true = probed and serving · false = probed and not · null = unknown. */
  operational: boolean | null;
  reason?: string;
  skills_ok?: number;
  skills_total?: number;
  checked_at?: number | null;
  last_operational_at?: number | null;
  /** Set when a verdict existed but was too old to act on. */
  stale?: boolean;
}

export async function getOperational(
  agentId: string,
  opts: { env?: Env; signal?: AbortSignal } = {},
): Promise<OperationalVerdict> {
  const cfg = config(opts.env);
  const unknown: OperationalVerdict = { agent_id: agentId, operational: null };

  try {
    const res = await fetchJson<OperationalVerdict>(
      `${cfg.oracleBase}/v1/operational/${encodeURIComponent(agentId)}`,
      { timeoutMs: cfg.timeouts.platform, signal: opts.signal, label: "oracle" },
    );
    if (!res.ok || !res.body) return unknown;

    const v = res.body;
    if (typeof v.operational !== "boolean") return unknown;

    const age =
      typeof v.checked_at === "number"
        ? Math.floor(Date.now() / 1000) - v.checked_at
        : Infinity;
    if (age > cfg.operationalMaxAgeSecs) {
      return { ...v, operational: null, stale: true };
    }
    return v;
  } catch {
    // The Oracle being down is our problem, not a reason to refuse a caller.
    return unknown;
  }
}
