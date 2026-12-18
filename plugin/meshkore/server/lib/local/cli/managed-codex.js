/**
 * `meshkore managed-codex` — the Codex a session brought into its team (AC-49). Not a command for
 * people: it runs only for a start that a session registered, and it is not the interactive launcher.
 *
 * Rules that hold here:
 * - One team: the runtime restores and joins only the team the parent named (id and transport are
 *   given apart from the invite and checked before and after joining). Anything else ends the start.
 * - Its own identity: client kind `codex-managed`, its own memberships and handle, a new thread at
 *   every start. It never resumes a thread, and never reads the person's Codex sessions.
 * - An enforced profile, set here on the thread and checked against what the server reports: no
 *   approvals (every request is declined, none is ever granted), a read-only sandbox, or one that
 *   may write inside the project only when the person's link says so; the project as working
 *   directory; no MCP server other than MeshKore, offering the message tools only.
 * - It owns its app-server: started here, spoken to on its standard input and output (no socket to
 *   attach to), stopped with this process, and ended by the loss of its pipe if this process dies.
 * - It reports through the registry row of its own generation: `ready` only after the team link,
 *   the sign-in, the model and the thread are all confirmed; else `failed` with a fixed code.
 * - It runs only under the grant it was started on: the revision of the person's grant is read
 *   (never from memory) at the start, at every check and before every turn; a grant that changed
 *   or is gone ends it. Nothing here falls back to a default permission.
 * - It stops by itself: asked to (the control socket, or `stopping` written to its registration),
 *   superseded, its grant withdrawn, its app-server gone, or idle. Its registration stays
 *   (`stopping`) until the app-server and everything it forked are confirmed gone.
 * - Its log holds fixed codes and whole, redacted, length-bounded lines only.
 */
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ControlServer } from "../runtime/control.js";
import { Runtime, controlSocketFor, transportOf } from "../runtime/runtime.js";
import { attachControl } from "../mcp/server.js";
import { isAbsolute } from "node:path";
import { AppServerClient, CodexWaker, MANAGED_KIND, groupAlive, mcpOverrides, stopAppServer } from "../adapters/codex.js";
import { findOpenTeam } from "../runtime/open-teams.js";
import { canonicalDir, grantFor, sameFolder, under } from "../runtime/links.js";
import { parseInvite } from "../protocol/invite.js";
import { relayBase } from "../net/relay-api.js";
import { Store, procStart } from "../store/db.js";
import { LineLog, log, redact } from "../log.js";
import { flag } from "./args.js";
class Failed extends Error {
    code;
    constructor(code, detail = "") {
        super(detail || code);
        this.code = code;
    }
}
/** One record of this process's log: a single line, redacted whole, of bounded length. */
const say = (s) => void process.stderr.write(`${new Date().toISOString()} managed-codex: ${redact(s.replace(/\s+/g, " ")).slice(0, 600)}\n`);
/** The message tools a managed agent is offered. */
const OFFERED = ["inbox", "send", "status"];
/** How long the MeshKore server of the thread is given to report that it runs. */
const MCP_READY_MS = 30_000;
/** An MCP server name as it may go in a configuration key. */
const SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * A task has no time limit: it runs until it is done. Only one that has gone silent is stopped —
 * no word from the app-server for this long (minutes; `MESHKORE_STALL_MIN`, 10 to 480, default 45).
 */
