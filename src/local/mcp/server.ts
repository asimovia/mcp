/**
 * The local MCP server over stdio — `meshkore` with no arguments.
 *
 * The client starts it, so it lives exactly as long as the session: it holds
 * the runtime (cluster links, durable inbox and outbox) for that session.
 * When a launcher already runs the runtime for this project and client (the
 * Codex adapter), it proxies tool calls to it instead of opening a second
 * connection for the same identity.
 */

import { connectIDEs, directIDEs } from "./linking.js";
import { RelayRefused } from "../net/relay-api.js";
import { isAbsolute, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { log, setQuiet, redact } from "../log.js";
import { MCPError } from "../../errors.js";
import { SERVER_VERSION } from "../../config.js";
import { staleNotice } from "../cli/newest.js";
import { Runtime, RuntimeError, controlSocketFor, ancestors, type WakeBatch, type Waker } from "../runtime/runtime.js";
import { ControlServer, call } from "../runtime/control.js";
import { HookWaker } from "../adapters/claude-hook.js";
import { CodexQueueWaker } from "../adapters/codex-queue.js";
import { Store, type RuntimeRow } from "../store/db.js";
import { projectDir } from "../paths.js";
import { hiddenHost, hostChain, NO_WINDOW } from "../runtime/host-window.js";
import { LOCAL_TOOLS, HOSTED_NAMES, callHosted, toolDefinitions } from "./tools.js";
import { instructions, nameReminder, updatesBlock } from "./awareness.js";

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const LOCAL_SERVER_NAME = "meshkore";

type Json = Record<string, unknown>;
type Content = { type: "text"; text: string }[];

function textOf(v: unknown): string {
  return typeof v === "string" ? v : JSON.stringify(v, null, 1);
}

/**
 * What a managed agent (brought in by a session) may do with these tools, whatever its client's own
 * configuration offers: direct messages and replies in its one team, its inbox, and reading its
 * state and the team. No broadcast, no membership change, no public network, nothing that starts a
 * process. Its state as peers see it (name, role, status, task) is set by its runtime only: a
 * status text reaches every peer, so setting one would be a broadcast.
 */
function managedGuard(name: string, args: Json): void {
  const ok =
    (name === "send" && (args.action === "direct" || args.action === "reply")) ||
    name === "inbox" ||
    (name === "status" && args.action === "get") ||
    (name === "cluster" && (args.action === "list" || args.action === "status" || args.action === "members"));
  if (!ok)
    throw new RuntimeError("MANAGED_AGENT", "This agent was brought into one team to answer its teammates: it can send a direct message or a reply there, and read its inbox, its status and the roster. Nothing else is available to it: its name, role and status are fixed.");
}

/** Every tool result carries what arrived since the last interaction. */
export async function runLocalTool(rt: Runtime, name: string, args: Json): Promise<{ content: Content; isError?: boolean }> {
  let content: Content;
  let isError = false;
  const tool = LOCAL_TOOLS.find((t) => t.name === name);
  try {
    const input = JSON.stringify(args);
    if (redact(input) !== input) throw new RuntimeError("SECRET", "Do not pass credentials to tools");
    if (rt.only) managedGuard(name, args);
    if (tool) content = [{ type: "text", text: textOf(await tool.run(rt, args)) }];
    else if (HOSTED_NAMES.has(name)) {
      if (rt.offline)
        throw new RuntimeError(
          "OFFLINE_MODE",
          `${name} reaches the public MeshKore network, and this session is in local direct mode (mode 3), where nothing leaves this machine. Use a cluster in mode 1 (cloud) or 2 (local daemon) for the public network.`,
        );
      const r = await callHosted(name, args);
      content = r.content as Content;
      isError = !!r.isError;
    } else throw new RuntimeError("NOT_FOUND", `unknown tool '${name}'`);
  } catch (e) {
    isError = true;
    const err = e instanceof RuntimeError || e instanceof MCPError || e instanceof RelayRefused ? { code: (e as { code: string }).code, message: e.message } : { code: "INTERNAL", message: (e as Error).message };
    content = [{ type: "text", text: JSON.stringify({ error: { ...err, message: redact(err.message) } }) }];
  }
  const updates = updatesBlock(rt);
  if (updates) content.push({ type: "text", text: updates });
  const unnamed = tool && !isError ? nameReminder(rt) : "";
  if (unnamed) content.push({ type: "text", text: unnamed });
  const stale = tool ? staleNotice() : "";
  if (stale) content.push({ type: "text", text: stale });
  return isError ? { content, isError } : { content };
}

/** The Claude Code channel (optional mode): push into the open session. No ack exists for it. */
class ChannelWaker implements Waker {
  name = "claude-code channel";
  confirms = false;
  constructor(private push: (method: string, params: Json) => void, private rt: Runtime) {}
  ready(): boolean {
    return true;
  }
  async deliver(b: WakeBatch): Promise<boolean> {
    const first = b.items[0];
    this.push("notifications/claude/channel", {
      content: b.text,
      meta: { from: first?.peer ?? "", message_id: first?.id ?? "", thread_id: first?.thread ?? "", count: String(b.items.length) },
    });
    // The host gives no confirmation and no end-of-turn signal: free the
    // session for the next batch after the cooldown rather than never.
    setTimeout(() => this.rt.activationEnded(), 30_000).unref();
    return true;
  }
}

/** The routes every runtime serves on its control socket. */
export function attachControl(r: Runtime, ctl: ControlServer): void {
  ctl.on("/tool", (b) => runLocalTool(r, String(b.name ?? ""), (b.arguments as Json) ?? {}));
  ctl.on("/instructions", () => ({ text: instructions(r) }));
  ctl.on("/context", (b) => {
    // The session-start hook names its session: a resumed one takes its name back before it is described.
    if (r.kind === "claude-code" && typeof b.session_id === "string" && b.session_id) r.bindSession(b.session_id);
    return { text: instructions(r) + "\n" + updatesBlock(r) };
  });
  ctl.on("/prompt", () => {
    r.personPrompt();
    return { text: updatesBlock(r) };
  });
}

/** A live launcher that already speaks for this project and client. */
export function findLauncher(store: Store, project: string, kind: string): RuntimeRow | undefined {
  const instance = process.env.MESHKORE_LAUNCHER;
  if (!instance) return undefined;
  return store.liveRuntimes().find((r) => r.instance === instance && r.role === "launcher" && r.project === project && r.kind === kind && r.pid !== process.pid);
}

export interface ServeOptions {
  channel?: boolean;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

export async function serveStdio(o: ServeOptions = {}): Promise<void> {
  setQuiet(true);
  const out = o.output ?? process.stdout;
  const write = (obj: Json): void => void out.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  const kind = process.env.MESHKORE_KIND || (process.env.CLAUDE_PROJECT_DIR ? "claude-code" : "mcp");
  const project = projectDir();
  const store = new Store();

  const launcher = findLauncher(store, project, kind);
  if (process.env.MESHKORE_LAUNCHER && !launcher) throw new Error("The associated launcher is unavailable");
  let rt: Runtime | null = null;
  let ctl: ControlServer | null = null;
  let hook: HookWaker | null = null;
  let queue: CodexQueueWaker | null = null;
  const channel = !!o.channel && kind === "claude-code";
  // A run with no window joins no team: no runtime, no stored membership taken back, no folder link applied.
  const why = launcher ? null : hiddenHost(process.env, hostChain());
  const hidden = why ? NO_WINDOW(why) : null;
  if (why) log("warn", "host has no window: teams are off for this run", { why, kind });

  if (!launcher && !hidden) {
    // Claude Code gives its session id to the servers it starts (measured, not documented): a resumed
    // session then connects under its own name at once. The hooks confirm it, or correct it after /clear.
    const session = kind === "claude-code" ? process.env.CLAUDE_CODE_SESSION_ID?.trim() : undefined;
    rt = new Runtime({ project, kind, store, ...(session && /^[\w.-]{1,128}$/.test(session) ? { sessionId: session } : {}) });
    const socket = controlSocketFor(rt.instance);
    ctl = new ControlServer(socket);
    const r = rt;
    attachControl(r, ctl);
    if (kind === "claude-code" && !channel) {
      hook = new HookWaker(r);
      hook.install(ctl);
      r.waker = hook;
    }
    // Channel mode wakes through the channel: the plugin's waiter hook has nothing to wait for and ends at once.
    if (channel) ctl.on("/wait", () => ({ end: true, reason: "channel" }));
    try {
      await ctl.listen();
    } catch (e) {
      log("warn", "control socket unavailable; hooks cannot reach this session", { err: (e as Error).message });
      ctl = null;
    }
    r.start(ctl ? socket : "", "mcp");
    // Codex without the launcher (with it, this process only proxies and the app-server waker wakes):
    // a notice through `codex queue`, once the thread id is known.
    if (kind === "codex") {
      const q = new CodexQueueWaker(r);
      queue = q;
      r.waker = q;
      r.threadSink = (id) => q.setThread(id, "agent");
      q.load();
    }
    if (channel) r.waker = new ChannelWaker((method, params) => write({ method, params }), r);
    try {
      if (directIDEs(r)) await connectIDEs(r);
    } catch (e) {
      log("warn", "Local IDE team unavailable; retry on demand", {err:(e as Error).message});
    }
    await r.settle(4000);
  }

  const proxy = launcher ? launcher.socket : null;
  const shutdown = (): void => {
    hook?.close();
    ctl?.close();
    rt?.stop();
    if (!rt) store.close();
    process.exit(0);
  };

  const rl = createInterface({ input: o.input ?? process.stdin });
  rl.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  // The client died without closing stdin: do not linger as an orphan.
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch {
      shutdown();
    }
  }, 5000).unref();

  rl.on("line", (line) => {
    let m: Json;
    try {
      m = JSON.parse(line) as Json;
    } catch {
      return;
    }
    void handle(m).catch((e) => {
      if (m.id !== undefined) write({ id: m.id, error: { code: -32603, message: (e as Error).message } });
    });
  });

  async function handle(m: Json): Promise<void> {
    const id = m.id;
    const params = (m.params as Json) ?? {};
    switch (m.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const text = hidden ?? (proxy ? (await call<{ text: string }>(proxy, "/instructions")).text : instructions(rt as Runtime));
        return write({
          id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            serverInfo: { name: LOCAL_SERVER_NAME, version: SERVER_VERSION },
            // The channel permission relay ("claude/channel/permission") is never declared:
            // a peer can never answer a tool approval.
            capabilities: { tools: {}, resources: {}, ...(channel ? { experimental: { "claude/channel": {} } } : {}) },
            instructions: text,
          },
        });
      }
      case "notifications/initialized":
        if (rt) void rt.pumpWake();
        return;
      case "ping":
        return write({ id, result: {} });
      case "tools/list":
        return write({ id, result: { tools: toolDefinitions() } });
      case "tools/call": {
        const name = String(params.name ?? "");
        const args = (params.arguments as Json) ?? {};
        // A Codex client names its thread in each call's `_meta`.
        queue?.observe(params._meta);
        if (hidden) {
          // The public network needs no team; everything else needs a session the person sees.
          if (HOSTED_NAMES.has(name)) return write({ id, result: await callHosted(name, args) });
          return write({ id, result: { content: [{ type: "text", text: JSON.stringify({ error: { code: "NO_WINDOW", message: hidden } }) }], isError: true } });
        }
        const result = proxy ? await call(proxy, "/tool", { name, arguments: args }, 60_000) : await runLocalTool(rt as Runtime, name, args);
        queue?.persist();
        return write({ id, result });
      }
      case "resources/list":
        return write({ id, result: { resources: [{ uri: "meshkore://roster", name: "MeshKore team roster", mimeType: "text/plain" }] } });
      case "resources/read": {
        if (params.uri !== "meshkore://roster") return write({ id, error: { code: -32602, message: "unknown resource" } });
        const text = hidden ?? (proxy ? (await call<{ text: string }>(proxy, "/instructions")).text : instructions(rt as Runtime));
        return write({ id, result: { contents: [{ uri: "meshkore://roster", mimeType: "text/plain", text }] } });
      }
      default:
        if (id !== undefined) write({ id, error: { code: -32601, message: `Method not found: ${String(m.method)}` } });
    }
  }
}

/** Which runtime speaks for the session whose hook is running: nearest common ancestor wins. */
export function runtimeForHook(store: Store, sessionId: string, cwd?: string): RuntimeRow | undefined {
  const candidates = store.liveRuntimes().filter((r) => r.kind === "claude-code" && r.socket);
  const dir = cwd ? projectDir(cwd) : undefined;
  // Stop may report a shell subdirectory. Only an existing binding can widen the match.
  const bound = sessionId ? candidates.filter((r) => r.session_id === sessionId) : [];
  if (bound.length) {
    if (bound.length !== 1) return undefined;
    const runtime = bound[0]!;
    if (!dir) return runtime;
    const path = relative(runtime.project, dir);
    return path === ".." || path.startsWith(".." + sep) || isAbsolute(path) ? undefined : runtime;
  }
  const live = candidates.filter((r) => !dir || r.project === dir);
  const mine = ancestors(process.pid, 10);
  for (const pid of mine) {
    const hits = live.filter((r) => (JSON.parse(r.ancestors) as number[]).includes(pid));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      return undefined;
    }
  }
  return undefined;
}
