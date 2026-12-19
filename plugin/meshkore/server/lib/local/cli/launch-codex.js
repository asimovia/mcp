/**
 * `meshkore codex` — the Codex launcher. Starts (or reuses) this
 * project's app-server, holds the runtime for the Codex identity, maps the
 * thread, and attaches the person's normal interface with `codex --remote`.
 * `--headless` keeps it running without the interface (automation, tests).
 */
import { openSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { ControlServer } from "../runtime/control.js";
import { Runtime, controlSocketFor } from "../runtime/runtime.js";
import { attachControl } from "../mcp/server.js";
import { AUTO_APPROVED_TOOLS, appServerSocket, ensureAppServer, mcpOverrides, stopAppServer, CodexWaker } from "../adapters/codex.js";
import { projectDir } from "../paths.js";
import { appThreadKey } from "../store/db.js";
import { log, redact } from "../log.js";
import { flag } from "./args.js";
const say = (s) => void process.stderr.write(`meshkore: ${redact(s)}\n`);
export async function launchCodex(a) {
    const project = projectDir(flag(a, "project"));
    const codexBin = flag(a, "codex-bin") ?? process.env.MESHKORE_CODEX_BIN ?? "codex";
    const model = flag(a, "model") ?? process.env.MESHKORE_CODEX_MODEL;
    const headless = a.flags.headless === true;
    const approval = flag(a, "tool-approval") ?? "approve";
    if (approval !== "approve" && approval !== "prompt")
        throw new Error("--tool-approval is approve or prompt");
    const autoApprove = approval === "approve";
    const rt = new Runtime({ project, kind: "codex" });
    const ctlPath = controlSocketFor(rt.instance);
    const ctl = new ControlServer(ctlPath);
    attachControl(rt, ctl);
    await ctl.listen();
    rt.start(ctlPath, "launcher");
    try {
        const invite = a.flags["invite-stdin"] === true ? readFileSync(0, "utf8").trim() : undefined;
        const create = flag(a, "create");
        if (invite && !rt.members.size) {
            const result = rt.join(invite, flag(a, "name"));
            await rt.connectionState(result.cluster);
        }
        if (create && !process.stderr.isTTY)
            throw new Error("Use a private terminal for creation");
        if (create && !rt.members.size)
            process.stderr.write(`Private invite: ${(await rt.createCluster(create, flag(a, "name"))).invite}\n`);
    }
    catch (e) {
        say(e.message);
    }
    await rt.settle(6000);
    // A session of the launcher holds these handles now: what the application recorded for them no longer stands.
    for (const held of rt.members.values())
        rt.store.setKv(appThreadKey(held.cluster, held.agent), null);
    const m = [...rt.members.values()][0];
    if (!m)
        say("not in a MeshKore team yet. In Codex, ask: \"join my MeshKore team\" (a dialog asks for the invite) or \"create a MeshKore team\".");
    const sock = appServerSocket(project + ":" + rt.instance);
    say(autoApprove
        ? `MeshKore tools Codex runs without asking: ${AUTO_APPROVED_TOOLS.join(", ")} (messages in your private cluster). cluster, search_agents, call_agent, list_skills, commands and edits still ask. --tool-approval prompt: ask for all.`
        : "every MeshKore tool asks for confirmation (--tool-approval prompt); a teammate's message is answered only when you approve the reply");
    const self = process.argv[1];
    let server;
    try {
        server = await ensureAppServer(sock, { codexBin, config: mcpOverrides(process.execPath, [self], project, rt.instance, autoApprove) });
    }
    catch (e) {
        say(`could not start codex app-server: ${e.message}`);
        rt.stop();
        ctl.close();
        return 1;
    }
    let stopping = false;
    const wire = async (client) => {
        const w = new CodexWaker(rt, client, {
            model, cwd: project, cluster: m?.cluster ?? "", agent: m?.agent ?? "",
            approvalPolicy: flag(a, "approval-policy"), sandbox: flag(a, "sandbox"),
            onProblem: (text) => say(text),
        });
        await w.open();
        rt.waker = w;
        client.on("close", () => {
            if (stopping)
                return;
            rt.waker = null;
            say("lost the app-server; reconnecting");
            const retry = async () => {
                try {
                    server = await ensureAppServer(sock, { codexBin, config: mcpOverrides(process.execPath, [self], project, rt.instance, autoApprove) });
                    await wire(server.client);
                }
                catch (e) {
                    log("warn", "app-server reconnect failed", { err: e.message });
                    setTimeout(() => void retry(), 5000);
                }
            };
            void retry();
        });
        void rt.pumpWake();
        return w;
    };
    const waker = await wire(server.client);
    // Named from inside Codex: the thread stays mapped to the handle it now speaks under.
    rt.on("identity", (cluster, agent) => waker.mapTo(cluster, agent));
    // A team joined or created from inside Codex: map this thread to it too.
    const mapped = new Set(m ? [m.cluster] : []);
    const mapNew = () => {
        for (const x of rt.members.values())
            if (!mapped.has(x.cluster)) {
                mapped.add(x.cluster);
                waker.mapTo(x.cluster, x.agent);
                say(`Codex joined ${x.row.name ?? x.cluster} as "${x.agent}"`);
            }
    };
    setInterval(mapNew, 1000).unref();
    say(m ? `Codex is in cluster ${m.row.name ?? m.cluster} as "${rt.members.get(m.cluster)?.agent ?? m.agent}" · thread ${waker.threadId} · auth ${waker.auth}` : `thread ${waker.threadId} · auth ${waker.auth}`);
    if (waker.auth === "required")
        say("Codex needs a login: run `codex login` (a person must do this)");
    const stop = async (code) => {
        if (stopping)
            return new Promise(() => undefined);
        stopping = true;
        try {
            server.client.close();
        }
        catch {
            /* closed */
        }
        await stopAppServer(server.child);
        rt.stop();
        ctl.close();
        process.exit(code);
    };
    process.on("SIGINT", () => void stop(0));
    process.on("SIGTERM", () => void stop(0));
    if (headless) {
        say(`headless; attach an interface with: codex resume ${waker.threadId} --remote unix://${sock}`);
        return new Promise(() => undefined);
    }
    // With --invite-stdin our stdin is the (finished) pipe the invite came from:
    // give the interface the terminal instead.
    let input = "inherit";
    if (!process.stdin.isTTY && process.platform !== "win32") {
        try {
            input = openSync("/dev/tty", "r");
        }
        catch {
            say("no terminal to attach the Codex interface to; use --headless");
        }
    }
    const tui = spawn(codexBin, ["resume", waker.threadId, "--remote", `unix://${sock}`, "-C", project], { stdio: [input, "inherit", "inherit"] });
    return new Promise((resolve) => {
        tui.on("exit", (code) => {
            void stop(code ?? 0);
            resolve(code ?? 0);
        });
    });
}
