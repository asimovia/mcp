/** The one HTTP call a cluster needs: creating it. Everything else is the socket. */

import { pluginOption } from "../paths.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, stateDir } from "../paths.js";


export interface CreatedCluster {
  cluster_id: string;
  token: string;
  admin_token?: string;
  name?: string;
}

export const DEFAULT_RELAY = "https://api.meshkore.com";

/**
 * `config.json` in the state directory: settings for clients that start this
 * process without a shell (the Claude desktop app), e.g. {"relay": "http://127.0.0.1:18787"}.
 * The environment (MESHKORE_RELAY, then the plugin's "relay" option) wins over it. Written by `meshkore config set relay <url>`.
 */
export function stateConfig(): { relay?: string } {
  try {
    const f = join(stateDir(), "config.json");
    checkFile(f);
    if (!existsSync(f)) return {};
    const j = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
    return typeof j.relay === "string" ? { relay: j.relay } : {};
  } catch {
    return {};
  }
}

export function relayBase(explicit?: string | null): string {
  const base = (explicit || process.env.MESHKORE_RELAY || pluginOption("RELAY") || stateConfig().relay || DEFAULT_RELAY).replace(/\/+$/, "");
  if (base.startsWith("unix:/")) return base;
  const u = new URL(base);
  if (u.username || u.password || u.search || u.hash ||
      (!["https:", "wss:"].includes(u.protocol) && !(["http:", "ws:"].includes(u.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname))))
    throw new Error("Relay requires TLS outside loopback");
  return base;
}

/** `POST /v1/clusters` for a private cluster. The cluster secret is NOT part of this call. */
export async function createCluster(base: string, name: string): Promise<CreatedCluster> {
  const http = base.replace(/^ws/, "http");
  const r = await fetch(`${http}/v1/clusters`, {
    method: "POST", redirect: "error",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, visibility: "private" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`the relay refused to create a cluster (HTTP ${r.status})`);
  const j = (await r.json()) as Partial<CreatedCluster>;
  if (!j.cluster_id || !j.token || !/^c_[a-z0-9_-]{1,64}$/i.test(j.cluster_id) || !/^ck_[a-z0-9_-]{1,128}$/i.test(j.token)) throw new Error("the relay's answer has no cluster id or token");
  return j as CreatedCluster;
}

/** Where to get the MeshKore daemon, for the error that says it is missing. */
export const DAEMON_HELP = "https://api.meshkore.com/v1/standard/companions/daemon.md";
/** The centralized daemon's port (one per machine). */
export const DAEMON_PORT = 5573;

export class DaemonUnavailable extends Error {}

/**
 * Mode 2: the machine's MeshKore daemon, as the other pieces find it —
 * `MESHKORE_DAEMON` when set, else the centralized daemon's port, plain HTTP on
 * loopback first and then its TLS name (a daemon with its TLS bundle refuses
 * plain HTTP). The first that answers `/health` wins.
 */
export async function daemonBase(): Promise<string> {
  const env = process.env.MESHKORE_DAEMON?.replace(/\/+$/, "");
  const candidates = env ? [env] : [`http://127.0.0.1:${DAEMON_PORT}`, `https://daemon.meshkore.com:${DAEMON_PORT}`];
  for (const base of candidates) {
    try {
      relayBase(base);
      const r = await fetch(`${base}/health`, { redirect: "error", signal: AbortSignal.timeout(2500) });
      if (r.status < 500) return base;
    } catch {
      /* next */
    }
  }
  throw new DaemonUnavailable(`no MeshKore daemon answered at ${candidates.join(" or ")}. Install or start the daemon: ${DAEMON_HELP}`);
}
