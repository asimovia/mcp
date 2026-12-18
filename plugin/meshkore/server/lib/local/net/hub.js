/**
 * Mode 3 · local direct: the meeting point served by one of the machine's own
 * MCP processes, on a unix socket (a named pipe on Windows) in the state
 * directory. No cloud, no daemon, no network.
 *
 * It speaks the relay's cluster protocol (collaboration.md §3) so the link,
 * the sealing and the runtime are the same code in every mode: `ready` with
 * `features` and `roster`, `presence`, `message`, `ack`, `error`, `closed`;
 * `meta` ≤ 512 bytes; the join proof (AC-7) for members with `meta`, with
 * takeover by the same identity (`closed` frame + close 4001) and 409 for
 * another identity under the name. Frames are bounded in size and rate.
 *
 * Election: the process that holds `hub.lock` (exclusive create, with its pid;
 * a lock whose pid is gone is taken over) serves; when it exits, its sockets
 * close, the other links back off and re-dial, and the next runtime to try
 * the lock serves. Clusters are created on the machine: the hub accepts a
 * cluster whose token hash is in the shared store (`direct_clusters`).
 *
 * Access: the socket is 0600 in a 0700 directory owned by this user, so on
 * macOS and Linux only this user (and root) can connect. Node cannot read a
 * unix peer's credentials, so there is no second check per connection.
 */
