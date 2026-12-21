/**
 * Does the session that started this server have a window the person can see?
 *
 * Teams are for sessions the person can open, read and stop. A run with no window never joins
 * one, whatever folder link or stored membership would place it there:
 *
 *   - Claude Code in print mode or driven through its SDK (`claude -p`, an entrypoint `sdk-*`);
 *   - Codex in its non-interactive mode (`codex exec`);
 *   - this server started by an agent from its own shell or a script, instead of by the client
 *     as its configured MCP server (no client kind in the environment, and something other than
 *     node or npm between it and the Claude Code or Codex process above it).
 *
 * Decided from the process's own environment and its ancestors, at start. A host that cannot be
 * recognised (another MCP client, or a platform with no process listing) is taken as visible.
 */

import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { ancestors } from "./runtime.js";

export interface Proc {
  /** The executable, as `ps -o comm=` prints it. */
  exe: string;
  /** Its whole command line. */
  args: string;
}

const HOSTS = new Set(["claude", "codex"]);
/** What sits between a client and the MCP server it starts through npx. */
const LAUNCH = /^(node|npm|npx|npm exec .*|npx .*|disclaimer)$/i;

function hostName(p: Proc): string {
  return basename(p.exe.trim()).toLowerCase().replace(/\.exe$/, "");
}

/** Why this host has no window, or null when it has one (or cannot be told). */
export function hiddenHost(env: NodeJS.ProcessEnv, chain: Proc[]): string | null {
  if ((env.CLAUDE_CODE_ENTRYPOINT ?? "").toLowerCase().startsWith("sdk")) return "Claude Code driven through its SDK or in print mode";
  const at = chain.findIndex((p) => HOSTS.has(hostName(p)));
  if (at < 0) return null;
  const host = chain[at] as Proc;
  const words = host.args.split(/\s+/).slice(1);
  if (hostName(host) === "claude" && words.some((w) => w === "-p" || w === "--print")) return "Claude Code in print mode";
  if (hostName(host) === "codex" && words.includes("exec") && !words.includes("app-server")) return "Codex in its non-interactive mode";
  const configured = !!env.MESHKORE_KIND || !!env.CLAUDE_PROJECT_DIR;
  if (!configured && chain.slice(0, at).some((p) => !LAUNCH.test(basename(p.exe.trim())))) return "this server was started from an agent's shell, not by the application";
  return null;
}

/** This process's ancestors, nearest first (none where `ps` is not available). */
export function hostChain(): Proc[] {
  if (process.platform === "win32") return [];
  const out: Proc[] = [];
  for (const pid of ancestors(process.pid, 12)) {
    const exe = (spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
    const args = (spawnSync("ps", ["-o", "args=", "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
    if (exe) out.push({ exe, args });
  }
  return out;
}

export const NO_WINDOW = (why: string): string =>
  `This run has no window the person can see (${why}). MeshKore teams work only in a session the person can open, read and stop: Claude Code or Codex in its application or terminal. Nothing was joined, sent or read. Tell whoever started this run; do not start the MeshKore server another way.`;
