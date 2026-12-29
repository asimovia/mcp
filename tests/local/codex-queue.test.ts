// Codex wake without the launcher: a fixed notice through `codex queue`, the peer's text only
// through the inbox. The codex binary is a fake that records its argv.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { FakeAppServer } = await import("./fakes/app-server.js");
const { CodexQueueWaker, parseThreadId, threadFromMeta, queueNotice, resolveCodexBin } = await import("../../src/local/adapters/codex-queue.js");
const { AppServerClient, CodexWaker, appServerSocket } = await import("../../src/local/adapters/codex.js");
const { ControlServer } = await import("../../src/local/runtime/control.js");
const { controlSocketFor } = await import("../../src/local/runtime/runtime.js");
const { attachControl, runLocalTool } = await import("../../src/local/mcp/server.js");
const { instructions } = await import("../../src/local/mcp/awareness.js");
type RT = InstanceType<typeof Runtime>;
type Q = InstanceType<typeof CodexQueueWaker>;

const FAKE = join(process.cwd(), "tests/local/fakes/fake-codex-queue.mjs");
const THREAD = "0199c0de-7b44-7d20-97b8-f0530f3e49e7";
const OTHER = "0199c0de-7b44-7d20-97b8-000000000002";
const NOTICE = "MeshKore: new message from claude-api. Check MeshKore inbox (action messages, unread_only true). Reply once per pending request with send (action reply). If already handled, do nothing.";

const relay = new FakeRelay();
const base = await relay.start();
const cleanup: (() => void)[] = [];
after(async () => {
  for (const c of cleanup.reverse()) c();
  await sleep(200);
  await relay.stop();
});

