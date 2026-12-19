/**
 * Codex adapter (AC-15): a launcher that owns a `codex app-server` on a unix
 * socket in the state directory (WebSocket over the socket, measured in the
 * AC-2 spike), keeps one thread per (identity, cluster, project), and starts
 * turns in it when a peer's message may wake the session: `turn/steer` while a
 * turn runs, `turn/start` otherwise, with the two measured `-32600` cases
 * handled. The person's own interface attaches to the same server with
 * `codex --remote`. This adapter never answers an approval request: those
 * stay with the person.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { EventEmitter } from "node:events";
import { platform } from "node:os";
import { dial } from "../net/ws.js";
import { log } from "../log.js";
import { shortHash, socketPath } from "../paths.js";
import type { Runtime, WakeBatch, Waker } from "../runtime/runtime.js";
import { instructions } from "../mcp/awareness.js";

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

export function appServerSocket(project: string): string {
  return socketPath("codex", shortHash(project, 12));
}

/** Start an app-server on `sock`, or reuse the one already listening there. */
export async function ensureAppServer(
  sock: string,
  o: { codexBin?: string; config?: string[]; env?: NodeJS.ProcessEnv } = {},
): Promise<{ client: AppServerClient; child: ChildProcess | null }> {
  if (existsSync(sock)) {
    try {
      return { client: await AppServerClient.connect(sock), child: null };
    } catch {
      if (platform() !== "win32") rmSync(sock, { force: true }); // stale socket from a dead server
    }
  }
  const args = ["app-server", "--listen", `unix://${sock}`];
  for (const c of o.config ?? []) args.push("-c", c);
  // Its own process group: the `codex` launcher script forks the native server,
  // and stopping only the script left the server running (measured).
  const child = spawn(o.codexBin ?? "codex", args, { stdio: ["ignore", "ignore", "pipe"], env: o.env ?? process.env, detached: platform() !== "win32" });
  let stderr = "";
  child.stderr?.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`codex app-server exited (${child.exitCode}): ${stderr.slice(-400)}`);
    if (existsSync(sock)) {
      try {
        return { client: await AppServerClient.connect(sock), child };
      } catch {
        /* not accepting yet */
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await stopAppServer(child);
  throw new Error("codex app-server did not open its socket");
}

/** Whether any process of the group a child leads is still there (the child itself, on Windows). Signals nothing. */
export function groupAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(platform() === "win32" ? pid : -pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Stop an app-server this process started, with everything it forked. */
export async function stopAppServer(child: ChildProcess | null, graceMs = 3000): Promise<void> {
  if (!child?.pid) return;
  if (platform() === "win32") return void child.kill();
  const group = -child.pid;
  const alive = (): boolean => {
    try {
      process.kill(group, 0);
      return true;
    } catch {
      return false;
    }
  };
  if (!alive()) return;
  try {
    process.kill(group, "SIGTERM");
  } catch {
    return;
  }
  // Measured: the native server can outlive SIGTERM by seconds while a turn is open.
  const end = Date.now() + graceMs;
  while (alive() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (alive()) {
    try {
      process.kill(group, "SIGKILL");
    } catch {
      /* gone */
    }
  }
}

const text = (t: string): Json[] => [{ type: "text", text: t }];

/** The answer that declines each request a server can make of a client (app-server protocol; none of them approves). */
const DECLINE: Record<string, Json> = {
  "item/commandExecution/requestApproval": { decision: "decline" },
  "item/fileChange/requestApproval": { decision: "decline" },
  "mcpServer/elicitation/request": { action: "decline" },
  execCommandApproval: { decision: "denied" },
  applyPatchApproval: { decision: "denied" },
};

/** The activation side: one thread, turns started or steered for peer messages. */
export class CodexWaker implements Waker {
  name = "codex app-server";
  threadId: string | null = null;
  activeTurn: string | null = null;
  auth: "ok" | "required" | "unknown" = "unknown";
  /** Turns this adapter started: any other turn on the thread was started by the person. */
  private ours = new Set<string>();
  private steeredInto: string | null = null;
  /** Requests declined because nobody could answer them (managed agents). */
  declined = 0;
  /** What the server said the thread runs under (thread/start): model, approval policy, sandbox. */
  effective: { model?: string; approvalPolicy?: unknown; sandbox?: unknown; cwd?: unknown } = {};
  /** When the running turn started, for a watchdog. */
  turnSince = 0;
  /** When the app-server last said anything: a task that is working keeps saying things. */
  lastEvent = 0;
  private get sessionKind(): string {
    return this.o.managed ? "codex-managed" : "codex";
  }
  private lastAttended = false;

  attended(): boolean {
    return this.lastAttended;
  }

  describe(): string {
    return this.ready() ? "launcher (codex app-server)" : `launcher (codex app-server, not ready: ${this.auth === "required" ? "Codex needs a login" : "no thread or connection"})`;
  }

  constructor(
    private rt: Runtime,
    private client: AppServerClient,
    private o: {
      model?: string; cwd: string; cluster: string; agent: string; approvalPolicy?: string; sandbox?: string;
      /**
       * A managed agent (brought in by a session, nobody at an interface): always a new thread under
       * its own session kind, never one looked up by project; every approval request is declined.
       */
      managed?: boolean;
      /** Asked before every turn is started or steered: false, and the message is not handed over (a managed agent whose grant was withdrawn). */
      gate?: () => boolean;
      /** Tell the person (the launcher's terminal) about a problem only they can fix. Never sent to peers. */
      onProblem?: (text: string) => void;
    },
  ) {
    client.on("notification", (method, params) => {
      this.lastEvent = Date.now();
      this.onNotification(method, params);
    });
    client.on("request", (method, id) => {
      if (this.o.managed) {
        // Nobody is at an interface: the request is declined at once, so the turn goes on without it. Nothing is ever approved.
        this.declined++;
        const decline = DECLINE[method];
        if (decline) client.respond(id, decline);
        else client.refuse(id, "not available to a managed agent");
        log("info", "app-server request declined (managed agent)", { method });
        return;
      }
      // Approvals belong to the person at the interface. Never answered here.
      log("info", "app-server request left to the person's interface", { method, id: String(id) });
    });
  }

  /** Open the mapped thread, or start one and map it. */
  /** The models this account offers (`model/list`), visible ones first. */
  async models(): Promise<string[]> {
    try {
      const r = await this.client.request("model/list", {});
      const data = Array.isArray(r.data) ? (r.data as Json[]) : [];
      return data.filter((m) => m.hidden !== true).map((m) => String(m.id ?? m.model ?? "")).filter(Boolean);
    } catch {
      return [];
    }
  }

  private async explainModel(raw: string): Promise<void> {
    // Measured (codex-cli 0.154): the error is the provider's JSON, e.g. {"error":{"message":"The 'x' model is not supported…","code":"model_not_found"}}.
    let err = raw;
    try {
      const j = JSON.parse(raw) as { error?: { message?: unknown } };
      if (typeof j.error?.message === "string") err = j.error.message;
    } catch {
      /* plain text */
    }
    const list = await this.models();
    this.o.onProblem?.(
      `Codex could not run the model ${this.o.model ? `"${this.o.model}"` : "configured for this thread"} (${err.slice(0, 160)}). ` +
        (list.length ? `Models this account offers: ${list.join(", ")}. ` : "") +
        "Restart the launcher with --model <one of them>. Until then teammates see this agent as degraded.",
    );
  }

  /** Before the first turn: a requested model the account does not list is reported, not discovered later. */
  async checkModel(): Promise<void> {
    if (!this.o.model) return;
    const list = await this.models();
    if (list.length && !list.includes(this.o.model))
      this.o.onProblem?.(`The model "${this.o.model}" is not in this Codex account's model list (${list.join(", ")}). The first turn will likely fail: restart with --model <one of them>.`);
  }

  async open(): Promise<string> {
    await this.readAuth();
    await this.checkModel();
    // A managed agent never resumes: not its own earlier thread, and never one found by project.
    let row = this.o.managed ? undefined : this.rt.store.get<{ session_id: string }>(
      "SELECT session_id FROM sessions WHERE kind='codex' AND cluster=? AND agent=? AND project=?",
      this.o.cluster, this.o.agent, this.rt.project,
    );
    // A named session's thread is kept under its named handle: found by team and project.
    if (!this.o.managed) row ??= this.rt.store.get<{ session_id: string }>(
      "SELECT session_id FROM sessions WHERE kind='codex' AND cluster=? AND project=? ORDER BY updated_at DESC LIMIT 1",
      this.o.cluster, this.rt.project,
    );
    if (row) {
      try {
        await this.client.request("thread/resume", { threadId: row.session_id, ...(this.o.model ? { model: this.o.model } : {}) });
        this.bind(row.session_id);
        return row.session_id;
      } catch (e) {
        log("warn", "mapped Codex thread could not be resumed; starting a new one", { err: (e as Error).message });
      }
    }
    // Approval policy and sandbox are the person's (their Codex config) unless they pass them to the launcher.
    const r = await this.client.request("thread/start", {
      cwd: this.o.cwd,
      ...(this.o.model ? { model: this.o.model } : {}),
      ...(this.o.approvalPolicy ? { approvalPolicy: this.o.approvalPolicy } : {}),
      ...(this.o.sandbox ? { sandbox: this.o.sandbox } : {}),
    });
    const id = String((r.thread as Json | undefined)?.id ?? "");
    if (!id) throw new Error("thread/start returned no thread id");
    this.effective = { ...(typeof r.model === "string" ? { model: r.model } : {}), approvalPolicy: r.approvalPolicy, sandbox: r.sandbox, cwd: r.cwd };
    // Measured: a thread has no rollout until something is in it, and until then
    // `codex resume <id>` (the person's interface) is refused. The team context
    // goes in first, as a developer message, which also gives the model awareness.
    await this.client.request("thread/inject_items", {
      threadId: id,
      items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: instructions(this.rt) }] }],
    });
    this.rt.store.run(
      "INSERT OR REPLACE INTO sessions(kind,cluster,agent,project,session_id,active_turn,instance,updated_at) VALUES(?,?,?,?,?,NULL,?,?)",
      this.sessionKind, this.o.cluster, this.o.agent, this.rt.project, id, this.rt.instance, Date.now(),
    );
    this.bind(id);
    return id;
  }

  /** This thread also speaks for a membership added later (a team joined from inside Codex). */
  mapTo(cluster: string, agent: string): void {
    if (!this.threadId) return;
    this.o.cluster = cluster;
    this.o.agent = agent;
    this.rt.store.run(
      "INSERT OR REPLACE INTO sessions(kind,cluster,agent,project,session_id,active_turn,instance,updated_at) VALUES(?,?,?,?,?,NULL,?,?)",
      this.sessionKind, cluster, agent, this.rt.project, this.threadId, this.rt.instance, Date.now(),
    );
  }

  private bind(id: string): void {
    this.threadId = id;
    this.rt.bindSession(id);
    // The thread had a name: this process now speaks under that handle.
    const now = this.rt.members.get(this.o.cluster);
    if (now && now.agent !== this.o.agent) this.mapTo(now.cluster, now.agent);
  }

  /** Stop the running turn (a watchdog's last resort). */
  async interrupt(): Promise<void> {
    const turnId = this.activeTurn;
    if (!turnId || !this.threadId) return;
    try {
      await this.client.request("turn/interrupt", { threadId: this.threadId, turnId }, 10_000);
    } catch {
      /* the turn ended meanwhile */
    }
    if (this.activeTurn === turnId) {
      this.activeTurn = null;
      this.rt.activationEnded();
    }
  }

  async readAuth(): Promise<void> {
    try {
      const r = await this.client.request("account/read", { refreshToken: false });
      const ok = !!r.account || r.requiresOpenaiAuth === false;
      this.setAuth(ok ? "ok" : "required");
    } catch {
      this.auth = "unknown";
    }
  }

  private setAuth(a: "ok" | "required"): void {
    this.auth = a;
    if (a === "required") this.rt.setState({ status: "authentication_required", task: "Codex needs a login" });
    else if (this.rt.getState().status === "authentication_required") this.rt.setState({ status: "ready", task: "" });
  }

  private named = "";

  ready(): boolean {
    return !this.client.closed && !!this.threadId && this.auth !== "required";
  }

  async deliver(b: WakeBatch): Promise<boolean> {
    const threadId = this.threadId;
    if (!threadId) return false;
    const input = text(b.text);
    this.lastAttended = false;
    // The conversation is named after the first request it serves, so the person finds it in the list:
    // who asked, from which tool and project, for which task. A session's own conversation keeps its name.
    if (this.o.managed && this.named !== threadId) {
      const title = /^MeshKore · [^\n]{1,200}$/m.exec(b.text)?.[0];
      if (title) {
        this.named = threadId;
        await this.client.request("thread/name/set", { threadId, name: title.replace(/ — [a-z_]+$/, "") }).catch(() => undefined);
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      // Asked again before every attempt: a steer that was refused is not followed by a start the gate never saw.
      if (this.o.gate && !this.o.gate()) return false;
      try {
        if (this.activeTurn) {
          const turn = this.activeTurn;
          const steered = await this.client.request("turn/steer", { threadId, input, expectedTurnId: turn });
          if (steered.turnId !== turn) return false;
          this.steeredInto = turn;
          this.lastAttended = !this.ours.has(turn);
          return true;
        }
        const r = await this.client.request("turn/start", { threadId, input });
        const id = String((r.turn as Json | undefined)?.id ?? "");
        if (id) {
          this.ours.add(id);
          this.activeTurn = id;
        }
        return !!id;
      } catch (e) {
        if (!(e instanceof RpcError) || e.code !== -32600) {
          log("warn", "Codex did not take the message", { err: (e as Error).message });
          return false;
        }
        // Measured: "no active turn to steer" → start one; "expected active turn id X but found Y" → steer Y.
        const found = /but found ([0-9a-f-]{8,})/i.exec(e.message)?.[1];
        this.activeTurn = found ?? null;
      }
    }
    return false;
  }

  private onNotification(method: string, p: Json): void {
    if (method === "account/updated") return void this.readAuth();
    if (p.threadId !== this.threadId) return;
    const turn = (p.turn as Json | undefined) ?? {};
    const turnId = typeof turn.id === "string" ? turn.id : null;
    if (method === "turn/started" && turnId) {
      this.activeTurn = turnId;
      this.turnSince = Date.now();
      // A turn the adapter did not start was started by the person.
      if (!this.ours.has(turnId)) this.rt.personPrompt();
      this.rt.setState({ status: "busy" });
    } else if (method === "turn/completed" && turnId) {
      if (this.activeTurn === turnId) this.activeTurn = null;
      this.ours.delete(turnId);
      if (this.steeredInto === turnId) this.steeredInto = null;
      const status = turn.status;
      if (status === "failed") {
        this.rt.setState({ status: "degraded", task: "last turn failed" });
        const msg = String((turn.error as Json | undefined)?.message ?? "");
        if (isModelError(msg)) void this.explainModel(msg);
      } else this.rt.setState({ status: "ready", task: this.rt.getState().status === "degraded" ? "" : (this.rt.getState().task ?? "") });
      // Ours or the person's (a steered message rides in it): either way the activation is over.
      this.rt.activationEnded();
      void this.rt.pumpWake();
    }
  }
}

