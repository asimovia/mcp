/**
 * The runtime's control socket: HTTP over a unix socket (named pipe on
 * Windows) in the state directory, reachable only by this user. Hooks and
 * a client's own MCP server use it to reach the runtime that speaks for a
 * session: wait for a wake, report a person's prompt, end a session, call a
 * tool on a launcher's runtime.
 */
import { createServer, request } from "node:http";
import { chmodSync, rmSync } from "node:fs";
import { platform } from "node:os";
export class ControlServer {
    path;
    server;
    routes = new Map();
    /** A handler that answers later (a long poll) returns this. */
    static LATER = Symbol("later");
    constructor(path) {
        this.path = path;
        this.server = createServer((req, res) => void this.handle(req, res));
        this.server.keepAliveTimeout = 0;
        this.server.requestTimeout = 0;
        this.server.headersTimeout = 10_000;
    }
    on(route, h) {
        this.routes.set(route, h);
        return this;
    }
    async listen() {
        if (platform() !== "win32")
            rmSync(this.path, { force: true });
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(this.path, () => resolve());
        });
        if (platform() !== "win32")
            chmodSync(this.path, 0o600);
    }
    close() {
        this.server.closeAllConnections();
        this.server.close();
        if (platform() !== "win32")
            rmSync(this.path, { force: true });
    }
    async handle(req, res) {
        const h = this.routes.get(req.url ?? "");
        if (!h || req.method !== "POST")
            return reply(res, 404, { error: "not_found" });
        let raw = "";
        for await (const c of req) {
            raw += c;
            if (raw.length > 1_000_000)
                return reply(res, 413, { error: "too_large" });
        }
        let body = {};
        try {
            body = raw ? JSON.parse(raw) : {};
        }
        catch {
            return reply(res, 400, { error: "bad_json" });
        }
        try {
            const out = await h(body, req, res);
            if (out !== ControlServer.LATER)
                reply(res, 200, out ?? {});
        }
        catch (e) {
            reply(res, 500, { error: e.message });
        }
    }
}
export function reply(res, status, body) {
    if (res.writableEnded || res.destroyed)
        return false;
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
    return true;
}
/** Call a control route. `timeoutMs: 0` waits forever (long poll). */
export function call(socket, route, body = {}, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = request({ socketPath: socket, path: route, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } }, (res) => {
            let raw = "";
            res.on("data", (c) => (raw += c));
            res.on("end", () => {
                try {
                    const j = JSON.parse(raw || "{}");
                    if ((res.statusCode ?? 500) >= 400)
                        reject(new Error(j.error ?? `HTTP ${res.statusCode}`));
                    else
                        resolve(j);
                }
                catch (e) {
                    reject(e);
                }
            });
            res.on("error", reject);
        });
        req.on("error", reject);
        if (timeoutMs > 0)
            req.setTimeout(timeoutMs, () => req.destroy(new Error("control call timed out")));
        req.end(data);
    });
}