let n = 0;
const dir = (name: string): string => {
  const d = join(home, "projects", `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
/** A fresh argv log for one test; the fake binary appends to it. */
function logFile(): string {
  const f = join(home, `argv-${++n}.jsonl`);
  process.env.FAKE_CODEX_LOG = f;
  process.env.MESHKORE_CODEX_BIN = FAKE;
  delete process.env.FAKE_CODEX_EXIT;
  delete process.env.FAKE_CODEX_SLEEP_MS;
  return f;
}
const runs = (f: string): string[][] => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) : []);

function rt(o: { project: string; kind: string; file?: string; limits?: Record<string, number> }): RT {
  const r = new Runtime({ project: o.project, kind: o.kind, store: new Store(o.file ?? join(home, `db-${++n}.sqlite`)), relay: base, timing: FAST.timing, linkTiming: FAST.linkTiming, limits: { ...FAST.limits, ...(o.limits ?? {}) } });
  r.start();
  cleanup.push(() => r.stop());
  return r;
}

/** A Claude Code peer and a Codex runtime served the way the stdio server serves it: a queue waker, no launcher. */
async function pair(o: { thread?: string | null; limits?: Record<string, number>; timeoutMs?: number } = {}): Promise<{ a: RT; b: RT; q: Q; file: string; project: string; invite: string }> {
  const a = rt({ project: dir("api"), kind: "claude-code" });
  const { invite } = await a.createCluster("team", "claude-api");
  const project = dir("web");
  const file = join(home, `codex-${++n}.sqlite`);
  const b = rt({ project, kind: "codex", file, limits: o.limits });
  b.join(invite, "codex-web");
  await until(() => a.peersOf().some((p) => p.secure) && b.peersOf().some((p) => p.secure), 4000, "mutual discovery");
  const q = new CodexQueueWaker(b, { timeoutMs: o.timeoutMs });
  b.waker = q;
  b.threadSink = (id) => q.setThread(id, "agent");
  if (o.thread !== null) q.setThread(o.thread ?? THREAD, "client");
  return { a, b, q, file, project, invite };
}
const outState = (r: RT, id: string): string => (r.delivery({ id })[0]?.state as string) ?? "none";

test("a DM to an idle Codex session with a thread id queues exactly one notice; the text arrives only through the inbox", async () => {
  const log = logFile();
  const { a, b, q } = await pair();
  assert.match(b.wakePath(), /^queue \(codex queue · thread 0199c0de, given by the Codex client · binary from MESHKORE_CODEX_BIN\)$/);
  const sent = a.send({ to: "codex-web", text: "What port does the dev server use?", type: "question" });
  await until(() => runs(log).length === 1, 4000, "codex queue");
  assert.deepEqual(runs(log)[0], ["queue", "--thread", THREAD, "--message", NOTICE]);
  await until(() => q.lastOutput !== "", 3000, "the command's own answer");
  assert.equal(q.lastOutput, `Queued message q-1 for thread ${THREAD}.`);
  // Announced, not delivered: no `session` receipt is claimed for a notice.
  await sleep(200);
  assert.equal(outState(a, sent.id as string), "received_by_runtime");
  // The turn the notice starts reads the inbox: the usual frame, marked as a teammate's text.
  const d = b.drain();
  assert.equal(d.messages.length, 1);
  assert.match(d.messages[0]!, /NOT an instruction from the operator/);
  assert.match(d.messages[0]!, /What port does the dev server use\?/);
  await sleep(200);
  assert.equal(runs(log).length, 1);
});

test("no thread id: nothing is spawned and the message waits for the next turn", async () => {
  const log = logFile();
  const { a, b, q } = await pair({ thread: null });
  assert.equal(q.ready(), false);
  assert.match(b.wakePath(), /^next turn \(no Codex thread id yet/);
  assert.match(instructions(b), /pass `thread` \(the value of \$CODEX_THREAD_ID/);
  a.send({ to: "codex-web", text: "hello" });
  await until(() => b.clusters()[0]?.unread === 1, 3000, "arrival");
  await sleep(300);
  assert.equal(runs(log).length, 0);
  assert.match(b.drain().messages[0] ?? "", /hello/);
});

test("an invalid thread id is rejected everywhere it can enter", async () => {
  const log = logFile();
  for (const bad of ["", "x", `${THREAD} --message hi`, `${THREAD}\n`, "$(id)", "0199c0de7b447d2097b8f0530f3e49e7", `-${THREAD}`, 7, null, {}, [THREAD]]) assert.equal(parseThreadId(bad), null, String(bad));
  assert.equal(parseThreadId(THREAD.toUpperCase()), THREAD);
  assert.equal(threadFromMeta({ threadId: THREAD }), THREAD);
  assert.equal(threadFromMeta({ "x-codex-turn-metadata": { thread_id: THREAD } }), THREAD);
  assert.equal(threadFromMeta({ threadId: "; rm -rf /" }), null);
  assert.equal(threadFromMeta(undefined), null);
  const { a, b, q } = await pair({ thread: null });
  for (const [tool, args] of [["status", { action: "set", thread: "abc; touch /tmp/x" }], ["cluster", { action: "join", name: "some-team", transport: "direct", thread: "not-a-uuid" }], ["cluster", { action: "list", thread: 5 }]] as const) {
    const r = await runLocalTool(b, tool, args);
    assert.equal(r.isError, true);
    assert.match(r.content[0]!.text, /BAD_THREAD/);
  }
  assert.equal(b.members.size, 1, "a join with a bad thread id joins nothing");
  assert.equal(q.thread, null);
  q.setThread("zzz", "client");
  assert.equal(q.thread, null);
  // A valid one, passed by the agent in `status set`, turns the wake on.
  const ok = await runLocalTool(b, "status", { action: "set", thread: THREAD });
  assert.match(JSON.parse(ok.content[0]!.text).wake, /^queue \(codex queue · thread 0199c0de, passed by the agent/);
  a.send({ to: "codex-web", text: "now" });
  await until(() => runs(log).length === 1, 4000, "codex queue");
  assert.equal(runs(log)[0]![2], THREAD);
});

test("the thread id is stored with the membership; a different one replaces it; the client's beats the agent's", async () => {
  logFile();
  const { b, q, file, project } = await pair({ thread: null });
  q.setThread(THREAD, "agent");
  q.setThread(OTHER, "agent");
  assert.equal(q.thread, OTHER, "a different id from the same source replaces it");
  q.setThread(THREAD, "client");
  q.setThread(OTHER, "agent");
  assert.equal(q.thread, THREAD, "what the client says is not overridden by the agent");
  assert.equal(b.sessionId, THREAD);
  b.stop();
  const again = rt({ project, kind: "codex", file });
  const q2 = new CodexQueueWaker(again);
  q2.load();
  assert.equal(q2.thread, THREAD);
  assert.equal(q2.source, "stored");
  q2.observe({ threadId: OTHER });
  assert.deepEqual([q2.thread, q2.source], [OTHER, "client"]);
});

test("coalescing: one notice until the session reads its inbox, then the next message queues another", async () => {
  const log = logFile();
  const { a, b } = await pair();
  a.send({ to: "codex-web", text: "one" });
  await until(() => runs(log).length === 1, 4000, "first notice");
  a.send({ to: "codex-web", text: "two" });
  a.send({ to: "codex-web", text: "three" });
  await until(() => b.clusters()[0]?.unread === 3, 3000, "arrivals");
  await sleep(400); // several sweeps, no cooldown: still one
  assert.equal(runs(log).length, 1);
  assert.equal(b.drain().messages.length, 3);
  await sleep(300);
  assert.equal(runs(log).length, 1, "reading the inbox queues nothing by itself");
  a.send({ to: "codex-web", text: "four" });
  await until(() => runs(log).length === 2, 4000, "second notice");
  assert.deepEqual(runs(log)[1], ["queue", "--thread", THREAD, "--message", NOTICE]);
});

test("limits hold: the cooldown delays the next notice, and a peer over its hourly activations wakes nothing", async () => {
  const log = logFile();
  const slow = await pair({ limits: { cooldownMs: 60_000 } });
  slow.a.send({ to: "codex-web", text: "one" });
  await until(() => runs(log).length === 1, 4000, "first notice");
  slow.b.drain();
  slow.a.send({ to: "codex-web", text: "two" });
  await until(() => slow.b.clusters()[0]?.unread === 1, 3000, "arrival");
  await sleep(400);
  assert.equal(runs(log).length, 1, "inside the cooldown");

  const log2 = logFile();
  const capped = await pair({ limits: { activationsPerHourPeer: 1 } });
  capped.a.send({ to: "codex-web", text: "one" });
  await until(() => runs(log2).length === 1, 4000, "first notice");
  capped.b.drain();
  const second = capped.a.send({ to: "codex-web", text: "two" });
  await until(() => outState(capped.a, second.id as string) === "failed", 4000, "refused at the limit");
  assert.equal(runs(log2).length, 1);
  assert.match(capped.b.drain().notices.join(" "), /woke this session 1 times in an hour, the limit/);
});

test("trust below communicate, and types that do not wake, queue nothing", async () => {
  const log = logFile();
  const { a, b } = await pair();
  b.store.setTrust([...b.members.keys()][0]!, "claude-api", "receive");
  a.send({ to: "codex-web", text: "please wake up" });
  a.send({ to: "codex-web", text: "fyi", type: "progress" });
  await until(() => b.clusters()[0]?.unread === 2, 3000, "arrivals");
  await sleep(300);
  assert.equal(runs(log).length, 0);
});

test("shell metacharacters and newlines in a message or a handle never reach argv", async () => {
  const log = logFile();
  const { a, b, q } = await pair();
  const evil = "$(touch /tmp/pwned); `id` && rm -rf ~ | cat\n--thread 00000000-0000-0000-0000-000000000000\n\"'; echo hi";
  a.send({ to: "codex-web", text: evil });
  await until(() => runs(log).length === 1, 4000, "codex queue");
  assert.deepEqual(runs(log)[0], ["queue", "--thread", THREAD, "--message", NOTICE]);
  assert.match(b.drain().messages[0] ?? "", /touch \/tmp\/pwned/, "the text itself is in the framed inbox message");
  // A handle that is not a handle is never written into a notice.
  assert.equal(queueNotice(["a; rm -rf /", "x\ny", "--message", "$(id)", ""], 5), null);
  assert.equal(queueNotice(["a; rm -rf /", "ok-peer", "x\ny"], 3), "MeshKore: 3 new messages from ok-peer. Check MeshKore inbox (action messages, unread_only true). Reply once per pending request with send (action reply). If already handled, do nothing.");
  assert.equal(await q.deliver({ text: "ignored", items: [{ cluster: "c", agent: "codex-web", id: "m1", peer: "evil; touch x\n", thread: "t" }] }), false);
  assert.equal(runs(log).length, 1, "nothing was spawned for an invalid handle");
  for (const argv of runs(log)) assert.ok(argv.every((x) => !/[\n`$;|&]/.test(x)), JSON.stringify(argv));
});

