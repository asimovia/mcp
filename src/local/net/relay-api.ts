/** The one HTTP call a cluster needs: creating it. Everything else is the socket. */

import { pluginOption } from "../paths.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { checkFile, stateDir } from "../paths.js";
import { SERVER_VERSION } from "../../config.js";
import { redact } from "../log.js";

/** Sent on every HTTP request and WebSocket upgrade to MeshKore servers. Nothing about the machine or the person. */
export const USER_AGENT = `meshkore-mcp/${SERVER_VERSION}`;

/** The relay said no. `code` is RELAY_RATE_LIMITED (429) or RELAY_REFUSED (anything else); the message is for the person. */
export class RelayRefused extends Error {
  constructor(public code: "RELAY_RATE_LIMITED" | "RELAY_REFUSED", message: string, public status: number, public retryAfterSec: number | null) {
    super(message);
  }
}

/** Seconds to wait, from the `retry-after` header (seconds or an HTTP date) or the body's `retry_after` (s) / `retry_ms`. */
export function retryAfterSeconds(header: string | null | undefined, body: string): number | null {
  const h = header?.trim();
  if (h) {
    if (/^\d+$/.test(h)) return Number(h);
    const t = Date.parse(h);
    if (!Number.isNaN(t)) return Math.max(0, Math.round((t - Date.now()) / 1000));
  }
  try {
    const j = JSON.parse(body) as { retry_after?: unknown; retry_ms?: unknown };
    if (typeof j.retry_after === "number" && j.retry_after >= 0) return Math.round(j.retry_after);
    if (typeof j.retry_ms === "number" && j.retry_ms >= 0) return Math.ceil(j.retry_ms / 1000);
  } catch {
    /* not JSON */
  }
  return null;
}

function inAbout(sec: number): string {
  if (sec < 90) return `about ${Math.max(1, sec)} seconds`;
  if (sec < 90 * 60) return `about ${Math.ceil(sec / 60)} min`;
  return `about ${Math.round(sec / 360) / 10} hours`;
}

/**
 * A refusal in plain words. `what`: "create the team", "join the team"...; `localHint`: say that the
 * local modes need no relay (only where the person chooses the mode, i.e. when creating).
 */
export function relayRefusal(what: string, status: number, body: string, retryAfter: string | null | undefined, localHint = false): RelayRefused {
  const sec = retryAfterSeconds(retryAfter, body);
  let reason = "";
  try {
    const j = JSON.parse(body) as { reason?: unknown; error?: unknown };
    reason = String(j.reason ?? j.error ?? "");
  } catch {
    reason = "";
  }
  reason = redact(reason.replace(/[\r\n]+/g, " ").slice(0, 160));
  if (status === 429) {
    const why = /traffic|address/i.test(reason) || !reason ? "is refusing requests from this address because of excessive traffic" : `is limiting requests (${reason})`;
    return new RelayRefused(
      "RELAY_RATE_LIMITED",
      `Could not ${what}: the MeshKore relay ${why} (HTTP 429). ` +
        (sec !== null ? `Try again in ${inAbout(sec)}.` : "Try again later.") +
        (localHint ? " Meanwhile you can create the team in a local mode, which needs no relay: --local (this computer's MeshKore daemon) or --direct (this computer only)." : ""),
      status, sec,
    );
  }
  return new RelayRefused(
    "RELAY_REFUSED",
    `Could not ${what}: the MeshKore relay answered HTTP ${status}${reason ? ` (${reason})` : ""}.` + (sec !== null ? ` Try again in ${inAbout(sec)}.` : ""),
    status, sec,
  );
}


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
    headers: { "content-type": "application/json", "user-agent": USER_AGENT },
    body: JSON.stringify({ name, visibility: "private" }),
    signal: AbortSignal.timeout(15_000),
  });
  // One attempt: a refusal goes back to the person with what to do, never into a retry loop.
  if (!r.ok) throw relayRefusal("create the team", r.status, await r.text().catch(() => ""), r.headers.get("retry-after"), !base.startsWith("unix:") && !isDaemon(base));
  const j = (await r.json()) as Partial<CreatedCluster>;
  if (!j.cluster_id || !j.token || !/^c_[a-z0-9_-]{1,64}$/i.test(j.cluster_id) || !/^ck_[a-z0-9_-]{1,128}$/i.test(j.token)) throw new Error("the relay's answer has no cluster id or token");
  return j as CreatedCluster;
}

/** Where to get the MeshKore daemon, for the error that says it is missing. */
export const DAEMON_HELP = "https://api.meshkore.com/v1/standard/companions/daemon.md";
/** The centralized daemon's port (one per machine). */
export const DAEMON_PORT = 5573;

export class DaemonUnavailable extends Error {}

const isDaemon = (base: string): boolean => new RegExp(`:${DAEMON_PORT}(/|$)`).test(base);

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
      const r = await fetch(`${base}/health`, { redirect: "error", headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(2500) });
      if (r.status < 500) return base;
    } catch {
      /* next */
    }
  }
  throw new DaemonUnavailable(`no MeshKore daemon answered at ${candidates.join(" or ")}. Install or start the daemon: ${DAEMON_HELP}`);
}
