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
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 16 * 1024 * 1024;

export class UpgradeError extends Error {
  constructor(public status: number, public body: string, public retryAfter: string | null = null) {
    super(`websocket upgrade refused: HTTP ${status}`);
  }
}

export interface WsEvents {
  message: [text: string];
  close: [code: number, reason: string];
  error: [err: Error];
}

export class WS extends EventEmitter<WsEvents> {
  private buf: Buffer = Buffer.alloc(0);
  private frag: Buffer[] = [];
  private fragOp = 0;
  private fragBytes = 0;
  closed = false;

  constructor(private sock: Duplex, private mask: boolean, head?: Buffer) {
    super();
    sock.on("data", (d: Buffer) => this.feed(d));
    sock.on("close", () => this.finish(1006, "connection lost"));
    sock.on("error", (e: Error) => {
      if (!this.closed) this.emit("error", e);
      this.finish(1006, e.message);
    });
    // After the opener has attached its listeners (it resumes on a microtask).
    if (head?.length) setImmediate(() => this.feed(head));
  }

  send(text: string): boolean {
    return this.write(1, Buffer.from(text, "utf8"));
  }

  ping(): boolean {
    return this.write(9, Buffer.alloc(0));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code, 0);
    body.write(reason, 2);
    this.write(8, body);
    const s = this.sock;
    setTimeout(() => s.destroy(), 250).unref();
    try {
      s.end();
    } catch {
      /* already gone */
    }
    this.finish(code, reason);
  }

  /** Drop the connection without a closing handshake (tests, stale links). */
  terminate(): void {
    this.sock.destroy();
    this.finish(1006, "terminated");
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", code, reason);
  }

  private write(op: number, data: Buffer): boolean {
    if (this.closed || this.sock.destroyed) return false;
    const n = data.length;
    const lenBytes = n < 126 ? 0 : n < 65536 ? 2 : 8;
    const head = Buffer.alloc(2 + lenBytes + (this.mask ? 4 : 0));
    head[0] = 0x80 | op;
    head[1] = (this.mask ? 0x80 : 0) | (lenBytes === 0 ? n : lenBytes === 2 ? 126 : 127);
    if (lenBytes === 2) head.writeUInt16BE(n, 2);
    else if (lenBytes === 8) head.writeBigUInt64BE(BigInt(n), 2);
    let body: Buffer = data;
    if (this.mask) {
      const key = randomBytes(4);
      key.copy(head, 2 + lenBytes);
      body = Buffer.allocUnsafe(n);
      for (let i = 0; i < n; i++) body[i] = (data[i] as number) ^ (key[i & 3] as number);
    }
    try {
      if (this.sock.writableLength > MAX_FRAME) return false;
      this.sock.write(Buffer.concat([head, body]));
      return true;
    } catch {
      return false;
    }
  }

  private feed(d: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0] as number;
      const b1 = this.buf[1] as number;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return this.fail("frame too large");
        len = Number(big);
        off = 10;
      }
      if (len > MAX_FRAME) return this.fail("frame too large");
      const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      let payload = this.buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const key = this.buf.subarray(off, off + 4);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = (payload[i] as number) ^ (key[i & 3] as number);
        payload = out;
      } else payload = Buffer.from(payload);
      this.buf = this.buf.subarray(need);
      this.frame(b0 & 0x0f, (b0 & 0x80) !== 0, payload);
      if (this.closed) return;
    }
  }

  private fail(why: string): void {
    this.emit("error", new Error(why));
    this.terminate();
  }

  private frame(op: number, fin: boolean, data: Buffer): void {
    if (op === 9) return void this.write(10, data);
    if (op === 10) return;
    if (op === 8) {
      const code = data.length >= 2 ? data.readUInt16BE(0) : 1005;
      const reason = data.length > 2 ? data.subarray(2).toString("utf8") : "";
      this.write(8, data.subarray(0, 2));
      this.sock.end();
      return this.finish(code, reason);
    }
    if (op === 0 ? !this.frag.length : this.frag.length || (op !== 1 && op !== 2)) return this.fail("bad continuation");
    this.fragBytes += data.length;
    if (this.fragBytes > MAX_FRAME || this.frag.length >= 4096) return this.fail("message too large");
    if (op === 0) this.frag.push(data);
    else {
      this.frag = [data];
      this.fragOp = op;
    }
    if (!fin) return;
    const whole = this.frag.length === 1 ? (this.frag[0] as Buffer) : Buffer.concat(this.frag);
    this.frag = [];
    this.fragBytes = 0;
    if (this.fragOp === 1) this.emit("message", whole.toString("utf8"));
  }
}

