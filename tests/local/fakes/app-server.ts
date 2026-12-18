/**
 * A fake `codex app-server --listen unix://PATH`: WebSocket over a unix
 * socket, JSON-RPC, and the behaviour the AC-2 spike measured — steer with no
 * active turn and steer with a stale turn id both answer -32600, a turn the
 * account cannot run ends `failed`. Run as a program (through fake-codex) or
 * in-process.
 */

import { createServer, type Server } from "node:http";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { accept } from "../../../src/local/net/ws.js";

type Json = Record<string, unknown>;

export interface FakeAppServerOptions {
  turnMs?: number;
  fail?: boolean;
  auth?: boolean;
  /** account/read answers with an error (the account service does not answer). */
  authError?: boolean;
  /** thread/start reports a looser profile than the one asked for. */
  loosePolicy?: boolean;
  /** mcpServerStatus/list reports a server besides MeshKore. */
  extraMcp?: boolean;
  /** thread/start reports this working directory instead of the one asked for. */
  reportCwd?: string;
  /** thread/start reports these writable folders (a sandbox that may write). */
  writableRoots?: string[];
  /** thread/start leaves the network setting out of its sandbox report. */
  partialPolicy?: boolean;
  /** mcpServerStatus/list answers with these pages instead (each `{data, nextCursor}`; a page that is not an object is sent as it is). */
  mcpPages?: unknown[];
  /** Written to standard error at the start, one write per element (a diagnostic that arrives in pieces). */
  stderrChunks?: string[];
  /** The process does not end on SIGTERM, nor at the end of its input. */
  ignoreTerm?: boolean;
  /** Every turn asks the client to approve a command; the answers are appended to this file. */
  approvalsTo?: string;
}

/** What the fake needs of a connection: somewhere to write a message. */
interface Out {
  send(text: string): unknown;
  terminate?(): void;
}

export class FakeAppServer {
  server: Server;
  clients = new Set<Out>();
  threads = new Map<string, { active: string | null; inputs: string[] }>();
  calls: { method: string; params: Json }[] = [];
  opts: FakeAppServerOptions & { turnMs: number; fail: boolean; auth: boolean };
  private asked = 0;
  private listed = 0;

  constructor(public path: string, o: FakeAppServerOptions = {}) {
    this.opts = { ...o, turnMs: o.turnMs ?? 150, fail: o.fail ?? false, auth: o.auth ?? true };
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
    for (const c of this.clients) c.terminate?.();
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

  onMessage(ws: Out, text: string): void {
    const m = JSON.parse(text) as Json;
    // The client's answer to a request this server made (an approval).
    if (typeof m.method !== "string" && typeof m.id === "string" && m.id.startsWith("ask-")) {
      if (this.opts.approvalsTo) appendFileSync(this.opts.approvalsTo, JSON.stringify({ result: m.result ?? null, error: m.error ?? null }) + "\n");
      return;
    }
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
        if (this.opts.authError) return err("account service unavailable");
        return ok(this.opts.auth ? { account: { type: "chatgpt" }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true });
      case "thread/start": {
        const id = randomUUID();
        this.threads.set(id, { active: null, inputs: [] });
        // As the real server: it reports what the thread runs under.
        const sandbox = this.opts.loosePolicy ? { type: "dangerFullAccess" } : p.sandbox === "workspace-write" ? { type: "workspaceWrite", networkAccess: false, writableRoots: this.opts.writableRoots ?? [], excludeSlashTmp: true, excludeTmpdirEnvVar: true } : p.sandbox === "read-only" ? { type: "readOnly", networkAccess: false } : { type: "workspaceWrite", networkAccess: false, writableRoots: [] };
        if (this.opts.partialPolicy) delete (sandbox as { networkAccess?: boolean }).networkAccess;
        return ok({ thread: { id }, model: p.model ?? "gpt-6-astra", approvalPolicy: p.approvalPolicy ?? "on-request", sandbox, cwd: this.opts.reportCwd ?? p.cwd ?? null });
      }
      case "mcpServerStatus/list":
        if (this.opts.mcpPages) {
          // The cursor of page n is "page-n"; the last page's own `nextCursor` decides whether the list ends.
          const at = typeof p.cursor === "string" ? Number(p.cursor.split("-")[1]) : 0;
          return ok(this.opts.mcpPages[Math.min(at, this.opts.mcpPages.length - 1)] as Json);
        }
        // As measured: still starting when first asked, then connected with the tools it was allowed to offer.
        return ok({ data: [this.listed++ === 0 ? { name: "meshkore", runtimeStatus: "starting", tools: {} } : { name: "meshkore", runtimeStatus: "connected", tools: { send: {}, inbox: {}, status: {} } }, { name: "other_tools", runtimeStatus: "disabled" }, ...(this.opts.extraMcp ? [{ name: "connectors", runtimeStatus: "connected" }] : [])], nextCursor: null });
      case "turn/interrupt": {
        const t = this.threads.get(String(p.threadId));
        if (t?.active === p.turnId) this.finish(String(p.threadId), String(p.turnId));
        return ok({});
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
        if (this.opts.approvalsTo) ws.send(JSON.stringify({ id: `ask-${++this.asked}`, method: "item/commandExecution/requestApproval", params: { threadId: p.threadId, turnId, command: "rm -rf build" } }));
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

// As a program (what fake-codex runs): `app-server --listen unix://PATH`, or `app-server --listen stdio://`
// (one JSON message per line on standard input and output). The stdio form reads its options from
// `fake-codex.json` in MESHKORE_HOME, and records how it was started in the `record` file named there.
if (process.argv[2] === "app-server") {
  const i = process.argv.indexOf("--listen");
  const target = process.argv[i + 1] ?? "";
  if (target === "stdio://") {
    let cfg: FakeAppServerOptions & { record?: string } = {};
    try {
      cfg = JSON.parse(readFileSync(join(process.env.MESHKORE_HOME ?? "", "fake-codex.json"), "utf8"));
    } catch {
      /* defaults */
    }
    if (cfg.record) appendFileSync(cfg.record, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), env: Object.keys(process.env).sort(), cwd: process.env.FAKE_CODEX_CWD ?? null }) + "\n");
    for (const c of cfg.stderrChunks ?? []) {
      process.stderr.write(c);
      await new Promise((r) => setTimeout(r, 60));
    }
    const s = new FakeAppServer("", cfg);
    const out: Out = { send: (t) => process.stdout.write(t + "\n") };
    s.clients.add(out);
    const rl = createInterface({ input: process.stdin });
    rl.on("line", (line) => {
      if (line.trim()) s.onMessage(out, line);
    });
    // As the real server: the end of its input is the end of the process.
    rl.on("close", () => (cfg.ignoreTerm ? undefined : process.exit(0)));
    process.on("SIGTERM", () => (cfg.ignoreTerm ? undefined : process.exit(0)));
    // A server that does not end when asked, nor when its input ends: only force ends it.
    if (cfg.ignoreTerm) setInterval(() => undefined, 1000);
  } else {
    const s = new FakeAppServer(target.replace(/^unix:\/\//, ""), { fail: process.env.FAKE_CODEX_FAIL === "1" });
    await s.listen();
    process.on("SIGTERM", () => {
      s.close();
      process.exit(0);
    });
  }
}
