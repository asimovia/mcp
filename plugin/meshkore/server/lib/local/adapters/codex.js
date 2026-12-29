import { EventEmitter } from "node:events";
import { platform } from "node:os";
import { dial } from "../net/ws.js";
export class RpcError extends Error {
    code;
    data;
    constructor(code, message, data) {
        super(message);
        this.code = code;
        this.data = data;
    }
}
/** One JSON message per line on a child's standard input and output. */
class StdioWire extends EventEmitter {
    child;
    open = true;
    constructor(child) {
        super();
        this.child = child;
        let buf = "";
        child.stdout?.on("data", (d) => {
            buf += d.toString("utf8");
            for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (line)
                    this.emit("message", line);
            }
        });
        const end = () => {
            if (!this.open)
                return;
            this.open = false;
            this.emit("close");
        };
        child.on("exit", end);
        child.on("error", end);
        child.stdin?.on("error", end);
    }
    send(text) {
        if (!this.open || !this.child.stdin?.writable)
            return false;
        this.child.stdin.write(text + "\n");
        return true;
    }
    close() {
        this.child.stdin?.end();
    }
}
/** A JSON-RPC client of the app-server. Notifications and server requests come out as events. */
export class AppServerClient extends EventEmitter {
    ws;
    n = 0;
    pending = new Map();
    closed = false;
    constructor(ws) {
        super();
        this.ws = ws;
        ws.on("message", (text) => this.onText(text));
        ws.on("close", () => {
            this.closed = true;
            for (const p of this.pending.values()) {
                clearTimeout(p.t);
                p.reject(new Error("app-server connection closed"));
            }
            this.pending.clear();
            this.emit("close");
        });
        ws.on("error", () => undefined);
    }
    static async connect(sock, clientName = "meshkore") {
        const ws = await dial("ws://localhost/", { socketPath: sock, timeoutMs: 5000 });
        const c = new AppServerClient(ws);
        await c.request("initialize", { clientInfo: { name: clientName, title: "MeshKore collaboration", version: "0.3.0" } });
        c.notify("initialized", {});
        return c;
    }
    /**
     * A server this process owns outright: started here, spoken to on its standard input and output.
     * No socket exists for anything else to attach to, and the server ends when this process does.
     */
    static async overStdio(child, clientName = "meshkore") {
        const c = new AppServerClient(new StdioWire(child));
        await c.request("initialize", { clientInfo: { name: clientName, title: "MeshKore collaboration", version: "0.3.0" } });
        c.notify("initialized", {});
        return c;
    }
    /** Answer a request the server made. */
    respond(id, result) {
        this.ws.send(JSON.stringify({ id, result }));
    }
    /** Refuse a request the server made. */
    refuse(id, message) {
        this.ws.send(JSON.stringify({ id, error: { code: -32601, message } }));
    }
    request(method, params, timeoutMs = 30_000) {
        const id = ++this.n;
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`app-server ${method} timed out`));
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, t });
            if (!this.ws.send(JSON.stringify({ id, method, params }))) {
                clearTimeout(t);
                this.pending.delete(id);
                reject(new Error("app-server connection closed"));
            }
        });
    }
    notify(method, params) {
        this.ws.send(JSON.stringify({ method, params }));
    }
    close() {
        this.ws.close();
    }
    onText(text) {
        let m;
        try {
            m = JSON.parse(text);
        }
        catch {
            return;
        }
        if (typeof m.method === "string") {
            if (m.id !== undefined)
                this.emit("request", m.method, m.id, m.params ?? {});
            else
                this.emit("notification", m.method, m.params ?? {});
            return;
        }
        const p = this.pending.get(m.id);
        if (!p)
            return;
        this.pending.delete(m.id);
        clearTimeout(p.t);
        const err = m.error;
        if (err)
            p.reject(new RpcError(err.code ?? -1, err.message ?? "error", err.data));
        else
            p.resolve(m.result ?? {});
    }
}
export function groupAlive(pid) {
    if (!pid)
        return false;
    try {
        process.kill(platform() === "win32" ? pid : -pid, 0);
        return true;
    }
    catch (e) {
        return e.code === "EPERM";
    }
}
export const MANAGED_KIND = "codex-managed";