const STALL_MS = (() => {
    const n = Number(process.env.MESHKORE_STALL_MIN);
    return (Number.isFinite(n) && n >= 10 && n <= 480 ? n : 45) * 60_000;
})();
/** The sandbox a thread reports, as one of the two this agent may run under, or null. */
function sandboxKind(v) {
    const t = typeof v === "string" ? v : v && typeof v === "object" ? String(v.type ?? "") : "";
    return t === "read-only" || t === "readOnly" ? "read-only" : t === "workspace-write" || t === "workspaceWrite" ? "workspace-write" : null;
}
/** The other MCP servers of the person's Codex configuration: each is switched off for this agent. */
function otherMcpServers(codexBin, cwd) {
    const r = spawnSync(codexBin, ["mcp", "list", "--json"], { cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    if (r.status !== 0)
        throw new Failed("POLICY_UNSUPPORTED", "codex mcp list failed");
    let list;
    try {
        list = JSON.parse(r.stdout);
    }
    catch {
        throw new Failed("POLICY_UNSUPPORTED", "codex mcp list did not print JSON");
    }
    if (!Array.isArray(list))
        throw new Failed("POLICY_UNSUPPORTED", "codex mcp list did not print a list");
    const names = list.map((s) => String(s?.name ?? "")).filter((n) => n !== "meshkore");
    if (!names.every((n) => SERVER_NAME.test(n)))
        throw new Failed("POLICY_UNSUPPORTED", "an MCP server name cannot be switched off safely");
    return names;
}
/**
 * Features of Codex a managed agent runs without: connectors, plugins and their servers, browser
 * and computer control, sub-agents, hooks, image generation.
 */
const WITHOUT = ["apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "computer_use", "in_app_browser", "in_app_local_automation", "multi_agent", "hooks", "image_generation"];
/** What `codex features list` says, whole: every line a name, a stage and on/off. Anything else is not an answer. */
function featureList(codexBin, cwd, extra) {
    const r = spawnSync(codexBin, ["features", "list", ...extra], { cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    if (r.status !== 0 || typeof r.stdout !== "string")
        throw new Failed("FEATURES_UNKNOWN", "codex features list failed");
    const out = new Map();
    for (const line of r.stdout.split("\n")) {
        if (!line.trim())
            continue;
        const m = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s+\S.*\s(true|false)$/.exec(line.trim());
        if (!m || out.has(m[1]))
            throw new Failed("FEATURES_UNKNOWN", "codex features list printed a line that is not a feature");
        out.set(m[1], m[2] === "true");
    }
    if (!out.size)
        throw new Failed("FEATURES_UNKNOWN", "codex features list printed nothing");
    return out;
}
/**
 * The arguments that switch off those of `WITHOUT` this Codex has, established, not assumed: the
 * list is read, then read again with those arguments, and each of them must be reported off. A
 * list that cannot be read or understood, or a feature still on, and nothing is started. A name
 * this Codex does not list is a feature it does not have.
 */
function featuresOff(codexBin, cwd) {
    const before = featureList(codexBin, cwd, []);
    const had = WITHOUT.filter((f) => before.has(f));
    const off = had.flatMap((f) => ["--disable", f]);
    const now = featureList(codexBin, cwd, off);
    // Each feature this Codex listed must be reported off: one that is missing from the second list is not confirmed.
    const on = had.filter((f) => now.get(f) !== false);
    if (on.length)
        throw new Failed("FEATURES_UNKNOWN", `not confirmed off: ${on.join(",")}`);
    return off;
}
export async function managedCodex(a) {
    const generation = flag(a, "generation") ?? "";
    const cluster = flag(a, "cluster") ?? "";
    const transport = flag(a, "transport");
    const team = flag(a, "team");
    const codexBin = flag(a, "codex-bin") ?? "";
    const model = flag(a, "model");
    const idleMs = Number(flag(a, "idle-ms") ?? 30 * 60_000);
    const checkMs = Number(flag(a, "check-ms") ?? 10_000);
    const stopMs = Number(flag(a, "stop-ms") ?? 3000);
    const mcpReadyMs = Number(flag(a, "mcp-ready-ms") ?? MCP_READY_MS);
    const store = new Store();
    const row = store.managedByGeneration(generation);
    // Only a start that a session registered runs: this is not a command for people.
    if (!row || row.state !== "starting" || row.cluster !== cluster || !codexBin || !transport || !["relay", "daemon", "direct"].includes(transport)) {
        store.close();
        process.stderr.write("meshkore: managed-codex runs only for a start registered by a session (cluster action bring)\n");
        return 1;
    }
    const project = canonicalDir(flag(a, "project") ?? "");
    // The project folder as the session saw it when this start was allowed: device and inode.
    const [dev, ino] = (flag(a, "folder-id") ?? "").split(":").map(Number);
    const unmoved = () => !!project && Number.isSafeInteger(dev) && Number.isSafeInteger(ino) && sameFolder({ path: project, dev: dev, ino: ino });
    let rt = null;
    let ctl = null;
    let child = null;
    let client = null;
    let stopping = false;
    /**
     * End this process and everything it started. `failure`: the start did not reach ready. The
     * registration is released (deleted, or `failed`) only once the app-server and everything it
     * forked are confirmed gone; if that cannot be confirmed it stays `stopping`.
     */
    const stop = async (failure, detail = "") => {
        if (stopping)
            return new Promise(() => undefined);
        stopping = true;
        if (failure)
            say(`start failed: ${failure}${detail ? ` (${detail.slice(0, 300)})` : ""}`);
        else {
            say("stopping");
            store.setManaged(generation, { state: "stopping" });
        }
        try {
            client?.close();
        }
        catch {
            /* closed */
        }
        const c = child;
        let gone = true;
        if (c?.pid) {
            await stopAppServer(c, stopMs);
            for (let i = 0; i < 30 && groupAlive(c.pid); i++)
                await new Promise((r) => setTimeout(r, 100));
            gone = !groupAlive(c.pid);
        }
        if (!gone) {
            say("STOP_UNVERIFIED: the app-server's processes could not be confirmed gone");
            store.setManaged(generation, { state: "stopping", error: "STOP_UNVERIFIED" });
        }
        else if (failure)
            store.setManaged(generation, { state: "failed", error: failure, failures: row.failures + (failure === "GRANT_CHANGED" ? 0 : 1) });
        else
            store.deleteManaged(generation);
        rt?.stop();
        ctl?.close();
        store.close();
        process.exit(failure || !gone ? 1 : 0);
    };
    // Before anything is started: a signal at any point of the start ends it cleanly.
    process.on("SIGINT", () => void stop());
    process.on("SIGTERM", () => void stop());
    try {
        if (!project || project !== row.project || !unmoved())
            throw new Failed("PROJECT_GONE");
        // The invite arrives on standard input, unless the team is an open one of this computer (then nothing arrives at all).
        const handed = team ? "" : readFileSync(0, "utf8").trim();
        if (transport === "relay") {
            try {
                relayBase(); // an address with credentials in it is refused before it can reach any argument
            }
            catch {
                throw new Failed("TEAM_UNAVAILABLE", "relay address refused");
            }
        }
        // What this start may do is what the person's grant says now, and only if it is still the grant
        // the session was authorized on. Anything else (changed, gone, not recognised) starts nothing.
        const profile = row.profile;
        const granted = () => {
            try {
                const g = grantFor(project);
                return g.rev === row.grant_rev && g.link?.bring !== "no" && (profile !== "edit" || g.link?.bring === "edit");
            }
            catch {
                return false;
            }
        };
        if ((profile !== "advise" && profile !== "edit") || !row.grant_rev || !granted())
            throw new Failed("GRANT_CHANGED");
        const sandbox = profile === "edit" ? "workspace-write" : "read-only";
        /** Still registered, not asked to stop, and under the same grant. */
        const stands = () => {
            const now = store.managedByGeneration(generation);
            return !!now && now.state !== "stopping" && granted();
        };
        rt = new Runtime({ project, kind: MANAGED_KIND, store, only: cluster });
        const ctlPath = controlSocketFor(rt.instance);
        ctl = new ControlServer(ctlPath);
        attachControl(rt, ctl);
        ctl.on("/stop", () => {
            setTimeout(() => void stop(), 20);
            return { stopping: true };
        });
        await ctl.listen();
        rt.start(ctlPath, "launcher");
        store.setManaged(generation, { pid: process.pid, instance: rt.instance, pid_start: procStart(process.pid) });
        // ── the one team ──
        if (!rt.members.has(cluster)) {
            const invite = team ? findOpenTeam(transport === "daemon" ? "daemon" : "direct", team) : handed;
            let named;
            try {
                named = parseInvite(invite ?? "");
            }
            catch {
                throw new Failed("TEAM_MISMATCH", "no usable invite");
            }
            if (named.cluster !== cluster || named.transport !== transport)
                throw new Failed("TEAM_MISMATCH", "the invite names another team");
            rt.join(invite, undefined, team ? { name: team } : {});
        }
        const member = rt.members.get(cluster);
        if (!member || rt.members.size !== 1 || transportOf(member.row.relay) !== transport)
            throw new Failed("TEAM_MISMATCH", "not in exactly the team named");
        let link = "";
        try {
            link = await rt.connectionState(cluster);
            for (let i = 0; link !== "ready" && i < 40; i++) {
                await new Promise((r) => setTimeout(r, 250));
                link = rt.members.get(cluster)?.link.state ?? "gone";
            }
        }
        catch (e) {
            throw new Failed("TEAM_UNAVAILABLE", e.message);
        }
        if (link !== "ready")
            throw new Failed("TEAM_UNAVAILABLE", `link ${link}`);
        // ── its own app-server, under the profile ──
        const self = process.argv[1];
        const config = [
            ...mcpOverrides(process.execPath, [...process.execArgv, self], project, rt.instance, true, true),
            // Each other server becomes a complete entry of its own that is switched off (a bare `enabled` is refused for a server a plugin defines).
            ...otherMcpServers(codexBin, project).flatMap((n) => [`mcp_servers.${n}.command=${JSON.stringify(process.execPath)}`, `mcp_servers.${n}.args=["-e",""]`, `mcp_servers.${n}.enabled=false`]),
            `approval_policy="never"`,
            `sandbox_mode=${JSON.stringify(sandbox)}`,
            "sandbox_workspace_write.network_access=false",
            "sandbox_workspace_write.exclude_slash_tmp=true",
            "sandbox_workspace_write.exclude_tmpdir_env_var=true",
            "sandbox_workspace_write.writable_roots=[]",
            `web_search="disabled"`,
        ];
        const args = ["app-server", "--listen", "stdio://"];
        args.push(...featuresOff(codexBin, project));
        for (const c of config)
            args.push("-c", c);
        // Leader of its own process group, so that it and everything it forks can be ended and checked together.
        const server = spawn(codexBin, args, { cwd: project, stdio: ["pipe", "pipe", "pipe"], env: process.env, windowsHide: true, detached: process.platform !== "win32" });
        child = server;
        server.on("error", () => undefined);
        if (server.pid)
            store.setManaged(generation, { child_pid: server.pid, child_start: procStart(server.pid) });
        const diag = new LineLog((line) => void process.stderr.write(line + "\n"), { prefix: "app-server: " });
        server.stderr?.on("data", (d) => diag.feed(d));
        server.stderr?.on("end", () => diag.end());
        try {
            client = await Promise.race([
                AppServerClient.overStdio(server),
                new Promise((_r, reject) => {
                    server.once("error", (e) => reject(e));
                    server.once("exit", (code) => reject(new Error(`app-server exited (${code})`)));
                }),
            ]);
        }
        catch (e) {
            throw new Failed("APP_SERVER_FAILED", e.message);
        }
        const waker = new CodexWaker(rt, client, {
            model, cwd: project, cluster, agent: member.agent, approvalPolicy: "never", sandbox, managed: true,
            onProblem: (text) => say(text),
            // Before every turn: a grant withdrawn since the last check is obeyed before the message is handed over.
            gate: () => {
                if (stands())
                    return true;
                say("registration or grant no longer stands: stopping before the turn");
                setTimeout(() => void stop(), 0);
                return false;
            },
        });
        await waker.readAuth();
        if (waker.auth === "required")
            throw new Failed("LOGIN_REQUIRED");
        if (waker.auth !== "ok")
            throw new Failed("AUTH_UNKNOWN");
        const models = await waker.models();
        if (model && !models.includes(model))
            throw new Failed("MODEL_UNAVAILABLE", `not in the account's list`);
        try {
            await waker.open();
        }
        catch (e) {
            throw new Failed("THREAD_FAILED", e.message);
        }
        // The thread runs under what was asked, or this agent does not run: the server's own report is
        // what counts, and a report that leaves anything out is a refusal, not a pass.
        const eff = waker.effective;
        const policy = (why) => new Failed("POLICY_UNSUPPORTED", why);
        if (typeof eff.cwd !== "string" || !isAbsolute(eff.cwd) || canonicalDir(eff.cwd) !== project)
            throw policy("the thread's working directory is not the project");
        // And that path is still the folder this start was allowed in.
        if (!unmoved())
            throw new Failed("PROJECT_GONE");
        if (eff.approvalPolicy !== "never")
            throw policy("the thread did not report approvals never");
        if (!eff.sandbox || typeof eff.sandbox !== "object")
            throw policy("the thread did not report its sandbox in full");
        const reported = eff.sandbox;
        if (sandboxKind(reported) !== sandbox)
            throw policy("the thread did not report the sandbox asked for");
        if (reported.networkAccess !== false)
            throw policy("the sandbox did not report network access off");
        if (sandbox === "workspace-write") {
            if (!Array.isArray(reported.writableRoots))
                throw policy("the sandbox did not report its writable folders");
            for (const r of reported.writableRoots) {
                // Compared as the folder it really is (links and `..` resolved), by path components; one that cannot be resolved is refused.
                const real = typeof r === "string" && isAbsolute(r) ? canonicalDir(r) : null;
                if (!real || !under(project, real))
                    throw policy("a writable folder outside the project");
            }
            if (reported.excludeSlashTmp !== true || reported.excludeTmpdirEnvVar !== true)
                throw policy("writing is not confined to the project");
        }
        if (typeof eff.model !== "string" || !models.includes(eff.model))
            throw new Failed("MODEL_UNAVAILABLE", "the thread's model is not in the account's list");
        // The whole list of MCP servers of the thread, to its last page: nothing but MeshKore that is
        // not switched off, and MeshKore itself reported as running with exactly the message tools.
        // While it is still starting the list is read again; anything else is a refusal.
        const inventory = async () => {
            const found = [];
            const cursors = new Set();
            let cursor;
            for (;;) {
                const r = await client.request("mcpServerStatus/list", { threadId: waker.threadId, ...(cursor ? { cursor } : {}) });
                if (!Array.isArray(r.data))
                    throw policy("the MCP server list is malformed");
                for (const e of r.data) {
                    const srv = e && typeof e === "object" ? e : null;
                    if (!srv || typeof srv.name !== "string" || !srv.name)
                        throw policy("the MCP server list is malformed");
                    if (srv.name === "meshkore")
                        found.push(srv);
                    else if (srv.runtimeStatus !== "disabled")
                        throw policy(`another MCP server is active: ${srv.name.slice(0, 64)}`);
                }
                const next = r.nextCursor;
                if (next === undefined || next === null)
                    break;
                if (typeof next !== "string" || !next || cursors.has(next) || cursors.size >= 1000)
                    throw policy("the MCP server list does not end");
                cursors.add(next);
                cursor = next;
            }
            if (found.length !== 1)
                throw policy("the MeshKore server is not in the thread's MCP server list exactly once");
            return found[0];
        };
        try {
            for (const until = Date.now() + mcpReadyMs;;) {
                const mesh = await inventory();
                if (mesh.runtimeStatus === "connected") {
                    const tools = mesh.tools && typeof mesh.tools === "object" && !Array.isArray(mesh.tools) ? Object.keys(mesh.tools).sort() : null;
                    if (!tools || tools.join(",") !== OFFERED.join(","))
                        throw policy("the MeshKore server does not offer exactly the message tools");
                    break;
                }
                if (mesh.runtimeStatus !== "starting" && mesh.runtimeStatus !== "notStarted")
                    throw policy("the MeshKore server is not reported as running");
                if (Date.now() > until)
                    throw policy("the MeshKore server did not report that it runs");
                await new Promise((r) => setTimeout(r, 250));
            }
        }
        catch (e) {
            throw e instanceof Failed ? e : policy("the MCP servers of the thread could not be listed");
        }
        rt.waker = waker;
        rt.on("identity", (c, agent) => waker.mapTo(c, agent));
        // Its app-server gone: it stops; the next bring starts a new one. Nothing is reconnected.
        client.on("close", () => void stop());
        server.once("exit", () => void stop());
        let last = Date.now();
        // The message being worked on, so that whoever asked is told when the task is stopped.
        let asked = null;
        rt.on("inbox", (_cluster, id) => {
            last = Date.now();
            asked = id;
        });
        setInterval(() => {
            if (stopping)
                return;
            if (waker.activeTurn) {
                last = Date.now();
                // Work in progress is never cut by the clock; a task with no sign of life is.
                if (waker.turnSince && Date.now() - Math.max(waker.turnSince, waker.lastEvent) > STALL_MS) {
                    say("a turn went silent: interrupted");
                    const reply = asked;
                    asked = null;
                    void waker.interrupt().then(() => {
                        if (!reply)
                            return;
                        try {
                            rt?.send({ reply_to: reply, type: "error", text: `Stopped: this task gave no sign of life for ${Math.round(STALL_MS / 60_000)} minutes (a task that is working is never stopped by time). What it had changed so far stays in the project. Ask again.` });
                        }
                        catch (e) {
                            say(`could not tell the requester: ${e.message}`);
                        }
                    });
                }
            }
            // Dismissed, unlinked, superseded, or the grant changed: it stops by itself, whether or not anyone reached it.
            if (!stands()) {
                say("registration or grant no longer stands: stopping");
                void stop();
            }
            else if (Date.now() - last > idleMs) {
                say("idle: stopping");
                void stop();
            }
        }, Math.min(checkMs, 15_000, Math.max(200, Math.floor(idleMs / 4)))).unref();
        // `starting` → `ready` only: a start asked to stop meanwhile never becomes ready.
        if (!store.readyManaged(generation, rt.members.get(cluster)?.agent ?? member.agent))
            return await stop();
        say(`ready as "${member.agent}" · profile ${profile} (${sandbox}, approvals never) · thread ${waker.threadId} · model ${eff.model}`);
        void rt.pumpWake();
        return new Promise(() => undefined);
    }
    catch (e) {
        log("warn", "managed codex start failed", { err: e.message });
        return stop(e instanceof Failed ? e.code : "THREAD_FAILED", e instanceof Failed ? e.message : e.message);
    }
}
