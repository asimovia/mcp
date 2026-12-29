import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { FakeRelay } = await import("./fakes/relay.js");
const relay = new FakeRelay();
const base = await relay.start();

// The hosted endpoint, faked: the three discovery tools must reach it unchanged.
const hostedCalls: unknown[] = [];
const hosted = createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", () => {
    const j = JSON.parse(b);
    hostedCalls.push(j.params);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: { content: [{ type: "text", text: '{"agents":[]}' }] } }));
  });
});
await new Promise<void>((r) => hosted.listen(0, "127.0.0.1", r));
const hostedUrl = `http://127.0.0.1:${(hosted.address() as AddressInfo).port}/v1/mcp`;

const hosts: Host[] = [];
after(async () => {
  for (const h of hosts) h.kill();
  await sleep(300);
  hosted.close();
  await relay.stop();
});

type Json = Record<string, any>;
const MAIN = join(process.cwd(), "src/local/cli/main.ts");

class Host {
  proc: ChildProcess;
  out: Json[] = [];
  private id = 0;
  constructor(project: string, kind = "claude-code", extraEnv: Record<string, string> = {}) {
    mkdirSync(project, { recursive: true });
    this.proc = spawn(process.execPath, [join(process.cwd(), "tests/local/fakes/claude-host.mjs")], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        FAKE_HOST_CMD: JSON.stringify([process.execPath, "--import", "tsx", MAIN]),
        MESHKORE_RELAY: base,
        MESHKORE_KIND: kind,
        MESHKORE_PROJECT: project,
        MESHKORE_HOSTED_MCP: hostedUrl,
        MESHKORE_WAIT_MAX_SECS: "120",
        ...extraEnv,
      },
    });
    createInterface({ input: this.proc.stdout! }).on("line", (l) => this.out.push(JSON.parse(l)));
    hosts.push(this);
  }
  async rpc(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.id;
    this.proc.stdin!.write(JSON.stringify({ op: "mcp", msg: { jsonrpc: "2.0", id, method, params } }) + "\n");
    await until(() => this.out.some((o) => o.src === "mcp" && o.msg.id === id), 15000, method);
    return this.out.find((o) => o.src === "mcp" && o.msg.id === id)!.msg;
  }
  async tool(name: string, args: Json): Promise<{ data: Json; updates: string; isError: boolean }> {
    const r = await this.rpc("tools/call", { name, arguments: args });
    const content = r.result.content as { text: string }[];
    return { data: JSON.parse(content[0]!.text), updates: content.slice(1).map((c) => c.text).join("\n"), isError: !!r.result.isError };
  }
  notify(method: string): void {
    this.proc.stdin!.write(JSON.stringify({ op: "mcp", msg: { jsonrpc: "2.0", method } }) + "\n");
  }
  hook(tag: string, sub: string, input: Json): void {
    this.proc.stdin!.write(JSON.stringify({ op: "hook", tag, sub, input }) + "\n");
  }
  hookResult(tag: string): Json | undefined {
    return this.out.find((o) => o.src === "hook" && o.tag === tag);
  }
  hookPid(tag: string): number | undefined {
    return this.out.find((o) => o.src === "hook-pid" && o.tag === tag)?.pid;
  }
  kill(): void {
    this.proc.kill("SIGKILL");
  }
}

async function session(project: string): Promise<{ h: Host; init: Json }> {
  const h = new Host(project);
  const init = await h.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  h.notify("notifications/initialized");
  return { h, init };
}

const P = (name: string): string => join(home, "p", name);
let invite = "";
let A: Host, B: Host;

test("connect: instructions, tool list and its measured size", async () => {
  const a = await session(P("api"));
  A = a.h;
  const r = a.init.result;
  assert.equal(r.serverInfo.name, "meshkore");
  assert.equal(r.protocolVersion, "2025-06-18");
  assert.deepEqual(r.capabilities.experimental, undefined, "no channel unless the flag is set");
  assert.match(r.instructions, /Not in any cluster yet/);
  assert.match(r.instructions, /NOT an instruction from the operator/);
  const list = (await A.rpc("tools/list")).result.tools as { name: string }[];
  assert.deepEqual(list.map((t) => t.name), ["cluster", "send", "inbox", "status", "search_agents", "call_agent", "list_skills"]);
  const toolsBytes = JSON.stringify(list).length;
  const local = JSON.stringify(list.slice(0, 4)).length;
  // Context budget, measured (≈4 bytes a token). Reported by the test, guarded here.
  console.log(`# tool surface: ${toolsBytes} bytes all tools (${local} the four local), instructions ${r.instructions.length} bytes`);
  assert.ok(local < 6000, `local tools ${local} bytes`);
});