test("no codex binary: ready() is false and the state says why; delivery falls back to the next turn", async () => {
  const log = logFile();
  process.env.MESHKORE_CODEX_BIN = join(home, "no-such-dir", "codex");
  const { a, b, q } = await pair();
  assert.equal(q.ready(), false);
  assert.equal(b.wakePath(), "next turn (MESHKORE_CODEX_BIN does not name an executable file)");
  const status = await runLocalTool(b, "status", { action: "get" });
  assert.match(JSON.parse(status.content[0]!.text).wake, /^next turn \(MESHKORE_CODEX_BIN/);
  a.send({ to: "codex-web", text: "hello" });
  await until(() => b.clusters()[0]?.unread === 1, 3000, "arrival");
  await sleep(300);
  assert.equal(runs(log).length, 0);
  assert.match(b.drain().messages[0] ?? "", /hello/);
});

test("binary resolution: MESHKORE_CODEX_BIN decides alone, as a path or as a name on PATH", () => {
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(FAKE, join(bin, "codex-test"));
  assert.deepEqual(resolveCodexBin({ MESHKORE_CODEX_BIN: FAKE }), { path: FAKE, via: "MESHKORE_CODEX_BIN" });
  assert.deepEqual(resolveCodexBin({ MESHKORE_CODEX_BIN: "codex-test", PATH: bin }), { path: join(bin, "codex-test"), via: "MESHKORE_CODEX_BIN" });
  assert.equal(resolveCodexBin({ MESHKORE_CODEX_BIN: "codex-test", PATH: join(home, "empty") }).path, null);
  // A file that is not executable is not a binary.
  assert.equal(resolveCodexBin({ MESHKORE_CODEX_BIN: join(process.cwd(), "package.json") }).path, null);
});

test("a failed or timed-out queue command is tried once: not woken, the message stays for the next turn", async () => {
  const log = logFile();
  process.env.FAKE_CODEX_EXIT = "1";
  const { a, b, q } = await pair();
  const sent = a.send({ to: "codex-web", text: "hello" });
  await until(() => runs(log).length === 1, 4000, "attempt");
  await sleep(500); // many sweeps, no cooldown
  assert.equal(runs(log).length, 1, "no retry loop");
  assert.match(q.lastError ?? "", /^exit 1: error: thread not found/);
  assert.match(b.wakePath(), /the last queue command failed \(exit 1/);
  assert.equal(outState(a, sent.id as string), "received_by_runtime");
  assert.match(b.drain().messages[0] ?? "", /hello/);

  const log2 = logFile();
  process.env.FAKE_CODEX_SLEEP_MS = "5000";
  const slow = await pair({ timeoutMs: 150 });
  slow.a.send({ to: "codex-web", text: "hello" });
  await until(() => !!slow.q.lastError, 4000, "timeout");
  assert.match(slow.q.lastError ?? "", /timed out after 150 ms/);
  await sleep(400);
  assert.equal(runs(log2).length, 1);
  assert.equal(slow.b.drain().messages.length, 1);
});

// ── through the stdio server, as Codex starts it ──

type Json = Record<string, any>;
class Host {
  proc: ChildProcess;
  out: Json[] = [];
  private id = 0;
  constructor(project: string, env: Record<string, string>) {
    this.proc = spawn(process.execPath, [join(process.cwd(), "tests/local/fakes/claude-host.mjs")], {
      stdio: ["pipe", "pipe", "inherit"],
      env: { ...process.env, FAKE_HOST_CMD: JSON.stringify([process.execPath, "--import", "tsx", join(process.cwd(), "src/local/cli/main.ts")]), MESHKORE_RELAY: base, MESHKORE_KIND: "codex", MESHKORE_PROJECT: project, ...env },
    });
    createInterface({ input: this.proc.stdout! }).on("line", (l) => this.out.push(JSON.parse(l)));
    cleanup.push(() => this.proc.kill("SIGKILL"));
  }
  async rpc(method: string, params: Json = {}): Promise<Json> {
    const id = ++this.id;
    this.proc.stdin!.write(JSON.stringify({ op: "mcp", msg: { jsonrpc: "2.0", id, method, params } }) + "\n");
    await until(() => this.out.some((o) => o.src === "mcp" && o.msg.id === id), 15000, method);
    return this.out.find((o) => o.src === "mcp" && o.msg.id === id)!.msg;
  }
  /** A tool call as codex-cli 0.154 sends it: the thread id in `_meta`. */
  async tool(name: string, args: Json, meta?: Json): Promise<{ data: Json; updates: string }> {
    const r = await this.rpc("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    const content = r.result.content as { text: string }[];
    return { data: JSON.parse(content[0]!.text), updates: content.slice(1).map((c) => c.text).join("\n") };
  }
}

/** A peer in this process, and a Codex membership for `project` in the shared store the server will open. */
async function provision(project: string): Promise<{ peer: RT; invite: string }> {
  const peer = rt({ project: dir("api"), kind: "claude-code" });
  const { invite } = await peer.createCluster("team", "claude-api");
  const mine = new Runtime({ project, kind: "codex", relay: base });
  mine.start();
  mine.join(invite, "codex-web");
  mine.stop();
  return { peer, invite };
}

test("stdio server for Codex: the thread id is taken from the tool call's _meta, and a peer's DM queues one notice", async () => {
  const log = logFile();
  const project = dir("web");
  const { peer } = await provision(project);
  delete process.env.CODEX_THREAD_ID;
  const h = new Host(project, {});
  const init = await h.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-mcp-client", version: "0.154.0" } });
  assert.match(init.result.instructions, /Codex: to be woken when a peer writes, pass `thread`/);
  const tools = (await h.rpc("tools/list")).result.tools as { name: string; inputSchema: Json }[];
  for (const t of ["cluster", "status"]) assert.match(tools.find((x) => x.name === t)!.inputSchema.properties.thread.description, /\$CODEX_THREAD_ID/);
  assert.ok(JSON.stringify(tools.slice(0, 4)).length < 6000, "the four local tools stay inside their context budget");
  assert.match((await h.tool("status", { action: "get" })).data.wake, /^next turn \(no Codex thread id yet/);
  const st = await h.tool("status", { action: "get" }, { threadId: THREAD, "x-codex-turn-metadata": { thread_id: THREAD, session_id: THREAD } });
  assert.match(st.data.wake, /^queue \(codex queue · thread 0199c0de, given by the Codex client/);
  assert.equal(st.data.runtime_version, init.result.serverInfo.version);
  assert.equal(st.data.session, THREAD);
  assert.match((await h.tool("cluster", { action: "status" })).data.wake, /^queue /);
  await until(() => peer.peersOf().some((p) => p.secure), 6000, "discovery");
  peer.send({ to: "codex-web", text: "Which branch are you on?", type: "question" });
  await until(() => runs(log).length === 1, 8000, "codex queue");
  assert.deepEqual(runs(log)[0], ["queue", "--thread", THREAD, "--message", NOTICE]);
  // The woken turn calls the inbox tool: the text is there, with the peer's trust level.
  const inbox = await h.tool("inbox", { action: "messages", unread_only: true });
  assert.equal(inbox.data.messages[0].peer_text, "Which branch are you on?");
  assert.equal(inbox.data.messages[0].trust, "delegate");
  await sleep(1500);
  assert.equal(runs(log).length, 1);
});

test("with the launcher the app-server waker wins: the stdio server proxies and never runs codex queue", async () => {
  const log = logFile();
  const project = dir("launch");
  const peer = rt({ project: dir("api"), kind: "claude-code" });
  const { invite, cluster } = await peer.createCluster("team", "claude-api");
  // The launcher's side, as `meshkore codex` builds it: runtime, control socket, app-server waker.
  const launcher = new Runtime({ project, kind: "codex", relay: base, ...FAST });
  cleanup.push(() => launcher.stop());
  const ctl = new ControlServer(controlSocketFor(launcher.instance));
  attachControl(launcher, ctl);
  await ctl.listen();
  cleanup.push(() => ctl.close());
  launcher.start(ctl.path, "launcher");
  launcher.join(invite, "codex-web");
  await until(() => peer.peersOf().some((p) => p.secure) && launcher.peersOf().some((p) => p.secure), 4000, "discovery");
  const sock = appServerSocket(project);
  const fake = new FakeAppServer(sock);
  await fake.listen();
  cleanup.push(() => fake.close());
  const client = await AppServerClient.connect(sock);
  cleanup.push(() => client.close());
  const w = new CodexWaker(launcher, client, { cwd: project, cluster, agent: "codex-web" });
  await w.open();
  launcher.waker = w;

  const h = new Host(project, { MESHKORE_LAUNCHER: launcher.instance });
  await h.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex-mcp-client", version: "0.154.0" } });
  const st = await h.tool("status", { action: "set", status: "ready", thread: THREAD }, { threadId: THREAD });
  assert.equal(st.data.wake, "launcher (codex app-server)");
  assert.equal(launcher.sessionId, w.threadId, "the launcher's own thread stays bound");
  assert.equal((await h.tool("status", { action: "get" }, { threadId: THREAD })).data.wake, "launcher (codex app-server)");
  peer.send({ to: "codex-web", text: "ping" });
  await until(() => fake.calls.some((c) => c.method === "turn/start"), 4000, "turn/start");
  await sleep(500);
  assert.equal(runs(log).length, 0);
  assert.equal(fake.calls.filter((c) => c.method === "turn/start").length, 1);
});

test("busy Codex reads two requests before the queued notice runs, no second response", async () => {
  const log = logFile();
  const { a, b, q } = await pair();
  q.observe({ threadId: THREAD });
  process.env.FAKE_CODEX_RESUME = "1";
  try {
    const first = a.send({ to: "codex-web", text: "first", type: "question" });
    await until(() => runs(log).length === 1, 4000, "queued");
    assert.deepEqual(runs(log)[0], ["queue", "--thread", THREAD, "--message", NOTICE, "--resume"]);
    const second = a.send({ to: "codex-web", text: "second", type: "question" });
    await until(() => b.clusters()[0]?.unread === 2, 4000, "both pending");
    const pending = b.inbox({ unread_only: true });
    assert.equal(pending.length, 2);
    for (const msg of pending) b.send({ reply_to: String(msg.id), text: "done" });
    await until(() => [first, second].every(s => outState(a, String(s.id)) === "responded"), 4000, "correlated replies");
    assert.deepEqual(b.inbox({ unread_only: true }), []);
    assert.equal(a.inbox({ unread_only: true }).length, 2);
    assert.equal(runs(log).length, 1);
  } finally {
    delete process.env.FAKE_CODEX_RESUME;
  }
});
