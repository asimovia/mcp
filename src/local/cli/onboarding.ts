/**
 * Developer onboarding (AC-16): connect, disconnect, status, doctor, trust.
 * The person's own path has no terminal (the Claude Code plugin; a prompt
 * pasted into Codex); these commands are for developers and for an agent
 * that carries out the pasted prompt.
 *
 * Config files are never overwritten: an existing `meshkore` entry is left
 * alone, every file is backed up before it is changed, and `disconnect`
 * restores the backups.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { Runtime } from "../runtime/runtime.js";
import { Store } from "../store/db.js";
import { backend } from "../store/secrets.js";
import { projectDir, stateDir, subDir, shortHash } from "../paths.js";
import { isTrustLevel, TRUST_LEVELS } from "../runtime/policy.js";
import { relayBase } from "../net/relay-api.js";
import { flag, type Args } from "./args.js";

const out = (s: string): void => void process.stdout.write(s + "\n");

interface Backup {
  file: string;
  existed: boolean;
}

function backupsDir(client: string, project: string): string {
  return join(subDir("backups"), `${client}-${shortHash(project)}`);
}

/** Copy a file aside once per (client, project) before the first change. */
function backup(client: string, project: string, file: string): void {
  const dir = backupsDir(client, project);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const index = join(dir, "index.json");
  const list: Backup[] = existsSync(index) ? (JSON.parse(readFileSync(index, "utf8")) as Backup[]) : [];
  if (list.some((b) => b.file === file)) return;
  const existed = existsSync(file);
  if (existed) copyFileSync(file, join(dir, `${list.length}.bak`));
  list.push({ file, existed });
  writeFileSync(index, JSON.stringify(list, null, 2), { mode: 0o600 });
}

function restore(client: string, project: string): string[] {
  const dir = backupsDir(client, project);
  const index = join(dir, "index.json");
  if (!existsSync(index)) return [];
  const list = JSON.parse(readFileSync(index, "utf8")) as Backup[];
  list.forEach((b, i) => {
    if (b.existed) copyFileSync(join(dir, `${i}.bak`), b.file);
    else rmSync(b.file, { force: true });
  });
  rmSync(dir, { recursive: true, force: true });
  return list.map((b) => b.file);
}

function readJson(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

function writeJson(file: string, v: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(v, null, 2) + "\n");
}

/** How a client should start this package: the running bundle, through the same Node. */
export function selfCommand(): { command: string; args: string[] } {
  return { command: process.execPath, args: [process.argv[1] as string] };
}

async function enrol(kind: string, project: string, a: Args): Promise<{ cluster: string; agent: string; invite?: string }> {
  const rt = new Runtime({ project, kind });
  rt.start();
  try {
    const existing = [...rt.members.values()][0];
    if (existing) return { cluster: existing.cluster, agent: existing.agent };
    const invite = flag(a, "invite");
    const create = flag(a, "create");
    if (invite) return rt.join(invite, flag(a, "name"));
    if (create) return await rt.createCluster(create, flag(a, "name"));
    throw new Error("pass --invite <mk1…> to join a cluster, or --create <name> to open one");
  } finally {
    await rt.settle(3000);
    rt.stop();
  }
}

/** Project-scoped Claude Code wiring: `.mcp.json` and the hooks in `.claude/settings.local.json`. */
function wireClaude(project: string): string[] {
  const changed: string[] = [];
  const { command, args } = selfCommand();
  const mcpFile = join(project, ".mcp.json");
  const mcp = readJson(mcpFile);
  const servers = (mcp.mcpServers as Record<string, unknown> | undefined) ?? {};
  if (!servers.meshkore) {
    backup("claude", project, mcpFile);
    servers.meshkore = { command, args, env: { MESHKORE_KIND: "claude-code" } };
    writeJson(mcpFile, { ...mcp, mcpServers: servers });
    changed.push(mcpFile);
  }
  const setFile = join(project, ".claude", "settings.local.json");
  const settings = readJson(setFile);
  const hooks = (settings.hooks as Record<string, unknown[]> | undefined) ?? {};
  if (!JSON.stringify(hooks).includes("meshkore")) {
    backup("claude", project, setFile);
    const cmd = (sub: string): string => [command, ...args, "hook", sub].map((x) => JSON.stringify(x)).join(" ");
    const add = (ev: string, entry: Record<string, unknown>, matcher?: string): void => {
      hooks[ev] = [...(hooks[ev] ?? []), { ...(matcher ? { matcher } : {}), hooks: [entry] }];
    };
    add("SessionStart", { type: "command", command: cmd("context"), timeout: 15 });
    add("SessionStart", { type: "command", command: cmd("wait"), async: true, asyncRewake: true, timeout: 86400 });
    add("Stop", { type: "command", command: cmd("wait"), async: true, asyncRewake: true, timeout: 86400 });
    add("UserPromptSubmit", { type: "command", command: cmd("prompt"), timeout: 10 });
    add("SessionEnd", { type: "command", command: cmd("end"), timeout: 5 });
    writeJson(setFile, { ...settings, hooks });
    changed.push(setFile);
  }
  return changed;
}

function codexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), ".codex");
}