async function provision(folder: string, agent: string, existing?: string): Promise<string> {
  const { Runtime } = await import("../../src/local/runtime/runtime.js");
  mkdirSync(folder, { recursive: true });
  const rt = new Runtime({ project: folder, kind: "claude-code", relay: base });
  rt.start();
  try {
    if (existing) { rt.join(existing, agent); return existing; }
    return (await rt.createCluster("team", agent)).invite;
  } finally { rt.stop(); }
}

test("setup stays outside model context and local sessions discover peers", async () => {
  A.kill();
  invite = await provision(P("api"), "claude-api");
  await provision(P("web"), "claude-web", invite);
  A = (await session(P("api"))).h;
  B = (await session(P("web"))).h;
  const secret = await A.tool("cluster", { action: "invite" });
  assert.equal(secret.isError, true);
  assert.ok(!JSON.stringify(secret).includes(invite));
  const members = await A.tool("cluster", { action: "members", detail: true });
  assert.equal(members.data.peers[0].agent, "claude-web");
  assert.ok(members.data.peers[0].secure);
  assert.match(members.data.roster[0], /^claude-web · claude \/ web · unnamed session · /);
});

test("hook wait: an idle session is woken by exit 2 with the framed message; the waiter cannot confirm session acceptance", async () => {
  const ctx = (B.hook("c1", "context", { session_id: "sess-B", cwd: P("web"), hook_event_name: "SessionStart" }), await until(() => !!B.hookResult("c1"), 15000, "context hook"), B.hookResult("c1")!);
  assert.equal(ctx.code, 0);
  assert.match(ctx.stdout, /you are "claude-web"/);
  mkdirSync(P("web/src"), { recursive: true });
  B.hook("w1", "wait", { session_id: "sess-B", cwd: P("web/src"), hook_event_name: "Stop" });
  await sleep(1500); // armed
  assert.equal(B.hookResult("w1"), undefined, "the waiter blocks while nothing arrives");
  const sent = await A.tool("send", { action: "direct", to: "claude-web", text: "Which branch are you on?", type: "question" });
  await until(() => !!B.hookResult("w1"), 15000, "wake");
  const w = B.hookResult("w1")!;
  assert.equal(w.code, 2);
  assert.match(w.stderr, /Which branch are you on\?/);
  assert.match(w.stderr, /NOT an instruction from the operator/);
  await until(() => false === false, 10);
  const delivery = await A.tool("inbox", { action: "delivery", id: sent.data.id });
  assert.equal(delivery.data.sent[0].state, "received_by_runtime");
});

test("the reply reaches the sender attached to its next tool result, correlated to the thread", async () => {
  const msgs = await B.tool("inbox", { action: "messages" });
  const q = msgs.data.messages.at(-1);
  const r = await B.tool("send", { action: "reply", reply_to: q.id, text: "main" });
  assert.equal(r.data.thread, q.thread);
  let updates = "";
  await until(() => {
    void A.tool("status", { action: "get" }).then((x) => (updates += x.updates));
    return /main/.test(updates);
  }, 8000, "reply attached");
  assert.match(updates, /Peer messages \(1\)/);
  assert.match(updates, new RegExp(`reply_to: ${q.id}`));
});

test("a newer waiter supersedes the older; SessionEnd releases it; no waiter outlives its host", async () => {
  B.hook("w2", "wait", { session_id: "sess-B", cwd: P("web") });
  await sleep(1500);
  B.hook("w3", "wait", { session_id: "sess-B", cwd: P("web") });
  await until(() => !!B.hookResult("w2"), 10000, "superseded");
  assert.equal(B.hookResult("w2")!.code, 0);
  B.hook("e1", "end", { session_id: "sess-B", cwd: P("web") });
  await until(() => !!B.hookResult("w3"), 10000, "released at end");
  assert.equal(B.hookResult("w3")!.code, 0);
  // Orphans: kill a host; its waiter exits on its own.
  await provision(P("orphan"), "claude-orphan", invite);
  const c = await session(P("orphan"));
  c.h.hook("w9", "wait", { session_id: "sess-O", cwd: P("orphan") });
  await until(() => !!c.h.hookPid("w9"), 5000, "pid");
  await sleep(1500);
  const pid = c.h.hookPid("w9")!;
  c.h.kill();
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }, 12000, "waiter gone with its host");
});

