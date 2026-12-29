/** Only a native desktop conversation can participate in a team. */
import { spawnSync } from "node:child_process";
import { hostApp } from "../adapters/codex-app.js";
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

export function hiddenHost(env: NodeJS.ProcessEnv, chain: Proc[]): string | null {
  if (env.MESHKORE_LAUNCHER) return "legacy launcher";
  const entry = env.CLAUDE_CODE_ENTRYPOINT?.toLowerCase();
  if (entry?.startsWith("sdk")) return "Claude Code SDK";
  const at = chain.findIndex(p => HOSTS.has(hostName(p)));
  const host = chain[at];
  if (!host) return "unverified desktop host";
  const words = host.args.split(/\s+/);
  if (words.some(w => /^(--bg|--background|--headless|--remote-control|--print|-p)(=|$)/.test(w))) return "background, terminal or print mode";
  if (words.includes("exec")) return "non-interactive mode";
  if (chain.slice(0, at).some(p => !LAUNCH.test(basename(p.exe.trim())))) return "agent's shell";
  const parent = chain[at + 1];
  if (hostName(host) === "codex") {
    const app = parent && /^\/Applications\/ChatGPT\.app\/Contents\/Frameworks\/Codex Framework\.framework\/Versions\/[\d.]+\/Helpers\/Codex \(Aperitif\)\.app\/Contents\/MacOS\/Codex \(Aperitif\)$/.test(parent.exe) ? chain[at + 2] : parent;
    if (!app || !words.includes("app-server") || !hostApp([host.exe, app.exe], "darwin")) return "Codex outside its desktop app";
    return null;
  }
  const main = parent && hostName(parent) === "disclaimer" ? chain[at + 2] : parent;
  if (!/\/claude\.app\/Contents\/MacOS\/claude$/.test(host.exe) ||
      !main || !/\/Claude\.app\/Contents\/MacOS\/Claude$/.test(main.exe))
    return "Claude Code outside its desktop app";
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
  `This run has no window the person can see (${why}). MeshKore teams work only in a session the person can open, read and stop: Claude Code or Codex in its native desktop application. Nothing was joined, sent or read. Tell whoever started this run; do not start the MeshKore server another way.`;
