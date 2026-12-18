/**
 * The cluster link: one WebSocket to a meeting point for one identity.
 *
 * It reconnects with jittered backoff, keeps the socket alive with the
 * cluster's text `ping`, notices a stale socket (no `pong`, or a clock jump
 * after sleep) and re-dials, and closes cleanly. It knows nothing of
 * `collab.v1`: frames go up as parsed objects.
 */
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { log } from "../log.js";
import { b64u, utf8 } from "../util/enc.js";
import { dial, UpgradeError } from "./ws.js";
export const DEFAULT_TIMING = {
    pingMs: 25_000,
    pongTimeoutMs: 10_000,
    backoffMinMs: 1_000,
    backoffMaxMs: 60_000,
    connectTimeoutMs: 15_000,
};
const PROOF_ERRORS = ["proof_required", "proof_invalid", "proof_expired", "proof_replayed"];
/** The bytes a join proof signs. */
export function proofInput(cluster, agent, ts, n) {
    return utf8(`collab.v1 join|${cluster}|${agent}|${ts}|${n}`);
}
/** A fresh `proof` query value: new timestamp and nonce on every attempt. */
export function makeProof(cluster, agent, sign, now = Date.now()) {
    const ts = Math.floor(now / 1000);
    const n = b64u(randomBytes(16));
    return b64u(utf8(JSON.stringify({ ts, n, sig: sign(proofInput(cluster, agent, ts, n)) })));
}
export class ClusterLink extends EventEmitter {
    o;
    state = "idle";
    detail = "";
    /** Features the meeting point advertised in `ready`. */
    features = [];
    connects = 0;
    ws = null;
    timing;
    attempt = 0;
    retry = null;
    pinger = null;
    pongDue = null;
    lastTick = 0;
    stopped = false;
    constructor(o) {
        super();
        this.o = o;
        this.timing = { ...DEFAULT_TIMING, ...(o.timing ?? {}) };
    }
    start() {
        this.stopped = false;
        void this.connect();
    }
    /** Write one frame. False when the link is not ready: the caller keeps the message. */
    send(obj) {
        if (this.state !== "ready" || !this.ws)
            return false;
        return this.ws.send(JSON.stringify(obj));
    }
    close() {
        this.stopped = true;
        this.clearTimers();
        if (this.retry)
            clearTimeout(this.retry);
        this.retry = null;
        const ws = this.ws;
        this.ws = null;
        ws?.close(1000, "bye");
        this.set("closed", "");
    }
    /** Mode 2: the daemon's address is known only once it answered. */
    setBase(base) {
        this.o.base = base;
    }
    /** Not dialing yet, and why (mode 2 while the daemon is not found). */
    hold(detail) {
        if (this.stopped)
            return;
        this.set("offline", detail);
    }
    /** Dial again after `replaced` or `refused` — only when the person asks (or a new process starts). */
    resume() {
        if (this.stopped || (this.state !== "replaced" && this.state !== "refused"))
            return;
        this.attempt = 0;
        void this.connect();
    }
    /** Test hook and stale handling: drop the socket as the network would. */
    drop() {
        this.ws?.terminate();
    }
    set(state, detail) {
        if (this.state === state && this.detail === detail)
            return;
        this.state = state;
        this.detail = detail;
        this.emit("state", state, detail);
    }
    url() {
        const q = new URLSearchParams({ agent: this.o.agent, token: this.o.token, did: this.o.did, meta: this.o.meta, client: "meshkore-mcp" });
        if (this.o.sign)
            q.set("proof", makeProof(this.o.cluster, this.o.agent, this.o.sign));
        const path = `/v1/clusters/${encodeURIComponent(this.o.cluster)}/ws?${q.toString()}`;
        if (this.o.base.startsWith("unix:"))
            return { url: "ws://localhost" + path, socketPath: this.o.base.slice(5) };
        return { url: this.o.base.replace(/^http/, "ws").replace(/\/+$/, "") + path };
    }
    async connect() {
        if (this.stopped)
            return;
        this.set("connecting", "");
        const { url, socketPath } = this.url();
        let ws;
        try {
            ws = await dial(url, { socketPath, timeoutMs: this.timing.connectTimeoutMs });
        }
        catch (e) {
            if (this.stopped)
                return;
            const proof = e instanceof UpgradeError && e.status === 401 ? PROOF_ERRORS.find((p) => e.body.includes(p)) : undefined;
            if (proof === "proof_expired") {
                // Almost always this machine's clock: not definitive. Tell the person, retry slowly.
                log("warn", "the relay rejected the join proof as out of its time window; check this computer's clock", { cluster: this.o.cluster });
                this.set("offline", "proof_expired: check this computer's date and time");
                return this.schedule(true);
            }
            if (e instanceof UpgradeError && e.status === 409) {
                // Another identity (DID) holds this name in the cluster.
                log("warn", "another identity holds this name in the cluster", { cluster: this.o.cluster, agent: this.o.agent });
                this.set("offline", `name_taken: another identity is connected as "${this.o.agent}"`);
                return this.schedule(true);
            }
            if (e instanceof UpgradeError && [400, 401, 403, 404].includes(e.status)) {
                // Wrong token, unknown cluster, bad handle: retrying cannot fix it.
                log("warn", "cluster refused the connection", { cluster: this.o.cluster, status: e.status });
                return this.set("refused", proof ?? `HTTP ${e.status} ${e.body.slice(0, 160)}`);
            }
            const why = e instanceof UpgradeError ? `HTTP ${e.status} ${e.body.slice(0, 160)}` : e.message;
            this.set("offline", why);
            return this.schedule(false);
        }
        if (this.stopped)
            return ws.close();
        this.ws = ws;
        this.connects++;
        ws.on("message", (text) => this.onText(text));
        ws.on("error", () => undefined);
        ws.on("close", (code, reason) => {
            if (this.ws !== ws)
                return;
            this.ws = null;
            this.clearTimers();
            if (this.stopped)
                return;
            if (code === 4001)
                return this.replaced();
            this.set("offline", `closed ${code} ${reason}`.trim());
            this.schedule(false);
        });
        this.lastTick = Date.now();
        this.pinger = setInterval(() => this.tick(), this.timing.pingMs);
        this.pinger.unref();
    }
    onText(text) {
        if (this.pongDue) {
            clearTimeout(this.pongDue);
            this.pongDue = null;
        }
        if (text === "pong")
            return;
        let f;
        try {
            f = JSON.parse(text);
        }
        catch {
            return;
        }
        if (!f || typeof f !== "object")
            return;
        // The relay names the frame in `kind`; the protocol text also shows `type`.
        const kind = typeof f.kind === "string" ? f.kind : typeof f.type === "string" ? f.type : "";
        if (!kind)
            return;
        const frame = { ...f, kind };
        if (kind === "closed" && (f.reason === "replaced" || f.code === 4001)) {
            // The relay says so before closing 4001, because that close code does not
            // always reach the client (the socket can hang in CLOSING with no event).
            this.replaced();
            return;
        }
        if (kind === "ready") {
            this.attempt = 0;
            this.features = Array.isArray(f.features) ? f.features.filter((x) => typeof x === "string") : [];
            this.set("ready", "");
        }
        this.emit("frame", frame);
    }
    /**
     * The relay gave this name to a newer connection with the same identity (a
     * valid proof): another process of ours. Stop here and do not take it back
     * on our own, or the two would push each other out forever.
     */
    replaced() {
        if (this.state === "replaced")
            return;
        const ws = this.ws;
        this.ws = null; // its close event, whenever it comes, no longer schedules a retry
        this.clearTimers();
        if (this.retry)
            clearTimeout(this.retry);
        this.retry = null;
        ws?.terminate();
        log("warn", "another process connected with this identity; this link stops", { cluster: this.o.cluster, agent: this.o.agent });
        this.set("replaced", "another process connected with this identity");
    }
    tick() {
        const now = Date.now();
        const gap = now - this.lastTick;
        this.lastTick = now;
        // The timer slept (laptop lid, process stop): the socket is likely dead.
        if (gap > this.timing.pingMs * 3) {
            log("info", "clock jump detected; re-dialing", { cluster: this.o.cluster, gap });
            return this.drop();
        }
        if (!this.ws?.send("ping"))
            return;
        if (this.pongDue)
            return;
        this.pongDue = setTimeout(() => {
            this.pongDue = null;
            log("info", "stale cluster socket; re-dialing", { cluster: this.o.cluster });
            this.drop();
        }, this.timing.pongTimeoutMs);
        this.pongDue.unref();
    }
    clearTimers() {
        if (this.pinger)
            clearInterval(this.pinger);
        if (this.pongDue)
            clearTimeout(this.pongDue);
        this.pinger = null;
        this.pongDue = null;
    }
    schedule(slow) {
        if (this.stopped || this.retry)
            return;
        this.attempt++;
        const cap = Math.min(this.timing.backoffMaxMs, this.timing.backoffMinMs * 2 ** Math.min(this.attempt - 1, 16));
        const base = slow ? this.timing.backoffMaxMs : cap;
        const delay = Math.round(base * (0.5 + Math.random() * 0.5));
        this.retry = setTimeout(() => {
            this.retry = null;
            void this.connect();
        }, delay);
        this.retry.unref();
    }
}
