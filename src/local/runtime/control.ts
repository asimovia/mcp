/**
 * The runtime's control socket: HTTP over a unix socket (named pipe on
 * Windows) in the state directory, reachable only by this user. Hooks and
 * a client's own MCP server use it to reach the runtime that speaks for a
 * session: wait for a wake, report a person's prompt, end a session, call a
 * tool on a launcher's runtime.
 */

import { createServer, request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { chmodSync, rmSync } from "node:fs";
import { platform } from "node:os";

export type Handler = (body: Record<string, unknown>, req: IncomingMessage, res: ServerResponse) => Promise<unknown> | unknown;

export class ControlServer {
  private server: Server;
  private routes = new Map<string, Handler>();
  /** A handler that answers later (a long poll) returns this. */
  static readonly LATER = Symbol("later");

  constructor(public path: string) {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.keepAliveTimeout = 0;
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 10_000;
  }

  on(route: string, h: Handler): this {
    this.routes.set(route, h);
    return this;
  }

  async listen(): Promise<void> {
    if (platform() !== "win32") rmSync(this.path, { force: true });
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.path, () => resolve());
    });
    if (platform() !== "win32") chmodSync(this.path, 0o600);
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
    if (platform() !== "win32") rmSync(this.path, { force: true });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<unknown> {
    const h = this.routes.get(req.url ?? "");
    if (!h || req.method !== "POST") return reply(res, 404, { error: "not_found" });
    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > 1_000_000) return reply(res, 413, { error: "too_large" });
    }
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return reply(res, 400, { error: "bad_json" });
    }
    try {
      const out = await h(body, req, res);
      if (out !== ControlServer.LATER) reply(res, 200, out ?? {});
    } catch (e) {
      reply(res, 500, { error: (e as Error).message });
    }
  }
}

export function reply(res: ServerResponse, status: number, body: unknown): boolean {
  if (res.writableEnded || res.destroyed) return false;
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
  return true;
}

/** Call a control route. `timeoutMs: 0` waits forever (long poll). */
export function call<T = Record<string, unknown>>(socket: string, route: string, body: unknown = {}, timeoutMs = 10_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      { socketPath: socket, path: route, method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) } },
      (res) => {
        let raw = "";
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            const j = JSON.parse(raw || "{}") as T & { error?: string };
            if ((res.statusCode ?? 500) >= 400) reject(new Error(j.error ?? `HTTP ${res.statusCode}`));
            else resolve(j);
          } catch (e) {
            reject(e as Error);
          }
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error("control call timed out")));
    req.end(data);
  });
}