export async function connect(a: Args): Promise<number> {
  const client = a._[1];
  const project = projectDir(flag(a, "project"));
  if (client !== "claude" && client !== "codex") {
    out("usage: meshkore-mcp connect <claude|codex> (--invite <mk1…> | --create <name>) [--name <handle>] [--project <dir>]");
    return 1;
  }
  const kind = client === "claude" ? "claude-code" : "codex";
  const r = await enrol(kind, project, a);
  out(`${client} in ${project} is "${r.agent}" in cluster ${r.cluster}`);
  if (r.invite) out(`invite for the other agents (secret): ${r.invite}`);
  if (client === "claude") {
    const changed = wireClaude(project);
    out(changed.length ? `wired: ${changed.join(", ")} (backed up; undo with: meshkore-mcp disconnect claude --project ${project})` : "already wired");
    out(`start: cd ${project} && claude   (Claude Code asks once to approve the project's MCP server)`);
    out("people without a terminal: install the plugin with /plugin instead (see plugin/README.md)");
  } else {
    if (a.flags["global-mcp"] === true) {
      const cfg = join(codexHome(), "config.toml");
      if (existsSync(cfg) && /\[mcp_servers\.meshkore\]/.test(readFileSync(cfg, "utf8"))) out("Codex already has a meshkore MCP server; left as it is");
      else {
        backup("codex", project, cfg);
        const { command, args } = selfCommand();
        const res = spawnSync("codex", ["mcp", "add", "meshkore", "--env", "MESHKORE_KIND=codex", "--", command, ...args], { encoding: "utf8" });
        out(res.status === 0 ? `added the MCP server to ${cfg} (backed up)` : `codex mcp add failed: ${res.stderr.slice(0, 300)}`);
      }
    }
    out(`start: meshkore-mcp codex --project ${project}   (Codex with wake; a Codex started on its own gets messages on its next turn only)`);
  }
  return 0;
}

export async function disconnect(a: Args): Promise<number> {
  const client = a._[1];
  const project = projectDir(flag(a, "project"));
  if (client !== "claude" && client !== "codex") {
    out("usage: meshkore-mcp disconnect <claude|codex> [--project <dir>] [--leave]");
    return 1;
  }
  const restored = restore(client, project);
  out(restored.length ? `restored: ${restored.join(", ")}` : "nothing to restore");
  if (a.flags.leave === true) {
    const rt = new Runtime({ project, kind: client === "claude" ? "claude-code" : "codex" });
    rt.start();
    for (const c of [...rt.members.keys()]) out(`left ${JSON.stringify(rt.leave(c))}`);
    rt.stop();
  }
  return 0;
}

export function status(): number {
  const s = new Store();
  const rows = s.memberships();
  if (!rows.length) out("no memberships on this machine");
  for (const m of rows) {
    const open = s.unconfirmed(m.cluster, m.agent).length;
    const unread = s.get<{ n: number }>("SELECT COUNT(*) n FROM inbox WHERE cluster=? AND agent=? AND surfaced_at IS NULL", m.cluster, m.agent)?.n ?? 0;
    out(`${m.kind.padEnd(12)} ${m.agent.padEnd(24)} cluster ${m.name ?? m.cluster} · project ${m.project} · waiting to send ${open} · unread ${unread}`);
  }
  for (const r of s.liveRuntimes()) out(`running: pid ${r.pid} ${r.kind} ${r.role} · ${r.project}${r.session_id ? ` · session ${r.session_id.slice(0, 8)}` : ""}`);
  s.close();
  return 0;
}

export async function doctor(): Promise<number> {
  const ok = (b: boolean): string => (b ? "ok " : "!! ");
  const [maj, min] = process.versions.node.split(".").map(Number) as [number, number];
  out(`${ok(maj > 22 || (maj === 22 && min >= 13))}node ${process.versions.node} (needs 22.13+ for node:sqlite)`);
  out(`ok state ${stateDir()}`);
  out(`ok secrets in ${backend()}`);
  for (const [bin, args] of [["codex", ["--version"]], ["claude", ["--version"]]] as const) {
    const r = spawnSync(bin, args, { encoding: "utf8" });
    out(`${ok(r.status === 0)}${bin} ${r.status === 0 ? r.stdout.trim() : "not found"}`);
  }
  const base = relayBase();
  try {
    const t0 = Date.now();
    const r = await fetch(`${base}/v1/clusters?limit=1`, { signal: AbortSignal.timeout(8000) });
    const skew = r.headers.get("date") ? Math.round((Date.parse(r.headers.get("date") as string) - Date.now()) / 1000) : null;
    out(`${ok(r.status < 500)}relay ${base} HTTP ${r.status} in ${Date.now() - t0} ms${skew !== null ? ` · clock skew ${skew}s` : ""}`);
  } catch (e) {
    out(`!! relay ${base}: ${(e as Error).message}`);
  }
  status();
  const plugin = join(homedir(), ".claude", "plugins");
  if (existsSync(plugin)) out(`info Claude Code plugins dir present (${readdirSync(plugin).length} entries); the channel mode needs a launch flag and is optional`);
  return 0;
}

export function trust(a: Args): number {
  const [, cluster, peer, level] = a._;
  if (!cluster || !peer || !level || (level !== "default" && !isTrustLevel(level))) {
    out(`usage: meshkore-mcp trust <cluster> <peer|*> <${TRUST_LEVELS.join("|")}|default>`);
    return 1;
  }
  const s = new Store();
  s.setTrust(cluster, peer, level === "default" ? null : level);
  s.close();
  out(`${peer} in ${cluster}: ${level}`);
  return 0;
}