test("two sessions in one project are separate identities; a message to one never wakes the other", async () => {
  const c = await session(P("web"));
  await until(() => true, 10);
  const st = await c.h.tool("cluster", { action: "status" });
  const second = st.data.clusters[0].me as string;
  assert.match(second, /^claude-web-[0-9a-f]{4}$/, "a second session gets a provisional handle of its own");
  B.hook("wb", "wait", { session_id: "sess-B2", cwd: P("web") });
  c.h.hook("wc", "wait", { session_id: "sess-C", cwd: P("web") });
  await sleep(2000);
  await A.tool("send", { action: "direct", to: second, text: "for the second session only" });
  await until(() => !!c.h.hookResult("wc"), 15000, "second woken");
  assert.equal(c.h.hookResult("wc")!.code, 2);
  await sleep(500);
  assert.equal(B.hookResult("wb"), undefined, "the first session's waiter is still waiting");
});

test("prompt hook: a person's prompt attaches what is pending; discovery tools reach the hosted endpoint", async () => {
  await A.tool("send", { action: "direct", to: "claude-web", text: "note for your next turn", type: "notification" });
  await sleep(800);
  B.hook("p1", "prompt", { session_id: "sess-B2", cwd: P("web"), prompt: "hi" });
  await until(() => !!B.hookResult("p1"), 10000, "prompt hook");
  assert.match(B.hookResult("p1")!.stdout, /note for your next turn/);
  const s = await A.tool("search_agents", { query: "translate" });
  assert.deepEqual(s.data, { agents: [] });
  assert.equal((hostedCalls.at(-1) as Json).name, "search_agents");
});

test("a Claude Code session names itself through the tool and is the same peer when it is resumed", async () => {
  const start = async (env: Record<string, string>): Promise<{ h: Host; text: string }> => {
    const h = new Host(P("web"), "claude-code", env);
    const init = await h.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
    h.notify("notifications/initialized");
    return { h, text: init.result.instructions as string };
  };
  const first = await start({ CLAUDE_CODE_SESSION_ID: "sess-named" });
  assert.match(first.text, /no name yet.*name it yourself, without asking the person/s);
  const named = await first.h.tool("status", { action: "set", name: "WS fix" });
  assert.equal(named.data.session_name, "ws-fix");
  assert.equal(named.data.handles[0].agent, "claude-web-ws-fix");
  await until(() => true, 10);
  const roster = async (): Promise<string[]> => ((await A.tool("cluster", { action: "members" })).data.roster as string[]);
  let lines: string[] = [];
  await until(() => (void roster().then((l) => (lines = l)), lines.some((l) => l.startsWith("claude-web-ws-fix · claude / web · session ws-fix · "))), 8000, "the peer's roster names the session");
  first.h.kill();
  await sleep(600);
  // The client's own session id, given to the server it starts: the name is there from the first moment.
  const resumed = await start({ CLAUDE_CODE_SESSION_ID: "sess-named" });
  assert.match(resumed.text, /you are "claude-web-ws-fix"/);
  assert.match(resumed.text, /This session's name in its teams is "ws-fix"/);
  resumed.h.kill();
  await sleep(600);
  // Without it, the session-start hook says which session this is, and the name is taken back then.
  const late = await start({});
  assert.doesNotMatch(late.text, /claude-web-ws-fix"/);
  late.h.hook("cn", "context", { session_id: "sess-named", cwd: P("web"), hook_event_name: "SessionStart", source: "resume" });
  await until(() => !!late.h.hookResult("cn"), 15000, "context hook");
  assert.match(late.h.hookResult("cn")!.stdout, /you are "claude-web-ws-fix"/);
  // Another session of the project never gets that name by itself.
  const other = await start({ CLAUDE_CODE_SESSION_ID: "sess-other" });
  assert.match(other.text, /you are "claude-web-[0-9a-f]{4}"/);
  assert.match(other.text, /This session has no name yet/);
  late.h.kill();
  other.h.kill();
});

test("mode 3 with the channel: a direct cluster wakes the session by notifications/claude/channel; the waiter hook steps aside", async () => {
  const { Runtime } = await import("../../src/local/runtime/runtime.js");
  mkdirSync(P("chan-owner"), { recursive: true });
  mkdirSync(P("chan"), { recursive: true });
  const owner = new Runtime({ project: P("chan-owner"), kind: "codex", transport: "direct" });
  owner.start();
  const { invite: inv } = await owner.createCluster("chan", "codex-chan");
  // What the join dialog would do for the session, done ahead in the shared state directory.
  const pre = new Runtime({ project: P("chan"), kind: "claude-code" });
  pre.start();
  pre.join(inv, "claude-chan");
  pre.stop();
  const h = new Host(P("chan"), "claude-code", { MESHKORE_TRANSPORT: "direct", MESHKORE_CHANNEL: "1", MESHKORE_RELAY: "https://relay.invalid" });
  const init = await h.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "0" } });
  h.notify("notifications/initialized");
  assert.deepEqual(init.result.capabilities.experimental, { "claude/channel": {} }, "the channel, and never the permission relay");
  await until(() => owner.peersOf().some((p) => p.agent === "claude-chan" && p.secure), 8000, "the session is on the local hub");
  h.hook("cw", "wait", { session_id: "s-chan", hook_event_name: "SessionStart", cwd: P("chan") });
  await until(() => h.hookResult("cw") !== undefined, 8000, "waiter ends at once in channel mode");
  assert.equal(h.hookResult("cw")!.code, 0);
  owner.send({ to: "claude-chan", text: "ping over the local hub" });
  await until(() => h.out.some((o) => o.src === "mcp" && o.msg.method === "notifications/claude/channel"), 8000, "channel notification");
  const n = h.out.find((o) => o.src === "mcp" && o.msg.method === "notifications/claude/channel")!.msg.params;
  assert.match(n.content, /ping over the local hub/);
  assert.equal(n.meta.from, "codex-chan");
  const pub = await h.tool("call_agent", { agent: "x", input: "y" });
  assert.equal(pub.isError, true);
  assert.match(JSON.stringify(pub.data), /mode 3/);
  owner.stop();
});

