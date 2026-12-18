/**
 * Claude Code wake through a background hook (`asyncRewake`), the measured
 * default (AC-44): a waiter armed at SessionStart and re-armed at Stop blocks
 * on this runtime's wake queue for its session and exits 2 with the framed
 * message, which wakes the idle session.
 *
 * Runtime side (this file): the session's runtime answers the waiter's long
 * poll. One waiter per session; a newer one supersedes the older. A waiter
 * that arrives means the previous turn is over. The waiter can report writing its output only.
 */
import { ControlServer, reply } from "../runtime/control.js";
import { log } from "../log.js";
export class HookWaker {
    rt;
    ackTimeoutMs;
    name = "claude-code hook (asyncRewake)";
    confirms = false; // stderr written by the waiter is not host confirmation
    waiting = null;
    acks = new Map();
    n = 0;
    constructor(rt, ackTimeoutMs = 10_000) {
        this.rt = rt;
        this.ackTimeoutMs = ackTimeoutMs;
    }
    install(ctl) {
        ctl.on("/wait", (body, req, res) => {
            const session = typeof body.session_id === "string" ? body.session_id : "";
            if (!session)
                return { error: "session_id required" };
            // Only hooks of the host process that started this runtime find it; a new
            // session id from that host (/clear, resume) takes the binding over.
            if (session !== this.rt.sessionId)
                this.bind(session);
            if (this.waiting)
                reply(this.waiting.res, 200, { end: true, reason: "superseded" });
            // A waiter arms at session start and after each turn: whatever ran before is over.
            this.rt.activationEnded();
            const mine = { session, res };
            this.waiting = mine;
            req.on("close", () => {
                if (this.waiting === mine)
                    this.waiting = null;
            });
            void this.rt.pumpWake();
            return ControlServer.LATER;
        });
        ctl.on("/delivered", (body) => {
            const done = this.acks.get(String(body.wake ?? ""));
            if (done)
                done(body.ok !== false);
            return {};
        });
        ctl.on("/end", (body) => {
            if (body.session_id !== this.rt.sessionId)
                return {};
            if (this.waiting)
                reply(this.waiting.res, 200, { end: true, reason: "session ended" });
            this.waiting = null;
            return {};
        });
    }
    bind(session) {
        this.rt.sessionId = session;
        this.rt.store.setRuntimeSession(this.rt.instance, session);
        log("info", "runtime bound to a Claude Code session", { session: session.slice(0, 8) });
    }
    ready() {
        return this.waiting !== null;
    }
    deliver(batch) {
        const w = this.waiting;
        if (!w)
            return Promise.resolve(false);
        this.waiting = null;
        const wake = `${Date.now()}-${++this.n}`;
        return new Promise((resolve) => {
            const t = setTimeout(() => {
                this.acks.delete(wake);
                resolve(false);
            }, this.ackTimeoutMs);
            this.acks.set(wake, (ok) => {
                clearTimeout(t);
                this.acks.delete(wake);
                resolve(ok);
            });
            if (!reply(w.res, 200, { wake, text: batch.text, ids: batch.items.map((i) => i.id) })) {
                clearTimeout(t);
                this.acks.delete(wake);
                resolve(false);
            }
        });
    }
    close() {
        if (this.waiting)
            reply(this.waiting.res, 200, { end: true, reason: "runtime stopped" });
        this.waiting = null;
    }
}