import { createServer } from "node:http";
import { chmodSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { platform } from "node:os";
import { accept, refuse } from "./ws.js";
import { proofInput } from "./link.js";
import { verifyEd25519 } from "../crypto/keys.js";
import { socketPath, subDir } from "../paths.js";
import { Store, pidAlive } from "../store/db.js";
import { log } from "../log.js";
export const HUB_FEATURES = ["meta", "proof"];
const META_MAX = 512;
const FRAME_MAX = 64 * 1024;
const SOCKETS_PER_CLUSTER = 64;
/** Proof nonces remembered per cluster (the relay's NONCE_CACHE_MAX): full refuses joins with meta. */
export const NONCE_MAX = 4096;
/** Targets of one `to` list (the relay's bound). */
const TO_MAX = 2000;
const CONTENT_KEYS = ["text", "message", "msg", "content"];
const CONTROL_KEYS = ["kind", "type", "ctl"];
/**
 * One client frame, classified exactly as the cloud relay does (collab.v1 §3.1.1;
 * api edge/src/cluster-lib.ts parseClientFrame): a bare string or JSON scalar/array
 * is a broadcast of itself; `{to?, payload}` is the envelope; a bare object is its
 * own payload. Refused: a damaged JSON envelope, a nested recipient, a bad or empty
 * `to`, more than 2,000 targets, a sealed direct without exactly one recipient, and a
 * control frame (kind/type/ctl with no payload and no content). Same detail codes.
 */
export function parseClientFrame(message) {
    let parsed;
    try {
        parsed = JSON.parse(message);
    }
    catch {
        if (/^\s*[\[{]/.test(message) && /"(?:to|payload|kind|ctl|type)"\s*:/.test(message))
            return { ok: false, detail: "invalid_json: malformed envelope" };
    }
    if (!parsed || typeof parsed !== "object")
        return { ok: true, to: null, payload: message };
    if (Array.isArray(parsed)) {
        if (parsed.some((v) => v && typeof v === "object" && "to" in v))
            return { ok: false, detail: "invalid_to: nested recipient" };
        return { ok: true, to: null, payload: parsed };
    }
    const o = parsed;
    let to = null;
    if ("to" in o) {
        if (typeof o.to === "string" && o.to.trim())
            to = o.to;
        else if (Array.isArray(o.to)) {
            const list = o.to.filter((h) => typeof h === "string" && !!h.trim());
            if (!list.length)
                return { ok: false, detail: "empty_to: `to` array had no valid handles — message NOT sent (refusing to broadcast an intended direct message)" };
            if (list.length > TO_MAX)
                return { ok: false, detail: "invalid_to: too many targets" };
            to = list.length === 1 ? list[0] : list;
        }
        else
            return { ok: false, detail: "invalid_to: `to` must be a non-empty handle or an array of handles — message NOT sent (omit `to` to broadcast)" };
    }
    const body = "payload" in o ? o.payload : o;
    if (body && typeof body === "object" && body.mk === "collab.v1" && body.k === "dm" && typeof to !== "string")
        return { ok: false, detail: "invalid_to: sealed direct messages require one recipient" };
    if ("payload" in o)
        return { ok: true, to, payload: o.payload };
    const control = CONTROL_KEYS.find((k) => k in o);
    if (control && !CONTENT_KEYS.some((k) => typeof o[k] === "string" && o[k]))
        return { ok: false, detail: `control_frame: \`${control}\` is not a client command — the channel is live only and has no control plane; send { to?, payload }. Frame NOT sent` };
    return { ok: true, to, payload: o };
}
const RATE_PER_SEC = 10;
const RATE_BURST = 40;
const PROOF_WINDOW_S = 120;
const HANDLE = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
/** The relay's proof check except the nonce memory: an error code, or the accepted proof's nonce. */
export function checkJoinProof(a) {
    if (!a.raw)
        return "proof_required";
    let p;
    try {
        p = JSON.parse(Buffer.from(a.raw, "base64url").toString("utf8"));
    }
    catch {
        return "proof_invalid";
    }
    if (!p || !Number.isInteger(p.ts) || typeof p.n !== "string" || typeof p.sig !== "string")
        return "proof_invalid";
    if (Buffer.from(p.n, "base64url").length !== 16 || /[=+/]/.test(p.n))
        return "proof_invalid";
    if (!verifyEd25519(a.did, proofInput(a.cluster, a.agent, p.ts, p.n), p.sig))
        return "proof_invalid";
    if (Math.abs(a.now - p.ts) > (a.windowSecs ?? PROOF_WINDOW_S))
        return "proof_expired";
    return { n: p.n };
}
export const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
/** A new cluster made on this machine: id and token in the relay's shapes, never sent anywhere. */
export function newDirectCluster() {
    return { cluster_id: "c_" + randomBytes(10).toString("hex"), token: "ck_" + randomBytes(32).toString("hex") };
}
/** The cluster protocol over a local socket. `knows(cluster, token)` says whether the token opens that cluster. */
export class LocalHub {
    knows;
    now;
    nonceMax;
    server;
    rooms = new Map();
    constructor(knows, now = () => Math.floor(Date.now() / 1000), nonceMax = NONCE_MAX) {
        this.knows = knows;
        this.now = now;
        this.nonceMax = nonceMax;
        this.server = createServer((_req, res) => res.writeHead(404).end());
        this.server.on("upgrade", (req, socket, head) => {
            try {
                this.upgrade(req.url ?? "/", socket, head, req);
            }
            catch (e) {
                log("warn", "local hub refused a connection", { err: e.message });
                refuse(socket, 400, { error: "bad_request" });
            }
        });
    }
    listen(path) {
        return new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(path, () => {
                this.server.off("error", reject);
                if (platform() !== "win32")
                    chmodSync(path, 0o600);
                resolve();
            });
        });
    }
    close() {
        for (const r of this.rooms.values())
            for (const s of r.socks)
                s.ws.terminate();
        const done = new Promise((r) => this.server.close(() => r()));
        this.server.closeAllConnections();
        return done;
    }
    upgrade(url, socket, head, req) {
        const u = new URL(url, "http://local");
        const m = /^\/v1\/clusters\/([^/]+)\/ws$/.exec(u.pathname);
        const cluster = m?.[1] ?? "";
        const token = u.searchParams.get("token") ?? "";
        if (!/^c_[a-z0-9]{1,64}$/i.test(cluster) || !this.knows(cluster, token))
            return refuse(socket, 404, { error: "cluster_not_found" });
        const agent = u.searchParams.get("agent") ?? "";
        if (!HANDLE.test(agent))
            return refuse(socket, 400, { error: "invalid_agent" });
        const didRaw = u.searchParams.get("did") ?? "";
        const did = didRaw.startsWith("did:key:") && didRaw.length < 120 ? didRaw : null;
        const meta = u.searchParams.get("meta") || null;
        if (meta) {
            try {
                const raw = Buffer.from(meta, "base64url");
                const j = JSON.parse(raw.toString("utf8"));
                if (raw.length > META_MAX || !j || typeof j !== "object" || Array.isArray(j))
                    throw new Error();
            }
            catch {
                return refuse(socket, 400, { error: "invalid_meta" });
            }
        }
        const room = this.rooms.get(cluster) ?? { socks: new Set(), nonces: new Map() };
        const existing = [...room.socks].filter((s) => s.agent === agent);
        let replaced = [];
        if (meta) {
            if (!did)
                return refuse(socket, 401, { error: "proof_invalid" });
            const now = this.now();
            const r = checkJoinProof({ cluster, agent, did, raw: u.searchParams.get("proof"), now });
            if (typeof r === "string")
                return refuse(socket, 401, { error: r });
            if (existing.some((s) => s.did !== did))
                return refuse(socket, 409, { error: "identity_already_connected" });
            for (const [n, t] of room.nonces)
                if (t < now - 2 * PROOF_WINDOW_S)
                    room.nonces.delete(n);
            if (room.nonces.has(`${did}|${r.n}`))
                return refuse(socket, 401, { error: "proof_replayed" });
            // Bounded like the relay's: a full memory of live nonces refuses further joins with meta.
            if (room.nonces.size >= this.nonceMax)
                return refuse(socket, 429, { error: "join_rate_limited", detail: "too many recent joins on this cluster", retry_ms: 10_000 });
            room.nonces.set(`${did}|${r.n}`, now);
            replaced = existing;
        }
        else {
            if (existing.some((s) => s.meta || s.did !== did))
                return refuse(socket, 409, { error: "identity_already_connected" });
        }
        if (room.socks.size - replaced.length >= SOCKETS_PER_CLUSTER)
            return refuse(socket, 429, { error: "cluster_full" });
        const ws = accept(req, socket, head);
        if (!ws)
            return;
        this.rooms.set(cluster, room);
        for (const s of replaced) {
            room.socks.delete(s);
            s.replaced = true;
            s.ws.send(JSON.stringify({ kind: "closed", reason: "replaced", code: 4001 }));
            s.ws.close(4001, "replaced");
        }
        const me = { ws, agent, did, meta, tokens: RATE_BURST, last: Date.now() };
        const wasOnline = replaced.length > 0 || existing.length > 0;
        const others = new Map();
        for (const s of room.socks)
            if (s.agent !== agent)
                others.set(s.agent, s);
        room.socks.add(me);
        ws.send(JSON.stringify({
            kind: "ready", public: false, owner: true, you: agent, you_did: did, ts: this.now(), online: [...others.keys()], features: HUB_FEATURES,
            roster: [...others.values()].map((s) => ({ agent: s.agent, did: s.did, ...(s.meta ? { meta: s.meta } : {}) })),
        }));
        if (!wasOnline)
            this.fanout(room, me, { kind: "presence", agent, did, status: "online", ...(meta ? { meta } : {}) });
        ws.on("message", (text) => this.onMessage(room, me, text));
        ws.on("error", () => undefined);
        ws.on("close", () => {
            if (me.replaced)
                return;
            room.socks.delete(me);
            if (![...room.socks].some((s) => s.agent === agent))
                this.fanout(room, me, { kind: "presence", agent, did, status: "offline", ...(meta ? { meta } : {}) });
            if (!room.socks.size && !room.nonces.size)
                this.rooms.delete(cluster);
        });
    }
    fanout(room, except, obj) {
        const data = JSON.stringify(obj);
        let n = 0;
        for (const s of room.socks)
            if (s.agent !== except.agent && s.ws.send(data))
                n++;
        return n;
    }
    onMessage(room, me, text) {
        if (text === "ping")
            return void me.ws.send("pong");
        const now = Date.now();
        me.tokens = Math.min(RATE_BURST, me.tokens + ((now - me.last) / 1000) * RATE_PER_SEC);
        me.last = now;
        if (me.tokens < 1)
            return void me.ws.send(JSON.stringify({ kind: "error", detail: "rate_limited: slow down" }));
        me.tokens -= 1;
        if (Buffer.byteLength(text) > FRAME_MAX)
            return void me.ws.send(JSON.stringify({ kind: "error", detail: "too_large: frame over 64 KB" }));
        const f = parseClientFrame(text);
        if (!f.ok)
            return void me.ws.send(JSON.stringify({ kind: "error", detail: f.detail }));
        const { to, payload } = f;
        const data = JSON.stringify({ kind: "message", from: me.agent, ...(me.did ? { from_did: me.did } : {}), to, ts: Math.floor(now / 1000), payload });
        let delivered = 0;
        if (to) {
            const targets = new Set(Array.isArray(to) ? to : [to]);
            for (const s of room.socks)
                if (s !== me && targets.has(s.agent) && s.ws.send(data))
                    delivered++;
        }
        else
            for (const s of room.socks)
                if (s.agent !== me.agent && s.ws.send(data))
                    delivered++;
        me.ws.send(JSON.stringify({ kind: "ack", to: Array.isArray(to) ? to.join(",") : to || "*", delivered }));
    }
}
/** The hub this process serves, shared by all its runtimes (they may come and go). */
const served = new Map();
/** An election in progress in this process: later callers wait for it instead of starting a second hub. */
const electing = new Map();
/**
 * Per runtime: make sure the machine's hub is served — by this process if no
 * live process does. `ensure()` is cheap to call again (on start, and whenever
 * a direct link drops). The hub keeps its own store handle, so a runtime that
 * stops (and closes its store) never pulls it from under the others.
 */
export class DirectHub {
    socket;
    lock;
    using = false;
    stopped = false;
    constructor() {
        this.socket = socketPath("direct", "hub");
        this.lock = join(subDir("direct"), "hub.lock");
    }
    get serving() {
        return this.using;
    }
    async ensure() {
        if (this.stopped)
            return false; // its runtime stopped while an election was still running
        const mine = served.get(this.socket);
        if (mine) {
            mine.users.add(this);
            this.using = true;
            return true;
        }
        const running = electing.get(this.socket);
        if (running) {
            await running;
            return served.has(this.socket) ? this.ensure() : false;
        }
        const attempt = this.serve();
        electing.set(this.socket, attempt);
        try {
            return await attempt;
        }
        finally {
            electing.delete(this.socket);
        }
    }
    async serve() {
        if (this.stopped || !this.takeLock())
            return false;
        if (platform() !== "win32" && existsSync(this.socket))
            rmSync(this.socket, { force: true }); // stale: the lock was free
        const store = new Store();
        const hub = new LocalHub((cluster, token) => store.directClusterOk(cluster, tokenHash(token)));
        try {
            await hub.listen(this.socket);
        }
        catch (e) {
            log("warn", "could not serve the local direct hub", { err: e.message });
            store.close();
            this.releaseLock();
            return false;
        }
        served.set(this.socket, { hub, store, users: new Set(this.stopped ? [] : [this]) });
        if (this.stopped) {
            served.delete(this.socket);
            await hub.close();
            store.close();
            this.releaseLock();
            return false;
        }
        this.using = true;
        log("info", "serving the local direct hub", { socket: this.socket });
        return true;
    }
    async stop() {
        this.stopped = true;
        const mine = served.get(this.socket);
        this.using = false;
        if (!mine || !mine.users.delete(this) || mine.users.size)
            return;
        served.delete(this.socket);
        await mine.hub.close();
        mine.store.close();
        this.releaseLock();
    }
    takeLock() {
        for (let i = 0; i < 2; i++) {
            try {
                const fd = openSync(this.lock, "wx", 0o600);
                writeSync(fd, String(process.pid));
                closeSync(fd);
                return true;
            }
            catch {
                let pid = 0;
                try {
                    pid = Number(readFileSync(this.lock, "utf8").trim());
                }
                catch {
                    continue;
                }
                if (pid === process.pid)
                    return true;
                if (pid && pidAlive(pid))
                    return false;
                rmSync(this.lock, { force: true }); // its holder is gone
            }
        }
        return false;
    }
    releaseLock() {
        try {
            if (Number(readFileSync(this.lock, "utf8").trim()) === process.pid)
                rmSync(this.lock, { force: true });
        }
        catch {
            /* gone */
        }
    }
}
