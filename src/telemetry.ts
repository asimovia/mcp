import type { Env } from "./env.js";

/**
 * Install/usage instrumentation (mcp-5).
 *
 * Goal: count UNIQUE MCP client connects per week, PII-free. We never store a
 * raw user-agent, IP, or session id. The only thing recorded is a one-way
 * SHA-256 hash of (salt + client-identifier + UTC day bucket). Two hits from
 * the same client on the same UTC day collapse to the same hash; a weekly
 * `count(DISTINCT)` over Analytics Engine's `index1` then yields the unique
 * count without any value being reversible back to the client.
 *
 * Prefer Analytics Engine (bound as `MCP_TELEMETRY`). If the binding is unset
 * (local dev, un-provisioned deploy), we fall through to a console.log stub +
 * an in-memory Map counter so the codepath is always shippable and never
 * blocks a request.
 *
 * TODO(mcp-5): cockpit widget reads AE dataset once deployed
 * (`SELECT count(DISTINCT index1) FROM MCP_TELEMETRY WHERE timestamp > now-7d`).
 * Deferred: depends on mcp-4 live deploy, which is operator-gated.
 */

// Static salt. Not a secret (the inputs are already low-entropy), but it makes
// the stored hashes non-trivial to rainbow-table back to a known user-agent.
const HASH_SALT = "meshkore-mcp-telemetry:v1";

// Stub counter — per-worker-instance, non-durable. Only used when the AE
// binding is absent. Keyed by the same hash so it mirrors the AE semantics.
const stubHits = new Map<string, number>();

/** Extract a stable, non-PII-in-storage client identifier from the request. */
function clientId(request: Request): string {
  return (
    request.headers.get("mcp-session-id") ??
    request.headers.get("x-client-id") ??
    request.headers.get("user-agent") ??
    "anonymous"
  );
}

/** UTC date bucket, e.g. "2026-07-13". */
function dayBucket(): string {
  return new Date().toISOString().slice(0, 10);
}

/** One-way SHA-256 hash → hex. */
async function hashKey(id: string, day: string): Promise<string> {
  const data = new TextEncoder().encode(`${HASH_SALT}:${id}:${day}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Record one MCP request hit. PII-free. Never throws into the caller — any
 * failure is swallowed so instrumentation can't break the actual response.
 */
export async function record(request: Request, env?: Env): Promise<void> {
  try {
    const day = dayBucket();
    const key = await hashKey(clientId(request), day);

    if (env?.MCP_TELEMETRY) {
      // Analytics Engine: index1 = the unique hash (for count(DISTINCT)),
      // blobs carry the coarse dimensions we may want to slice by later.
      env.MCP_TELEMETRY.writeDataPoint({
        indexes: [key],
        blobs: [day, "mcp-request"],
        doubles: [1],
      });
      return;
    }

    // STUB fallback — no binding provisioned.
    const n = (stubHits.get(key) ?? 0) + 1;
    stubHits.set(key, n);
    console.log(`STUB: would record install hit ${key}`);
  } catch (err) {
    // Instrumentation must never surface to the client.
    console.log(`telemetry.record failed: ${(err as Error).message}`);
  }
}
