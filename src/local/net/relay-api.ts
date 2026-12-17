/** The one HTTP call a cluster needs: creating it. Everything else is the socket. */

export interface CreatedCluster {
  cluster_id: string;
  token: string;
  admin_token?: string;
  name?: string;
}

export const DEFAULT_RELAY = "https://api.meshkore.com";

export function relayBase(explicit?: string | null): string {
  return (explicit || process.env.MESHKORE_RELAY || DEFAULT_RELAY).replace(/\/+$/, "");
}

/** `POST /v1/clusters` for a private cluster. The cluster secret is NOT part of this call. */
export async function createCluster(base: string, name: string): Promise<CreatedCluster> {
  const http = base.replace(/^ws/, "http");
  const r = await fetch(`${http}/v1/clusters`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, visibility: "private" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`the relay refused to create a cluster (HTTP ${r.status})`);
  const j = (await r.json()) as Partial<CreatedCluster>;
  if (!j.cluster_id || !j.token) throw new Error("the relay's answer has no cluster id or token");
  return j as CreatedCluster;
}