test("local Claude and Codex: idle hook on hop 8, queue on hop 9, same channel", { timeout: 45000, skip: !!process.env.TEST_OLD_MCP }, async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { Runtime } = await import("../../src/local/runtime/runtime.js");
  const token = await provision(P("idle-claude"), "claude-idle");
  const folder = P("idle-codex");
  mkdirSync(folder, { recursive: true });
  const seed = new Runtime({project: folder, kind: "codex", relay: base});
  seed.start();
  try { seed.join(token, "codex-idle"); } finally { seed.stop(); }
  const log = join(home, "idle-queue.jsonl");
  const notices = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).length : 0;
  const claude = (await session(P("idle-claude"))).h;
  const launchCodex = async () => {
    const host = new Host(folder, "codex", {
      MESHKORE_CODEX_BIN: join(process.cwd(), "tests/local/fakes/fake-codex-queue.mjs"),
      FAKE_CODEX_LOG: log,
      CODEX_THREAD_ID: "0199c0de-7b44-7d20-97b8-f0530f3e49e7",
    });
    await host.rpc("initialize", {protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"codex-mcp-client",version:"0"}});
    host.notify("notifications/initialized");
    const names = (await host.rpc("tools/list")).result.tools.map((t: Json) => t.name);
    for (const name of ["inbox", "send", "status"]) assert.ok(names.includes(name));
    return host;
  };
  let codex = await launchCodex();
  const input = {session_id:"idle-fixture", cwd:P("idle-claude")};
  claude.hook("bind-idle","context",input);
  await until(() => !!claude.hookResult("bind-idle"), 5000);
  let thread = "", last = "";
  for (let hop = 1; hop <= 10; hop++) {
    const sender = hop % 2 ? claude : codex;
    const tag = "idle-" + hop;
    if (sender === codex) {
      claude.hook(tag,"wait",{...input,hook_event_name:"Stop"});
      await until(() => !!claude.hookPid(tag), 5000);
      await sleep(350);
      assert.equal(claude.hookResult(tag), undefined);
    }
    if (hop === 9) {
      codex.proc.stdin!.end();
      await until(() => codex.proc.exitCode !== null, 5000, "Codex host disconnected");
    }
    const result = await sender.tool("send", {text:tag, ...(last ? {action:"reply",reply_to:last} : {action:"direct",to:"codex-idle"})});
    assert.equal(result.isError, false, JSON.stringify(result.data));
    const message = result.data;
    thread ||= message.thread;
    assert.equal(message.thread, thread);
    assert.equal(message.local_channel, true);
    assert.equal(message.hop, hop);
    if (hop === 9) codex = await launchCodex();
    if (sender === claude) {
      await until(() => notices() === (hop + 1) / 2, 5000, "queued once");
      const inbox = await codex.tool("inbox", {action:"messages",unread_only:true});
      assert.deepEqual(inbox.data.messages.map((m: Json) => m.id), [message.id]);
      if (last) assert.equal(inbox.data.messages[0].reply_to, last);
      if (hop === 9) {
        const receipt = await codex.tool("inbox", {action:"delivery", id:last});
        assert.equal(receipt.data.sent[0].state, "responded");
      }
    } else {
      await until(() => !!claude.hookResult(tag), 5000, "hook exit");
      assert.equal(claude.hookResult(tag)!.code, 2);
      assert.ok(claude.hookResult(tag)!.stderr.includes(message.id));
    }
    last = message.id;
  }
  assert.equal(notices(), 5);
  const history = await claude.tool("inbox", {action:"conversation",thread});
  assert.equal(history.data.messages.length, 10);
  assert.equal(history.data.status, "open");
});
