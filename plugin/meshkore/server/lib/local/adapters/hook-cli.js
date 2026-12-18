/**
 * The Claude Code hook commands, run by the plugin's hooks:
 *
 *   hook wait     SessionStart + Stop, `asyncRewake`: block on this session's
 *                 wake queue; exit 2 with the framed peer message on stderr.
 *   hook context  SessionStart (sync): print the team block into the context.
 *   hook prompt   UserPromptSubmit: a person wrote; attach what is pending.
 *   hook end      SessionEnd: release this session's waiter.
 *
 * Each finds its session's runtime by session id, or by the host process
 * the hook and the MCP server share.
 */
import { readFileSync, writeSync } from "node:fs";
import { Store, pidAlive } from "../store/db.js";
import { call } from "../runtime/control.js";
import { ancestors } from "../runtime/runtime.js";
import { runtimeForHook } from "../mcp/server.js";
import { log, setQuiet } from "../log.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function readInput() {
    try {
        return JSON.parse(readFileSync(0, "utf8"));
    }
    catch {
        return {};
    }
}
async function locate(store, input, ms) {
    const end = Date.now() + ms;
    for (;;) {
        const r = runtimeForHook(store, input.session_id ?? "", input.cwd);
        if (r || Date.now() >= end)
            return r;
        await sleep(500); // the MCP server may still be starting
    }
}
/** The host process this hook and the runtime share (the Claude Code process). */
function hostPid(r) {
    const theirs = new Set(JSON.parse(r.ancestors));
    return ancestors(process.pid, 10).find((p) => theirs.has(p)) ?? null;
}
export async function hookMain(sub) {
    setQuiet(true);
    const input = readInput();
    const session = input.session_id ?? "";
    // A hook never fails visibly: contention or a broken state directory is logged, and
    // the hook steps aside (the session works without it; the next hook tries again).
    let store;
    try {
        store = new Store();
    }
    catch (e) {
        log("warn", "hook could not open the local store; skipped", { sub, err: e.message });
        return 0;
    }
    try {
        if (sub === "context") {
            const r = await locate(store, input, 8000);
            if (!r)
                return 0;
            const { text } = await call(r.socket, "/context", { session_id: session });
            if (text)
                writeSync(1, text + "\n");
            return 0;
        }
        if (sub === "prompt") {
            const r = await locate(store, input, 1000);
            if (!r)
                return 0;
            const { text } = await call(r.socket, "/prompt", { session_id: session });
            if (text)
                writeSync(1, text + "\n");
            return 0;
        }
        if (sub === "end") {
            const r = await locate(store, input, 500);
            if (r)
                await call(r.socket, "/end", { session_id: session }).catch(() => undefined);
            return 0;
        }
        if (sub !== "wait") {
            process.stderr.write(`unknown hook '${sub}'\n`);
            return 1;
        }
        if (!session)
            return 0;
        const deadline = Date.now() + Number(process.env.MESHKORE_WAIT_MAX_SECS || 23 * 3600) * 1000;
        let r = await locate(store, input, 60_000);
        while (r && Date.now() < deadline) {
            const host = hostPid(r);
            // No orphan waiter: when the host process is gone, so is this one.
            const watch = setInterval(() => {
                if (host && !pidAlive(host))
                    process.exit(0);
                if (Date.now() >= deadline)
                    process.exit(0);
            }, 3000);
            let res;
            try {
                res = await call(r.socket, "/wait", { session_id: session }, 0);
            }
            catch {
                clearInterval(watch);
                // The runtime restarted or went away: find it again, or stop.
                await sleep(1000);
                r = await locate(store, input, 30_000);
                continue;
            }
            clearInterval(watch);
            if (res.end || !res.text)
                return 0;
            // Synchronous: the host reads stderr once this process exits with 2.
            writeSync(2, res.text + "\n");
            await call(r.socket, "/delivered", { wake: res.wake, ok: true }, 3000).catch(() => undefined);
            return 2;
        }
        return 0;
    }
    catch (e) {
        log("warn", "hook failed", { sub, err: e.message });
        return 0;
    }
    finally {
        store.close();
    }
}
