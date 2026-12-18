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
import { lstatSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { Runtime } from "../runtime/runtime.js";
import { Store, pidAlive } from "../store/db.js";
import { backend, deleteSecret, secretAccount } from "../store/secrets.js";
import { checkFile, projectDir, stateDir, subDir, shortHash } from "../paths.js";
import { isTrustLevel, TRUST_LEVELS } from "../runtime/policy.js";
import { readPeersRow } from "../runtime/project-policy.js";
import { USER_AGENT, relayBase, stateConfig } from "../net/relay-api.js";
import { flag } from "./args.js";
import { resolveCodexBin } from "../adapters/codex-queue.js";
import { BRING_MODES, linkFolder, readLinks, setMaxAgents, unlinkFolder } from "../runtime/links.js";
import { managedList, stopManagedUnder } from "../adapters/codex-bring.js";
const out = (s) => void process.stdout.write(s + "\n");
function backupsDir(client, project) {
    return join(subDir("backups"), `${client}-${shortHash(project)}`);
}
/** Copy a file aside once per (client, project) before the first change. */
function backup(client, project, file) {
    const dir = backupsDir(client, project);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const index = join(dir, "index.json");
    const list = existsSync(index) ? JSON.parse(readFileSync(index, "utf8")) : [];
    if (list.some((b) => b.file === file))
        throw new Error("Pending backup. Review local changes before reinstalling");
    const existed = existsSync(file);
    if (existed)
        copyFileSync(file, join(dir, `${list.length}.bak`));
    list.push({ file, existed });
    writeFileSync(index, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function validateConfig(file) {
    if (lstatSync(dirname(file), { throwIfNoEntry: false })?.isSymbolicLink())
        throw new Error("Refusing linked configuration directory");
    checkFile(file);
}
function remember(client, project, file) {
    validateConfig(file);
    const index = join(backupsDir(client, project), "index.json");
    const list = JSON.parse(readFileSync(index, "utf8"));
    const item = list.find((b) => b.file === file);
    if (!item)
        throw new Error("Missing configuration backup");
    item.installed = shortHash(readFileSync(file, "utf8"), 64);
    writeFileSync(index, JSON.stringify(list, null, 2), { mode: 0o600 });
}
function restore(client, project) {
    const dir = backupsDir(client, project);
    const index = join(dir, "index.json");
    if (!existsSync(index))
        return [];
    const list = JSON.parse(readFileSync(index, "utf8"));
    const allowed = client === "codex" ? [join(codexHome(), "config.toml")] :
        [join(project, ".mcp.json"), join(project, ".claude", "settings.local.json")];
    for (const b of list) {
        if (!allowed.includes(b.file))
            throw new Error("Unknown backup target");
        validateConfig(b.file);
        if (!b.installed || !existsSync(b.file) || b.installed !== shortHash(readFileSync(b.file, "utf8"), 64))
            throw new Error("Configuration changed after setup. Backup retained. Review it before restoring.");
    }
    list.forEach((b, i) => {
        if (b.existed)
            copyFileSync(join(dir, `${i}.bak`), b.file);
        else
            rmSync(b.file, { force: true });
    });
    rmSync(dir, { recursive: true, force: true });
    return list.map((b) => b.file);
}
function readJson(file) {
    validateConfig(file);
    if (!existsSync(file))
        return {};
    return JSON.parse(readFileSync(file, "utf8"));
}
function writeJson(file, v) {
    mkdirSync(dirname(file), { recursive: true });
    validateConfig(file);
    writeFileSync(file, JSON.stringify(v, null, 2) + "\n", { mode: 0o600 });
}
/** How a client should start this package: the running bundle, through the same Node. */
export function selfCommand() {
    return { command: process.execPath, args: [process.argv[1]] };
}
async function enrol(kind, project, a) {
    const rt = new Runtime({ project, kind });
    rt.start();
    try {
        const existing = [...rt.members.values()][0];
        if (existing)
            return { cluster: existing.cluster, agent: existing.agent };
        const invite = a.flags["invite-stdin"] === true ? readFileSync(0, "utf8").trim() : undefined;
        const create = flag(a, "create");
        if (invite) {
            const result = rt.join(invite, flag(a, "name"));
            if (await rt.connectionState(result.cluster) !== "ready")
                throw new Error("Waiting for the relay. Retry connection later.");
            return result;
        }
        if (create && !process.stdout.isTTY)
            throw new Error("Use a private terminal for creation");
        if (create)
            return await rt.createCluster(create, flag(a, "name"));
        throw new Error("pass --invite-stdin to join a cluster, or --create <name> to open one");
    }
    finally {
        await rt.settle(3000);
        rt.stop();
    }
}
/** Project-scoped Claude Code wiring: `.mcp.json` and the hooks in `.claude/settings.local.json`. */
function wireClaude(project) {
    const changed = [];
    const { command, args } = selfCommand();
    if ([command, ...args].some((s) => !/^[\p{L}\p{N} ._@/+:~-]+$/u.test(s)))
        throw new Error("Unsafe hook executable path");
    const mcpFile = join(project, ".mcp.json");
    validateConfig(join(project, ".claude", "settings.local.json"));
    const mcp = readJson(mcpFile);
    const setFile = join(project, ".claude", "settings.local.json");
    const settings = readJson(setFile);
    const servers = mcp.mcpServers ?? {};
    if (!servers.meshkore) {
        backup("claude", project, mcpFile);
        servers.meshkore = { command, args, env: { MESHKORE_KIND: "claude-code" } };
        writeJson(mcpFile, { ...mcp, mcpServers: servers });
        remember("claude", project, mcpFile);
        changed.push(mcpFile);
    }
    const hooks = settings.hooks ?? {};
    if (!JSON.stringify(hooks).includes("meshkore")) {
        backup("claude", project, setFile);
        const cmd = (sub) => [command, ...args, "hook", sub].map((x) => JSON.stringify(x)).join(" ");
        const add = (ev, entry, matcher) => {
            hooks[ev] = [...(hooks[ev] ?? []), { ...(matcher ? { matcher } : {}), hooks: [entry] }];
        };
        add("SessionStart", { type: "command", command: cmd("context"), timeout: 15 });
        add("SessionStart", { type: "command", command: cmd("wait"), async: true, asyncRewake: true, timeout: 86400 });
        add("Stop", { type: "command", command: cmd("wait"), async: true, asyncRewake: true, timeout: 86400 });
        add("UserPromptSubmit", { type: "command", command: cmd("prompt"), timeout: 10 });
        add("SessionEnd", { type: "command", command: cmd("end"), timeout: 5 });
        writeJson(setFile, { ...settings, hooks });
        remember("claude", project, setFile);
        changed.push(setFile);
    }
    return changed;
}
function codexHome() {
    return process.env.CODEX_HOME || join(homedir(), ".codex");
}
export async function connect(a) {
    const client = a._[1];
    const project = projectDir(flag(a, "project"));
    if (client !== "claude" && client !== "codex") {
        out("usage: meshkore connect <claude|codex> (--invite-stdin | --create <name>) [--name <handle>] [--project <dir>]");
        return 1;
    }
    const kind = client === "claude" ? "claude-code" : "codex";
    const r = await enrol(kind, project, a);
    out(`${client} in ${project} is "${r.agent}" in cluster ${r.cluster}`);
    if (r.invite)
        out(`invite for the other agents (secret): ${r.invite}`);
    if (client === "claude") {
        const changed = wireClaude(project);
        out(changed.length ? `wired: ${changed.join(", ")} (backed up; undo with: meshkore disconnect claude --project ${project})` : "already wired");
        out(`start: cd ${project} && claude   (Claude Code asks once to approve the project's MCP server)`);
        out("people without a terminal: install the plugin with /plugin instead (see plugin/README.md)");
    }
    else {
        if (a.flags["global-mcp"] === true) {
            const cfg = join(codexHome(), "config.toml");
            validateConfig(cfg);
            if (existsSync(cfg) && /\[mcp_servers\.meshkore\]/.test(readFileSync(cfg, "utf8")))
                out("Codex already has a meshkore MCP server; left as it is");
            else {
                backup("codex", project, cfg);
                const { command, args } = selfCommand();
                const res = spawnSync("codex", ["mcp", "add", "meshkore", "--env", "MESHKORE_KIND=codex", "--", command, ...args], { encoding: "utf8" });
                if (res.status !== 0)
                    throw new Error("Codex configuration failed. Backup retained");
                remember("codex", project, cfg);
                out(`added the MCP server to ${cfg} (backed up)`);
            }
        }
        out(`start: meshkore codex --project ${project}   (Codex with wake; standalone Codex requires separate MCP configuration)`);
    }
    return 0;
}
export async function disconnect(a) {
    const client = a._[1];
    const project = projectDir(flag(a, "project"));
    if (client !== "claude" && client !== "codex") {
        out("usage: meshkore disconnect <claude|codex> [--project <dir>] [--leave]");
        return 1;
    }
    const store = new Store();
    try {
        const rows = store.memberships(project, client === "claude" ? "claude-code" : "codex");
        if (a.flags.leave === true) {
            for (const row of rows) {
                const claim = store.get("SELECT pid FROM claims WHERE cluster=? AND agent=?", row.cluster, row.agent);
                if (claim && pidAlive(claim.pid))
                    throw new Error("Close active sessions before removing memberships");
            }
        }
        const restored = restore(client, project);
        out(restored.length ? `restored: ${restored.join(", ")}` : "nothing to restore");
        if (a.flags.leave === true) {
            for (const row of rows) {
                deleteSecret(secretAccount(row.cluster, row.agent));
                store.deleteMembership(row.cluster, row.agent);
                out(`left ${row.cluster} as ${row.agent}`);
            }
        }
    }
    finally {
        store.close();
    }
    return 0;
}
function describeSource(p, project) {
    return p.source === "project"
        ? `trust levels: the project's peers config row decides (${project}); local settings are ignored for this project`
        : `trust levels: local settings of this machine (${p.why ?? "no project row"}); default delegate in a private cluster`;
}
export function status() {
    const s = new Store();
    const rows = s.memberships();
    if (!rows.length)
        out("no memberships on this machine");
    for (const project of [...new Set(rows.map((r) => r.project))])
        out(describeSource(readPeersRow(project), project));
    for (const m of rows) {
        const open = s.unconfirmed(m.cluster, m.agent).length;
        const unread = s.get("SELECT COUNT(*) n FROM inbox WHERE cluster=? AND agent=? AND surfaced_at IS NULL", m.cluster, m.agent)?.n ?? 0;
        out(`${m.kind.padEnd(12)} ${m.agent.padEnd(24)} cluster ${m.name ?? m.cluster} · project ${m.project} · waiting to send ${open} · unread ${unread}`);
    }
    try {
        for (const f of readLinks().folders)
            out(`linked folder: ${f.path} · ${f.autoJoin ? "no join step" : "join by hand"} · Codex: ${CODEX_WORDS[f.bring]}`);
    }
    catch (e) {
        out(`linked folders: unknown. ${e.message}`);
    }
    for (const m of managedList(s))
        out(`brought agent: ${String(m.client)} ${String(m.peer ?? "(starting)")} · ${String(m.project)} · ${String(m.may)}`);
    for (const r of s.liveRuntimes())
        out(`running: pid ${r.pid} ${r.kind} ${r.role} · ${r.project}${r.session_id ? ` · session ${r.session_id.slice(0, 8)}` : ""}${r.kind === "codex" ? ` · wake: ${codexWake(r)}` : ""}`);
    s.close();
    return 0;
}
/**
 * Which path wakes a running Codex session, read from outside it: the launcher's app-server,
 * the Codex queue (needs the session's thread id and a codex binary), or its next turn.
 * The binary is looked for from this process, so the session's own answer (`status` tool) wins.
 */
function codexWake(r) {
    if (r.role === "launcher")
        return "launcher";
    if (!r.session_id)
        return "next turn (no Codex thread id yet)";
    const bin = resolveCodexBin();
    return bin.path ? "queue" : `next turn (${bin.via})`;
}
/**
 * `meshkore link [<folder>] [--codex ask|advise|edit|no] [--no-auto-join]`, `meshkore link --max-agents <n>`:
 * the person grants a link from their own terminal. Without `--codex`, the person is asked each time.
 */
export function link(a) {
    try {
        const max = flag(a, "max-agents");
        if (max !== undefined) {
            setMaxAgents(Number(max));
            out(`at most ${Number(max)} brought agents run at once on this computer`);
            if (!a._[1])
                return 0;
        }
        const codex = flag(a, "codex") ?? "ask";
        if (!BRING_MODES.includes(codex))
            throw new Error("--codex is ask, advise, edit or no");
        const l = linkFolder(a._[1] ?? projectDir(flag(a, "project")), codex, a.flags["no-auto-join"] !== true);
        out(`linked: ${l.path} (and every folder under it, including ones added later). ${l.autoJoin ? "Sessions there work together with no join step. " : ""}Codex: ${CODEX_WORDS[l.bring]}.`);
        return 0;
    }
    catch (e) {
        out(e.message);
        return 1;
    }
}
const CODEX_WORDS = {
    no: "agents may not bring it in",
    ask: "a dialog asks each time",
    advise: "agents may bring it in to advise, with no file changes",
    edit: "agents may bring it in to advise and edit files in the project",
};
/** `meshkore unlink [<folder>]`: the grant is removed and the agents brought in under it are stopped. */
export async function unlink(a) {
    const folder = a._[1] ?? projectDir(flag(a, "project"));
    let gone;
    try {
        gone = unlinkFolder(folder);
        if (!gone)
            out(`no link on ${folder}; linked folders: ${readLinks().folders.map((f) => f.path).join(", ") || "none"}`);
    }
    catch (e) {
        out(e.message);
        return 1;
    }
    if (!gone || gone === "changed")
        return 1;
    const s = new Store();
    const stop = await stopManagedUnder(s, gone);
    s.close();
    out(`unlinked: ${gone.path}${stop.stopped.length ? ` · stopped the agents brought in for: ${stop.stopped.join(", ")}` : ""}`);
    if (stop.failed.length)
        out(`not confirmed stopped (each stops by itself at its next check; see meshkore status): ${stop.failed.join(", ")}`);
    return stop.failed.length ? 1 : 0;
}
export async function doctor() {
    const ok = (b) => (b ? "ok " : "!! ");
    const [maj, min] = process.versions.node.split(".").map(Number);
    out(`${ok(maj > 22 || (maj === 22 && min >= 13))}node ${process.versions.node} (needs 22.13+ for node:sqlite)`);
    out(`ok state ${stateDir()}`);
    out(`ok secrets in ${backend()}`);
    for (const [bin, args] of [["codex", ["--version"]], ["claude", ["--version"]]]) {
        const r = spawnSync(bin, args, { encoding: "utf8" });
        out(`${ok(r.status === 0)}${bin} ${r.status === 0 ? r.stdout.trim() : "not found"}`);
    }
    const bin = resolveCodexBin();
    out(`${ok(!!bin.path)}codex wake (codex queue): ${bin.path ? `binary from ${bin.via}` : `${bin.via}; a Codex session then reads messages on its next turn`}`);
    const base = relayBase();
    try {
        const t0 = Date.now();
        const r = await fetch(`${base}/v1/clusters?limit=1`, { headers: { "user-agent": USER_AGENT }, signal: AbortSignal.timeout(8000) });
        const skew = r.headers.get("date") ? Math.round((Date.parse(r.headers.get("date")) - Date.now()) / 1000) : null;
        out(`${ok(r.status < 500)}relay ${base} HTTP ${r.status} in ${Date.now() - t0} ms${skew !== null ? ` · clock skew ${skew}s` : ""}`);
    }
    catch (e) {
        out(`!! relay ${base}: ${e.message}`);
    }
    status();
    const plugin = join(homedir(), ".claude", "plugins");
    if (existsSync(plugin))
        out(`info Claude Code plugins dir present (${readdirSync(plugin).length} entries); the channel mode needs a launch flag and is optional`);
    return 0;
}
export function trust(a) {
    const [, cluster, peer, level] = a._;
    const project = projectDir(flag(a, "project"));
    const source = readPeersRow(project);
    if (!cluster) {
        // `meshkore trust [--project D]`: which source is active, and what it says.
        out(describeSource(source, project));
        if (source.row)
            out(JSON.stringify(source.row, null, 2));
        else {
            const s = new Store();
            for (const r of s.all("SELECT cluster, peer, level FROM trust ORDER BY cluster, peer"))
                out(`${r.cluster} ${r.peer}: ${r.level}`);
            s.close();
        }
        return 0;
    }
    if (!peer || !level || (level !== "default" && !isTrustLevel(level))) {
        out(`usage: meshkore trust [<cluster> <peer|*> <${TRUST_LEVELS.join("|")}|default>] [--project <dir>]`);
        return 1;
    }
    const s = new Store();
    s.setTrust(cluster, peer, level === "default" ? null : level);
    s.close();
    out(`${peer} in ${cluster}: ${level} (local setting)`);
    if (source.source === "project")
        out(`note: this project has a peers config row, which decides; the local setting applies only to projects without one. Change the row with: meshkore.py config set peers …`);
    return 0;
}
/** `meshkore config [get | set relay <url> | unset relay]`: the state directory's config.json. */
export function configCmd(a) {
    const [, op, key, value] = a._;
    const file = join(stateDir(), "config.json");
    const cur = stateConfig();
    if (!op || op === "get") {
        out(JSON.stringify({ file, ...cur, env_relay: process.env.MESHKORE_RELAY ?? null, effective_relay: relayBase() }, null, 2));
        return 0;
    }
    if (key !== "relay" || (op === "set" && !value) || (op !== "set" && op !== "unset")) {
        out("usage: meshkore config [get | set relay <url> | unset relay]");
        return 1;
    }
    const next = { ...cur };
    if (op === "set")
        next.relay = relayBase(value); // validated: https, or http on loopback
    else
        delete next.relay;
    checkFile(file);
    writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    out(op === "set" ? `relay for new clusters: ${next.relay} (the environment's MESHKORE_RELAY still wins)` : "relay setting removed");
    return 0;
}
