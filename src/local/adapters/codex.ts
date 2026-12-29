/** RPC client for creating a conversation in the desktop app. */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { platform } from "node:os";
import { dial } from "../net/ws.js";

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

type Json = Record<string, unknown>;

/** What carries the JSON-RPC messages: a WebSocket, or the server's own standard input and output. */
interface Wire {
  on(event: "message", fn: (text: string) => void): unknown;
  on(event: "close", fn: () => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  send(text: string): boolean;
  close(): void;
}

/** One JSON message per line on a child's standard input and output. */
class StdioWire extends EventEmitter<{ message: [text: string]; close: []; error: [e: Error] }> implements Wire {
  private open = true;
  constructor(private child: ChildProcess) {
    super();
    let buf = "";
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.emit("message", line);
      }
    });
    const end = (): void => {
      if (!this.open) return;
      this.open = false;
      this.emit("close");
    };
    child.on("exit", end);
    child.on("error", end);
    child.stdin?.on("error", end);
  }
  send(text: string): boolean {
    if (!this.open || !this.child.stdin?.writable) return false;
    this.child.stdin.write(text + "\n");
    return true;
  }
  close(): void {
    this.child.stdin?.end();
  }
}

/** A JSON-RPC client of the app-server. Notifications and server requests come out as events. */
export class AppServerClient extends EventEmitter<{ notification: [method: string, params: Json]; request: [method: string, id: unknown, params: Json]; close: [] }> {
  private n = 0;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; t: NodeJS.Timeout }>();
  closed = false;

  private constructor(private ws: Wire) {
    super();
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

  static async connect(sock: string, clientName = "meshkore"): Promise<AppServerClient> {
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
  static async overStdio(child: ChildProcess, clientName = "meshkore"): Promise<AppServerClient> {
    const c = new AppServerClient(new StdioWire(child));
    await c.request("initialize", { clientInfo: { name: clientName, title: "MeshKore collaboration", version: "0.3.0" } });
    c.notify("initialized", {});
    return c;
  }

  /** Answer a request the server made. */
  respond(id: unknown, result: Json): void {
    this.ws.send(JSON.stringify({ id, result }));
  }

  /** Refuse a request the server made. */
  refuse(id: unknown, message: string): void {
    this.ws.send(JSON.stringify({ id, error: { code: -32601, message } }));
  }

  request(method: string, params: Json, timeoutMs = 30_000): Promise<Json> {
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

  notify(method: string, params: Json): void {
    this.ws.send(JSON.stringify({ method, params }));
  }

  close(): void {
    this.ws.close();
  }

  private onText(text: string): void {
    let m: Json;
    try {
      m = JSON.parse(text) as Json;
    } catch {
      return;
    }
    if (typeof m.method === "string") {
      if (m.id !== undefined) this.emit("request", m.method, m.id, (m.params as Json) ?? {});
      else this.emit("notification", m.method, (m.params as Json) ?? {});
      return;
    }
    const p = this.pending.get(m.id as number);
    if (!p) return;
    this.pending.delete(m.id as number);
    clearTimeout(p.t);
    const err = m.error as { code?: number; message?: string; data?: unknown } | undefined;
    if (err) p.reject(new RpcError(err.code ?? -1, err.message ?? "error", err.data));
    else p.resolve((m.result as Json) ?? {});
  }
}

export function groupAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(platform() === "win32" ? pid : -pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
export const MANAGED_KIND = "codex-managed";
