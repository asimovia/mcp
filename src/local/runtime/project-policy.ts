/**
 * The project's trust policy (standard §15.11): the `peers` config row,
 * `{"default": "<level>", "peers": {"<peer id>": "<level>"}}`.
 *
 * Read only through the project's own tool (`meshkore.py config get peers`),
 * never by opening its database; with a time limit, and cached for a minute
 * (re-read when consumed after that). When the row exists it decides; when it
 * does not, or cannot be read, the runtime's local settings apply. Nothing a
 * peer sends can reach this: it is the operator's file, read by the operator's tool.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isTrustLevel, type TrustLevel } from "./policy.js";
import { log } from "../log.js";

export interface PeersRow {
  default?: TrustLevel;
  peers: Record<string, TrustLevel>;
}

export interface PolicySource {
  /** `project`: the row decides. `local`: the runtime's own settings (no row, no tool, or the read failed). */
  source: "project" | "local";
  row: PeersRow | null;
  /** Why `local`, when it is. */
  why?: string;
}

const TTL_MS = 60_000;
const TIMEOUT_MS = 4_000;

export class ProjectPolicy {
  private cached: { at: number; value: PolicySource } | null = null;

  constructor(private project: string, private ttlMs = TTL_MS) {}

  get(): PolicySource {
    if (this.cached && Date.now() - this.cached.at < this.ttlMs) return this.cached.value;
    const value = readPeersRow(this.project);
    this.cached = { at: Date.now(), value };
    return value;
  }

  /** The level the row gives this peer (by handle, then DID, then the row's default), if the row decides. */
  levelFor(peer: string, did?: string | null): TrustLevel | undefined {
    const p = this.get();
    if (p.source !== "project" || !p.row) return undefined;
    return p.row.peers[peer] ?? (did ? p.row.peers[did] : undefined) ?? p.row.default;
  }
}

export function projectTool(project: string): string | null {
  const f = join(project, ".meshkore", "tool", "meshkore.py");
  return existsSync(f) ? f : null;
}

export function readPeersRow(project: string): PolicySource {
  const tool = projectTool(project);
  if (!tool) return { source: "local", row: null, why: "no .meshkore/tool/meshkore.py in the project" };
  const r = spawnSync(process.env.MESHKORE_PYTHON || "python3", [tool, "config", "get", "peers"], {
    cwd: project,
    encoding: "utf8",
    timeout: TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  if (r.error || r.status === null) {
    log("warn", "could not read the project's peers row", { err: r.error?.message ?? "timeout" });
    return { source: "local", row: null, why: "the project tool did not answer in time" };
  }
  let j: unknown;
  try {
    j = JSON.parse(r.stdout);
  } catch {
    return { source: "local", row: null, why: "the project tool's answer was not JSON" };
  }
  if (r.status !== 0) {
    const err = (j as { error?: unknown } | null)?.error;
    return { source: "local", row: null, why: typeof err === "string" && /unknown config/.test(err) ? "the project has no peers row" : "the project tool failed" };
  }
  const row = parseRow(j);
  if (!row) return { source: "local", row: null, why: "the project's peers row is not {default, peers}" };
  return { source: "project", row };
}

/** Accept the row itself or a wrapper the tool may add (`{value: …}`); drop entries that are not levels. */
export function parseRow(j: unknown): PeersRow | null {
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  let o = j as Record<string, unknown>;
  if (!("default" in o) && !("peers" in o) && o.value && typeof o.value === "object") o = o.value as Record<string, unknown>;
  if (!("default" in o) && !("peers" in o)) return null;
  const peers: Record<string, TrustLevel> = {};
  if (o.peers && typeof o.peers === "object" && !Array.isArray(o.peers))
    for (const [k, v] of Object.entries(o.peers as Record<string, unknown>)) if (typeof v === "string" && isTrustLevel(v)) peers[k] = v;
  const def = typeof o.default === "string" && isTrustLevel(o.default) ? o.default : undefined;
  return { ...(def ? { default: def } : {}), peers };
}
