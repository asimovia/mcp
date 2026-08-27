/**
 * Per-client caller identity.
 *
 * MeshKore agents meter their free tier per CALLER. Tweetsmith's card says it
 * outright: "3 free calls per rolling 24h (counted by `X-Caller-Id` header or
 * hashed IP)". Lucid meters per IP. This server never sent a caller id, so
 * every MCP user on earth fell back to the same key — the Cloudflare egress IP
 * this Worker happens to use — and shared ONE free-tier bucket between them.
 * Three calls a day globally, then a 402 for everybody. That is why call_agent
 * could not reach our own paid reference agents even after the path was fixed.
 *
 * So we forward a stable, pseudonymous id derived from the MCP client's own
 * session/client headers. It carries no PII: it is a one-way SHA-256 of a salt
 * plus whatever identifier the client already sends, truncated. Stable across
 * days on purpose — a rolling-24h quota needs a stable key to be per-caller at
 * all.
 */

const SALT = "meshkore-mcp-caller:v1";

function rawIdentity(request?: Request): string {
  if (!request) return "anonymous";
  return (
    request.headers.get("mcp-session-id") ??
    request.headers.get("x-client-id") ??
    request.headers.get("user-agent") ??
    "anonymous"
  );
}

export async function callerId(request?: Request): Promise<string> {
  const data = new TextEncoder().encode(`${SALT}:${rawIdentity(request)}`);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const hex = [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `mcp-${hex.slice(0, 16)}`;
}