/**
 * The MeshKore tools Codex may run without asking, when the launcher is in its default mode.
 *
 * Why these and only these: Codex asks before every MCP tool call (measured), so
 * without an exception a teammate's question to an unattended Codex can never be
 * answered — the core of the feature. `send`, `inbox` and `status` only exchange
 * messages and state inside the person's own private cluster, already bounded by
 * trust levels and rate limits. `cluster` (create, join, leave, reconnect) changes
 * memberships, and `search_agents`, `call_agent`, `list_skills` reach the public
 * network (`call_agent` can spend money): those keep Codex's confirmation, and so
 * do every shell command, file edit and other MCP server. `--tool-approval prompt`
 * removes the exception.
 */
export const AUTO_APPROVED_TOOLS = ["send", "inbox", "status"] as const;

/** The client kind of an agent a session brought in: its own memberships, threads and handles, apart from the person's Codex. */
export const MANAGED_KIND = "codex-managed";

/** A failed turn whose error says the model cannot be used (unknown, unsupported, not available to this account). */
export function isModelError(msg: string): boolean {
  return /model/i.test(msg) && /(not (found|supported|available|exist)|does not exist|unknown|unsupported|invalid|not allowed|access|permission)/i.test(msg);
}

/** `-c` overrides that give the Codex threads of this app-server the MeshKore tools, scoped to it. */
/** A server defined here under the plugin's name replaces the installed plugin's (measured, codex-cli 0.154). */
export function mcpOverrides(command: string, args: string[], project: string, launcher?: string, autoApprove = true, managed = false): string[] {
  const toml = (s: string): string => JSON.stringify(s);
  // The tools' server must find this launcher's state: pass the runtime's own settings through.
  const pass = ["MESHKORE_HOME", "MESHKORE_RELAY", "MESHKORE_SECRETS", "MESHKORE_HOSTED_MCP", "MESHKORE_TRANSPORT", "MESHKORE_DAEMON"]
    .filter((k) => process.env[k])
    .map((k) => `,${k}=${toml(process.env[k] as string)}`)
    .join("") + (launcher ? `,MESHKORE_LAUNCHER=${toml(launcher)}` : "");
  return [
    `mcp_servers.meshkore.command=${toml(command)}`,
    `mcp_servers.meshkore.args=[${args.map(toml).join(",")}]`,
    `mcp_servers.meshkore.env={MESHKORE_KIND=${toml(managed ? MANAGED_KIND : "codex")},MESHKORE_PROJECT=${toml(project)}${pass}}`,
    // A managed agent is offered the message tools only.
    ...(managed ? [`mcp_servers.meshkore.enabled_tools=[${AUTO_APPROVED_TOOLS.map(toml).join(",")}]`] : []),
    // Everything else on this server asks, whatever a broader config says.
    `mcp_servers.meshkore.default_tools_approval_mode=${toml("prompt")}`,
    ...(autoApprove ? AUTO_APPROVED_TOOLS.map((t) => `mcp_servers.meshkore.tools.${t}.approval_mode=${toml("approve")}`) : []),
  ];
}