export interface DialOptions {
  /** Dial this unix socket / named pipe instead of the URL's host. */
  socketPath?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Open a client WebSocket. `ws://`, `wss://`, or any URL with `socketPath`. */
export function dial(url: string, opts: DialOptions = {}): Promise<WS> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === "wss:" || u.protocol === "https:";
    const port = Number(u.port) || (secure ? 443 : 80);
    const sock: Socket = opts.socketPath
      ? netConnect({ path: opts.socketPath })
      : secure
        ? tlsConnect({ host: u.hostname, port, servername: u.hostname, ALPNProtocols: ["http/1.1"] })
        : netConnect({ host: u.hostname, port });
    const key = randomBytes(16).toString("base64");
    let settled = false;
    let head = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error("websocket connect timeout")), opts.timeoutMs ?? 15_000);
    const done = (err: Error | null, ws?: WS): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.removeListener("data", onData);
      sock.removeListener("error", onErr);
      sock.removeListener("close", onClose);
      if (err) {
        sock.destroy();
        reject(err);
      } else resolve(ws as WS);
    };
    const onErr = (e: Error): void => done(e);
    const onClose = (): void => done(new Error("connection closed during the websocket handshake"));
    const onData = (d: Buffer): void => {
      head = Buffer.concat([head, d]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) {
        if (head.length > 65536) done(new Error("oversized handshake response"));
        return;
      }
      const lines = head.subarray(0, end).toString("latin1").split("\r\n");
      const status = Number((lines[0] ?? "").split(" ")[1]);
      const rest = head.subarray(end + 4);
      if (status !== 101) {
        // Give the body a moment to arrive: the relay explains refusals in JSON.
        const retryAfter = lines.find((l) => /^retry-after:/i.test(l))?.slice(12).trim() ?? null;
        const finish = (): void => done(new UpgradeError(status || 0, Buffer.concat([rest, ...extra]).toString("utf8").slice(0, 500), retryAfter));
        const extra: Buffer[] = [];
        sock.removeListener("data", onData);
        sock.on("data", (x: Buffer) => extra.push(x));
        sock.once("end", finish);
        setTimeout(finish, 300).unref();
        return;
      }
      const accept = lines.find((l) => /^sec-websocket-accept:/i.test(l))?.split(":")[1]?.trim();
      const want = createHash("sha1").update(key + GUID).digest("base64");
      if (accept !== want) return done(new Error("bad websocket accept key"));
      done(null, new WS(sock, true, rest));
    };
    sock.on("data", onData);
    sock.on("error", onErr);
    sock.on("close", onClose);
    sock.once(secure && !opts.socketPath ? "secureConnect" : "connect", () => {
      const host = opts.socketPath ? "localhost" : u.host;
      const extra = Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}\r\n`).join("");
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
      );
    });
  });
}

/** Server side: complete the upgrade of an `http.Server` 'upgrade' event. */
export function accept(req: IncomingMessage, socket: Duplex, head: Buffer): WS | null {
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
export function refuse(socket: Duplex, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  socket.end(`HTTP/1.1 ${status} Refused\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(text)}\r\nConnection: close\r\n\r\n${text}`);
}
