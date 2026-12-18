/**
 * A fake `codex app-server --listen unix://PATH`: WebSocket over a unix
 * socket, JSON-RPC, and the behaviour the AC-2 spike measured — steer with no
 * active turn and steer with a stale turn id both answer -32600, a turn the
 * account cannot run ends `failed`. Run as a program (through fake-codex) or
 * in-process.
 */

import { createServer, type Server } from "node:http";
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { accept, type WS } from "../../../src/local/net/ws.js";

type Json = Record<string, unknown>;

export interface FakeAppServerOptions {
  turnMs?: number;
  fail?: boolean;
  auth?: boolean;
}

export class FakeAppServer {
  server: Server;
  clients = new Set<WS>();
  threads = new Map<string, { active: string | null; inputs: string[] }>();
  calls: { method: string; params: Json }[] = [];
  opts: Required<FakeAppServerOptions>;

  constructor(public path: string, o: FakeAppServerOptions = {}) {
    this.opts = { turnMs: o.turnMs ?? 150, fail: o.fail ?? false, auth: o.auth ?? true };
    this.server = createServer((_q, s) => s.writeHead(404).end());
    this.server.on("upgrade", (req, socket, head) => {
      const ws = accept(req, socket, head);
      if (!ws) return;
      this.clients.add(ws);
      ws.on("close", () => this.clients.delete(ws));
      ws.on("message", (t) => this.onMessage(ws, t));
    });
  }

  async listen(): Promise<void> {
    rmSync(this.path, { force: true });
    await new Promise<void>((r) => this.server.listen(this.path, r));
  }

  close(): void {
    for (const c of this.clients) c.terminate();
    this.server.close();
    rmSync(this.path, { force: true });
  }

  private broadcast(method: string, params: Json): void {
    for (const c of this.clients) c.send(JSON.stringify({ method, params }));
  }

  private finish(threadId: string, turnId: string): void {
    const t = this.threads.get(threadId);
    if (!t || t.active !== turnId) return;
    t.active = null;
    const status = this.opts.fail ? "failed" : "completed";
    this.broadcast("turn/completed", { threadId, turn: { id: turnId, status, items: [], ...(this.opts.fail ? { error: { message: "model not available for this account" } } : {}) } });
  }

  private onMessage(ws: WS, text: string): void {
    const m = JSON.parse(text) as Json;
    if (typeof m.method !== "string" || m.id === undefined) return;
    const p = (m.params as Json) ?? {};
    this.calls.push({ method: m.method, params: p });
    const ok = (result: Json): void => void ws.send(JSON.stringify({ id: m.id, result }));
    const err = (message: string): void => void ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message } }));
    switch (m.method) {
      case "initialize":
        return ok({ userAgent: "fake" });
      case "model/list":
        return ok({ data: [{ id: "gpt-5.6-luna" }, { id: "gpt-6-astra" }, { id: "internal-x", hidden: true }] });
      case "account/read":
        return ok(this.opts.auth ? { account: { type: "chatgpt" }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true });
      case "thread/start": {
        const id = randomUUID();
        this.threads.set(id, { active: null, inputs: [] });
        return ok({ thread: { id } });
      }
      case "thread/inject_items":
        return ok({});
      case "thread/resume": {
        const id = String(p.threadId);
        if (!this.threads.has(id)) this.threads.set(id, { active: null, inputs: [] }); // persisted history, as measured
        return ok({ thread: { id } });
      }
      case "turn/start": {
        const t = this.threads.get(String(p.threadId));
        if (!t) return err("thread not found");
        t.inputs.push(JSON.stringify(p.input));
        if (t.active) return ok({ turn: { id: t.active } }); // folded into the running turn (measured)
        const turnId = randomUUID();
        t.active = turnId;
        ok({ turn: { id: turnId, status: "inProgress" } });
        this.broadcast("turn/started", { threadId: p.threadId, turn: { id: turnId, status: "inProgress" } });
        setTimeout(() => this.finish(String(p.threadId), turnId), this.opts.turnMs);
        return;
      }
      case "turn/steer": {
        const t = this.threads.get(String(p.threadId));
        if (!t?.active) return err("no active turn to steer");
        if (p.expectedTurnId !== t.active) return err(`expected active turn id ${String(p.expectedTurnId)} but found ${t.active}`);
        t.inputs.push(JSON.stringify(p.input));
        return ok({ turnId: t.active });
      }
      default:
        return void ws.send(JSON.stringify({ id: m.id, error: { code: -32601, message: "not implemented in the fake" } }));
    }
  }

  /** Start a turn as the person's interface would. */
  personTurn(threadId: string): string {
    const t = this.threads.get(threadId)!;
    const turnId = randomUUID();
    t.active = turnId;
    this.broadcast("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
    setTimeout(() => this.finish(threadId, turnId), this.opts.turnMs);
    return turnId;
  }
}

// As a program: `app-server --listen unix://PATH` (what fake-codex runs).
if (process.argv[2] === "app-server") {
  const i = process.argv.indexOf("--listen");
  const path = (process.argv[i + 1] ?? "").replace(/^unix:\/\//, "");
  const s = new FakeAppServer(path, { fail: process.env.FAKE_CODEX_FAIL === "1" });
  await s.listen();
  process.on("SIGTERM", () => {
    s.close();
    process.exit(0);
  });
}
