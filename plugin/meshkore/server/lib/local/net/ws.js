/**
 * A small RFC 6455 WebSocket over any stream: TCP, TLS or a unix socket.
 *
 * The built-in client cannot dial a unix socket, which is what the Codex
 * app-server listens on, and the runtime needs frame-level control for
 * stale-link detection. One implementation serves the cluster link, the
 * Codex adapter and (server side) local meeting points.
 */
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 16 * 1024 * 1024;
export class UpgradeError extends Error {
    status;
    body;
    retryAfter;
    constructor(status, body, retryAfter = null) {
        super(`websocket upgrade refused: HTTP ${status}`);
        this.status = status;
        this.body = body;
        this.retryAfter = retryAfter;
    }
}
export class WS extends EventEmitter {
    sock;
    mask;
    buf = Buffer.alloc(0);
    frag = [];
    fragOp = 0;
    fragBytes = 0;
    closed = false;
    constructor(sock, mask, head) {
        super();
        this.sock = sock;
        this.mask = mask;
        sock.on("data", (d) => this.feed(d));
        sock.on("close", () => this.finish(1006, "connection lost"));
        sock.on("error", (e) => {
            if (!this.closed)
                this.emit("error", e);
            this.finish(1006, e.message);
        });
        // After the opener has attached its listeners (it resumes on a microtask).
        if (head?.length)
            setImmediate(() => this.feed(head));
    }
    send(text) {
        return this.write(1, Buffer.from(text, "utf8"));
    }
    ping() {
        return this.write(9, Buffer.alloc(0));
    }
    close(code = 1000, reason = "") {
        if (this.closed)
            return;
        const body = Buffer.alloc(2 + Buffer.byteLength(reason));
        body.writeUInt16BE(code, 0);
        body.write(reason, 2);
        this.write(8, body);
        const s = this.sock;
        setTimeout(() => s.destroy(), 250).unref();
        try {
            s.end();
        }
        catch {
            /* already gone */
        }
        this.finish(code, reason);
    }
    /** Drop the connection without a closing handshake (tests, stale links). */
    terminate() {
        this.sock.destroy();
        this.finish(1006, "terminated");
    }
    finish(code, reason) {
        if (this.closed)
            return;
        this.closed = true;
        this.emit("close", code, reason);
    }
    write(op, data) {
        if (this.closed || this.sock.destroyed)
            return false;
        const n = data.length;
        const lenBytes = n < 126 ? 0 : n < 65536 ? 2 : 8;
        const head = Buffer.alloc(2 + lenBytes + (this.mask ? 4 : 0));
        head[0] = 0x80 | op;
        head[1] = (this.mask ? 0x80 : 0) | (lenBytes === 0 ? n : lenBytes === 2 ? 126 : 127);
        if (lenBytes === 2)
            head.writeUInt16BE(n, 2);
        else if (lenBytes === 8)
            head.writeBigUInt64BE(BigInt(n), 2);
        let body = data;
        if (this.mask) {
            const key = randomBytes(4);
            key.copy(head, 2 + lenBytes);
            body = Buffer.allocUnsafe(n);
            for (let i = 0; i < n; i++)
                body[i] = data[i] ^ key[i & 3];
        }
        try {
            if (this.sock.writableLength > MAX_FRAME)
                return false;
            this.sock.write(Buffer.concat([head, body]));
            return true;
        }
        catch {
            return false;
        }
    }
    feed(d) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
        for (;;) {
            if (this.buf.length < 2)
                return;
            const b0 = this.buf[0];
            const b1 = this.buf[1];
            const masked = (b1 & 0x80) !== 0;
            let len = b1 & 0x7f;
            let off = 2;
            if (len === 126) {
                if (this.buf.length < 4)
                    return;
                len = this.buf.readUInt16BE(2);
                off = 4;
            }
            else if (len === 127) {
                if (this.buf.length < 10)
                    return;
                const big = this.buf.readBigUInt64BE(2);
                if (big > BigInt(MAX_FRAME))
                    return this.fail("frame too large");
                len = Number(big);
                off = 10;
            }
            if (len > MAX_FRAME)
                return this.fail("frame too large");
            const need = off + (masked ? 4 : 0) + len;
            if (this.buf.length < need)
                return;
            let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
            if (masked) {
                const key = this.buf.subarray(off, off + 4);
                const out = Buffer.allocUnsafe(len);
                for (let i = 0; i < len; i++)
                    out[i] = payload[i] ^ key[i & 3];
                payload = out;
            }
            else
                payload = Buffer.from(payload);
            this.buf = this.buf.subarray(need);
            this.frame(b0 & 0x0f, (b0 & 0x80) !== 0, payload);
            if (this.closed)
                return;
        }
    }
    fail(why) {
        this.emit("error", new Error(why));
        this.terminate();
    }
    frame(op, fin, data) {
        if (op === 9)
            return void this.write(10, data);
        if (op === 10)
            return;
        if (op === 8) {
            const code = data.length >= 2 ? data.readUInt16BE(0) : 1005;
            const reason = data.length > 2 ? data.subarray(2).toString("utf8") : "";
            this.write(8, data.subarray(0, 2));
            this.sock.end();
            return this.finish(code, reason);
        }
        if (op === 0 ? !this.frag.length : this.frag.length || (op !== 1 && op !== 2))
            return this.fail("bad continuation");
        this.fragBytes += data.length;
        if (this.fragBytes > MAX_FRAME || this.frag.length >= 4096)
            return this.fail("message too large");
        if (op === 0)
            this.frag.push(data);
        else {
            this.frag = [data];
            this.fragOp = op;
        }
        if (!fin)
            return;
        const whole = this.frag.length === 1 ? this.frag[0] : Buffer.concat(this.frag);
        this.frag = [];
        this.fragBytes = 0;
        if (this.fragOp === 1)
            this.emit("message", whole.toString("utf8"));
    }
}
/** Open a client WebSocket. `ws://`, `wss://`, or any URL with `socketPath`. */
export function dial(url, opts = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const secure = u.protocol === "wss:" || u.protocol === "https:";
        const port = Number(u.port) || (secure ? 443 : 80);
        const sock = opts.socketPath
            ? netConnect({ path: opts.socketPath })
            : secure
                ? tlsConnect({ host: u.hostname, port, servername: u.hostname, ALPNProtocols: ["http/1.1"] })
                : netConnect({ host: u.hostname, port });
        const key = randomBytes(16).toString("base64");
        let settled = false;
        let head = Buffer.alloc(0);
        const timer = setTimeout(() => done(new Error("websocket connect timeout")), opts.timeoutMs ?? 15_000);
        const done = (err, ws) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            sock.removeListener("data", onData);
            sock.removeListener("error", onErr);
            sock.removeListener("close", onClose);
            if (err) {
                sock.destroy();
                reject(err);
            }
            else
                resolve(ws);
        };
        const onErr = (e) => done(e);
        const onClose = () => done(new Error("connection closed during the websocket handshake"));
        const onData = (d) => {
            head = Buffer.concat([head, d]);
            const end = head.indexOf("\r\n\r\n");
            if (end < 0) {
                if (head.length > 65536)
                    done(new Error("oversized handshake response"));
                return;
            }
            const lines = head.subarray(0, end).toString("latin1").split("\r\n");
            const status = Number((lines[0] ?? "").split(" ")[1]);
            const rest = head.subarray(end + 4);
            if (status !== 101) {
                // Give the body a moment to arrive: the relay explains refusals in JSON.
                const retryAfter = lines.find((l) => /^retry-after:/i.test(l))?.slice(12).trim() ?? null;
                const finish = () => done(new UpgradeError(status || 0, Buffer.concat([rest, ...extra]).toString("utf8").slice(0, 500), retryAfter));
                const extra = [];
                sock.removeListener("data", onData);
                sock.on("data", (x) => extra.push(x));
                sock.once("end", finish);
                setTimeout(finish, 300).unref();
                return;
            }
            const accept = lines.find((l) => /^sec-websocket-accept:/i.test(l))?.split(":")[1]?.trim();
            const want = createHash("sha1").update(key + GUID).digest("base64");
            if (accept !== want)
                return done(new Error("bad websocket accept key"));
            done(null, new WS(sock, true, rest));
        };
        sock.on("data", onData);
        sock.on("error", onErr);
        sock.on("close", onClose);
        sock.once(secure && !opts.socketPath ? "secureConnect" : "connect", () => {
            const host = opts.socketPath ? "localhost" : u.host;
            const extra = Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
            sock.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
                `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`);
        });
    });
}
/** Server side: complete the upgrade of an `http.Server` 'upgrade' event. */
export function accept(req, socket, head) {
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || (req.headers.upgrade || "").toLowerCase() !== "websocket") {
        socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return null;
    }
    const acc = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
    return new WS(socket, false, head);
}
/** Server side: refuse an upgrade with an HTTP status and a JSON body. */
export function refuse(socket, status, body) {
    const text = JSON.stringify(body);
    socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
}
