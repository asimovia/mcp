// AC-49 · a session brings Codex into its team by itself: a managed Codex for the same project, in
// the same team only, under an enforced restricted profile, reported ready only when it can answer.
// The managed process is the real program; the codex binary is the fake app-server.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");
// The windowless worker is off in every shipped path; these tests exercise it directly.
(await import("../../src/local/mcp/linking.js")).windowless.allowed = true;
const { bringCodex, bringLimits, managedEnv, setBringCommand } = await import("../../src/local/adapters/codex-bring.js");
const { findOpenTeam } = await import("../../src/local/runtime/open-teams.js");
const { parseInvite } = await import("../../src/local/protocol/invite.js");
const { pidAlive, procStart } = await import("../../src/local/store/db.js");
const { instructions } = await import("../../src/local/mcp/awareness.js");
const { declineLinks, folderId, grantFor, linkFolder, unlinkFolder, readLinks, setMaxAgents } = await import("../../src/local/runtime/links.js");
const { CodexWaker, RpcError } = await import("../../src/local/adapters/codex.js");
const { LineLog, registerSecret } = await import("../../src/local/log.js");
const { setDialogHook } = await import("../../src/local/cli/dialog.js");
const { call } = await import("../../src/local/runtime/control.js");
type RT = InstanceType<typeof Runtime>;

const FAKE_CODEX = join(process.cwd(), "tests/local/fakes/fake-codex");
// The managed process runs in its project's folder: tsx is named by its location, not looked up from there.
const LAUNCHER = [process.execPath, "--import", import.meta.resolve("tsx"), join(process.cwd(), "tests/local/fakes/bring-launcher.mjs")];
const WORKERS = join(home, "workers.jsonl");
const SERVERS = join(home, "servers.jsonl");
const APPROVALS = join(home, "approvals.jsonl");
writeFileSync(join(home, "bring-record"), WORKERS);
/** How the fake Codex behaves from the next start on. */
const fake = (o: Record<string, unknown> = {}): void => writeFileSync(join(home, "fake-codex.json"), JSON.stringify({ record: SERVERS, ...o }));
fake();
process.env.MESHKORE_CODEX_BIN = FAKE_CODEX;
// Values a managed process must never receive.
process.env.OPENAI_API_KEY = "sk-canary-openai-0123456789";
process.env.ANTHROPIC_API_KEY = "sk-canary-anthropic-0123456789";
process.env.MY_SERVICE_TOKEN = "canary-token-0123456789";
setBringCommand(LAUNCHER);
// The first-connection question is answered ("not now"): these tests are about bringing Codex in.
declineLinks();
bringLimits.backoffMs = [0];
bringLimits.waitMs = 25_000;
// A brought agent looks at its registration and its grant this often (10 s outside tests).
bringLimits.checkMs = 300;
/** The person's one-time yes for a project no link covers, as the dialog path hands it to the start. */
const once = (r: RT) => ({ profile: "advise" as const, rev: "unlinked", folder: folderId(r.project)! });

interface Worker { pid: number; argv: string[]; stdinPipe: boolean; env: Record<string, string> }
interface Server { pid: number; argv: string[]; env: string[]; cwd: string | null }
const lines = <T,>(f: string): T[] => (existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
const workers = (): Worker[] => lines<Worker>(WORKERS);
const servers = (): Server[] => lines<Server>(SERVERS);
const configOf = (s: Server): string[] => s.argv.filter((_a, i) => s.argv[i - 1] === "-c");

const relay = new FakeRelay();
const base = await relay.start();
const live: RT[] = [];
after(async () => {
  setDialogHook(null);
  for (const w of workers()) {
    try {
      process.kill(w.pid, "SIGTERM");
    } catch {
      /* gone */
    }
  }
  for (const r of live) r.stop();
  await sleep(500);
  spawnSync("pkill", ["-f", basename(home)]);
  await relay.stop();
});

let n = 0;
const folder = (...parts: string[]): string => {
  const d = join(home, "projects", ...parts);
  mkdirSync(d, { recursive: true });
  return realpathSync(d);
};
/** A Claude Code session on this user's own store, the one a process it starts also opens. */
function session(project: string): RT {
  const r = new Runtime({ project, kind: "claude-code", relay: base, ...FAST });
  r.start();
  live.push(r);
  return r;
}
const fresh = (name: string): RT => session(folder(`${name}-${++n}`));
const tool = async (r: RT, args: Record<string, unknown>, name = "cluster"): Promise<{ data: any; text: string; isError: boolean }> => {
  const res = await runLocalTool(r, name, args);
  return { data: JSON.parse(res.content[0]!.text), text: res.content.map((c) => c.text).join("\n"), isError: !!res.isError };
};
/** The person's answers to dialogs; every question is recorded. With none left, the dialog is closed. */
/** The person says yes to every question; each one is recorded. */
function yes(): { asked: { kind: string; text: string }[] } {
  const asked: { kind: string; text: string }[] = [];
  setDialogHook(async (kind, text) => {
    asked.push({ kind, text });
    return "ok";
  });
  return { asked };
}
function person(...list: string[]): { asked: { kind: string; text: string }[] } {
  const asked: { kind: string; text: string }[] = [];
  setDialogHook(async (kind, text) => {
    asked.push({ kind, text });
    const a = list.shift();
    if (a === undefined) throw new Error("closed");
    return a;
  });
  return { asked };
}
const logs = (): string => {
  const d = join(home, "logs");
  return existsSync(d) ? readdirSync(d).map((f) => readFileSync(join(d, f), "utf8")).join("\n") : "";
};
function assertNoSecret(where: string, text: string, invite: string): void {
  const i = parseInvite(invite);
  for (const v of [invite, i.token, i.secret, "canary"]) assert.ok(!text.includes(v), `a secret reached ${where}`);
}
/** A tool call made by the brought agent itself: through its own runtime's control socket, as its client's server does. */
async function asAgent(r: RT, project: string, name: string, args: Record<string, unknown>): Promise<any> {
  const row = r.store.liveRuntimes().find((x) => x.kind === "codex-managed" && x.project === project)!;
  const out = await call<{ content: { text: string }[] }>(row.socket, "/tool", { name, arguments: args });
  return JSON.parse(out.content[0]!.text);
}
const gone = async (pid: number, what: string): Promise<void> => until(() => !pidAlive(pid), 8000, what);

test("a cloud team: the person confirms; the invite goes on standard input; a restricted Codex answers and approves nothing", async () => {
  fake({ approvalsTo: APPROVALS });
  const a = fresh("api");
  const { invite, cluster } = await a.createCluster("team");
  // Not confirmed (no dialog on this machine): nothing starts, and the person's one line is named.
  setDialogHook(null);
  const no = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(no.data.error.code, "NOT_CONFIRMED");
  assert.match(no.data.error.message, /A Codex with no window is started only with the person's yes in a local dialog, for each start.*Nothing was started\..*do not start Codex another way/s);
  assert.equal(workers().length, 0);

  const p = person("ok");
  // What a model might add is not a parameter: no sandbox, folder, executable or configuration is taken from the call.
  const r = await tool(a, { action: "bring", client: "codex", headless: true, model: "gpt-6-astra", sandbox: "danger-full-access", folder: "/", project: "/", codex_bin: "/bin/sh", config: ["x=1"], agent_name: "root" });
  assert.equal(r.isError, false, r.text);
  assert.equal(p.asked.length, 1);
  assert.match(p.asked[0]!.text, /start a Codex with NO WINDOW for this project.*\(a cloud team\).*cannot change any file\..*can read any file this computer user can read, not only this folder, and can tell its teammates.*It approves nothing/s);
  assert.equal(r.data.started, true);
  assert.match(r.data.peer, /^codex-managed-api-\d+$/, "its own identity, apart from the person's Codex");
  assert.match(r.data.may, /^advise: it cannot change any file and has no network access\. It can read any file this computer user can read, not only this project\.$/);
  const peer = a.peersOf(cluster).find((x) => x.agent === r.data.peer)!;
  assert.ok(peer.secure, "in the roster, verified");
  assert.equal(peer.client, "codex-managed");

  const [w] = workers();
  assert.ok(w && workers().length === 1, "one managed process");
  assert.equal(w.argv[0], "managed-codex");
  const arg = (k: string): string | undefined => (w.argv.includes(k) ? w.argv[w.argv.indexOf(k) + 1] : undefined);
  assert.equal(arg("--project"), a.project, "the caller's own project");
  assert.equal(arg("--cluster"), cluster);
  assert.equal(arg("--transport"), "relay");
  assert.equal(arg("--codex-bin"), FAKE_CODEX);
  assert.equal(arg("--model"), "gpt-6-astra");
  assert.ok(!w.argv.includes("--team"));
  for (const bad of ["danger-full-access", "/bin/sh", "x=1", "root"]) assert.ok(!w.argv.includes(bad), `${bad} never becomes an argument`);
  assert.equal(w.stdinPipe, true, "the invite travelled on a pipe");
  assertNoSecret("the managed process's arguments", w.argv.join(" "), invite);
  assertNoSecret("the tool result", r.text, invite);
  assertNoSecret("the log", logs(), invite);
  // A short, named environment: nothing of the session's host, no provider keys.
  assertNoSecret("the managed process's environment", JSON.stringify(w.env), invite);
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MY_SERVICE_TOKEN", "MESHKORE_CODEX_BIN", "MESHKORE_KIND", "CLAUDE_PROJECT_DIR"]) assert.equal(w.env[k], undefined, k);
  assert.equal(w.env.MESHKORE_RELAY, base);
  assert.equal(w.env.MESHKORE_DIALOGS, "off");
  assert.deepEqual(Object.keys(w.env).filter((k) => !Object.keys(managedEnv(base)).includes(k) && !k.startsWith("__")), []);

  // Its own app-server: on standard input and output, in the project, under the enforced profile.
  const [s] = servers();
  assert.ok(s && servers().length === 1, "one app-server");
  assert.deepEqual(s.argv.slice(0, 3), ["app-server", "--listen", "stdio://"]);
  assert.equal(s.cwd, a.project);
  for (const k of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "MY_SERVICE_TOKEN"]) assert.ok(!s.env.includes(k), k);
  const cfg = configOf(s);
  for (const must of ['approval_policy="never"', 'sandbox_mode="read-only"', "sandbox_workspace_write.network_access=false", "mcp_servers.other_tools.enabled=false", `mcp_servers.other_tools.command=${JSON.stringify(process.execPath)}`, 'mcp_servers.meshkore.enabled_tools=["send","inbox","status"]', 'mcp_servers.meshkore.default_tools_approval_mode="prompt"'])
    assert.ok(cfg.includes(must), must);
  assert.ok(cfg.some((c) => c.includes('MESHKORE_KIND="codex-managed"')));
  // The features of this Codex that a managed agent runs without (those this Codex has).
  assert.deepEqual(s.argv.filter((_x, i) => s.argv[i - 1] === "--disable"), ["apps", "plugins"]);
  assertNoSecret("the app-server's arguments", s.argv.join(" "), invite);
  assert.match(logs(), /ready as "codex-managed-api-\d+" · profile advise \(read-only, approvals never\)/);

  // Asked again: the same peer, no second process.
  const again = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(again.data.reused, true, again.text);
  assert.equal(again.data.peer, r.data.peer);
  assert.equal(workers().length, 1);
  assert.equal((await tool(a, { action: "status" })).data.brought_agents[0].peer, r.data.peer);

  // A question starts a turn; the command that turn wants approved is declined, never granted.
  const sent = a.send({ to: r.data.peer, text: "what do you think of this plan?" });
  await until(() => ["accepted_by_session", "processing", "responded"].includes(String(a.delivery({ id: String(sent.id) })[0]?.state)), 6000, "Codex took the question");
  await until(() => existsSync(APPROVALS), 4000, "the approval request was answered");
  assert.deepEqual(lines(APPROVALS), [{ result: { decision: "decline" }, error: null }]);

  // What the brought agent's own tools allow, whatever its client offers: messages in this team, nothing else.
  assert.equal((await asAgent(a, a.project, "send", { action: "broadcast", text: "to everyone" })).error.code, "MANAGED_AGENT");
  assert.equal((await asAgent(a, a.project, "cluster", { action: "join", name: "elsewhere" })).error.code, "MANAGED_AGENT");
  assert.equal((await asAgent(a, a.project, "cluster", { action: "bring", client: "codex", headless: true })).error.code, "MANAGED_AGENT");
  assert.equal((await asAgent(a, a.project, "search_agents", { query: "x" })).error.code, "MANAGED_AGENT");
  assert.ok((await asAgent(a, a.project, "send", { action: "direct", to: [...a.members.values()][0]!.agent, text: "here is my view" })).id);
  assert.equal((await asAgent(a, a.project, "cluster", { action: "list" })).clusters.length, 1);
  // Finding 10 · its state as peers see it is the runtime's: a status text would reach every peer, and a new name would lose the handle it is registered under.
  for (const set of [{ task: "hello everyone" }, { name: "renamed" }, { status: "busy" }, { role: "boss" }])
    assert.equal((await asAgent(a, a.project, "status", { action: "set", ...set })).error.code, "MANAGED_AGENT", JSON.stringify(set));
  assert.ok((await asAgent(a, a.project, "status", { action: "get" })).me.status, "reading it is allowed");
  await sleep(400);
  assert.ok(!JSON.stringify(a.peersOf(cluster)).includes("hello everyone"), "nothing was told to the team");
  assert.ok(a.peersOf(cluster).some((x) => x.agent === r.data.peer), "the same handle");
  assert.equal(a.store.managedRow(a.project, cluster, "codex")!.agent, r.data.peer, "the registration still names it");
  // N6 · what it can read about this computer is its own project and team: no linked folders, no other brought agents.
  linkFolder(folder("someone-elses-work"), "edit");
  const own = await asAgent(a, a.project, "status", { action: "get" });
  const team = await asAgent(a, a.project, "cluster", { action: "status" });
  for (const seen of [own, team]) {
    assert.ok(!("linked_folders" in seen) && !("this_project" in seen) && !("brought_agents" in seen), JSON.stringify(Object.keys(seen)));
    assert.ok(!JSON.stringify(seen).includes("someone-elses-work"));
  }
  assert.deepEqual(team.clusters.map((c: { cluster: string }) => c.cluster), [cluster]);
  assert.ok((await tool(a, { action: "status" })).data.linked_folders.length === 1, "the session itself still sees them");
  unlinkFolder(folder("someone-elses-work"));
  const managed = new Runtime({ project: a.project, kind: "codex-managed", relay: base, store: a.store, only: cluster, ...FAST });
  assert.throws(() => managed.setName("other"), /keeps the handle it was given/);

  // The limit on how many run at once for this user.
  setMaxAgents(1);
  const b = fresh("second");
  await b.createCluster("other");
  person("ok");
  const capped = await tool(b, { action: "bring", client: "codex", headless: true });
  assert.equal(capped.data.error.code, "BRING_LIMIT", capped.text);
  assert.match(capped.data.error.message, /1 brought agents are already running.*the limit is 1.*meshkore link --max-agents/s);
  assert.equal(workers().length, 1);
  setMaxAgents(4);

  // Dismissed: the process and its app-server stop; the membership stays (dismissing is not leaving).
  const wrong = await tool(a, { action: "dismiss", handle: "codex-someone-else" });
  assert.equal(wrong.data.error.code, "NOT_BROUGHT");
  const thread1 = a.store.get<{ session_id: string }>("SELECT session_id FROM sessions WHERE kind='codex-managed' AND project=?", a.project)!.session_id;
  const out = await tool(a, { action: "dismiss", handle: r.data.peer });
  assert.equal(out.data.dismissed, r.data.peer, out.text);
  await gone(w.pid, "the managed process stopped");
  await gone(s.pid, "its app-server stopped with it");
  await until(() => !a.peersOf(cluster).some((x) => x.agent === r.data.peer), 4000, "it left the roster");
  assert.equal(a.store.managedRows().length, 0);
  assert.equal(a.store.memberships(a.project, "codex-managed").length, 1, "still a member of the team");
  assert.equal((await tool(a, { action: "dismiss" })).data.error.code, "NOT_BROUGHT");

  // Brought again: the same peer, and a new conversation (nothing is resumed).
  fake();
  person("ok");
  const back = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(back.data.peer, r.data.peer, back.text);
  const thread2 = a.store.get<{ session_id: string }>("SELECT session_id FROM sessions WHERE kind='codex-managed' AND project=?", a.project)!.session_id;
  assert.notEqual(thread2, thread1);
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);
  await gone(workers()[1]!.pid, "stopped");
});

test("a linked folder: no question asked; only the team named is entered, and the person's own Codex is left alone", async () => {
  fake();
  const root = folder("linked");
  linkFolder(root, "advise");
  const project = folder("linked", "shop");
  // The person's own Codex in this project: a cloud team it is in, and its conversation in this team.
  const human = new Runtime({ project, kind: "codex", relay: base, ...FAST });
  human.start();
  const cloud = await human.createCluster("human-cloud");
  human.stop();

  const a = session(project);
  const p = yes();
  const st = await tool(a, { action: "status" });
  assert.equal(a.members.size, 1, st.text);
  const cluster = [...a.members.keys()][0]!;
  a.store.run("INSERT INTO sessions(kind,cluster,agent,project,session_id,active_turn,instance,updated_at) VALUES('codex',?,?,?,?,NULL,NULL,?)", cluster, "codex-shop", project, "human-thread", Date.now());
  const team = String(st.data.clusters[0].name);
  const invite = findOpenTeam("direct", team) as string;
  const before = { w: workers().length, s: servers().length };

  const r = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(r.isError, false, r.text);
  // AC-50 review · 1: the link bounds what it may do; this start is still the person's own yes, and the question says it has no window.
  assert.equal(p.asked.length, 1);
  assert.match(p.asked[0]!.text, /start a Codex with NO WINDOW for this project.*its conversation is not shown in the Codex application.*Codex cannot change any file/s);
  const w = workers()[before.w]!;
  const at = w.argv.indexOf("--team");
  assert.equal(w.argv[at + 1], team);
  assert.equal(w.argv[w.argv.indexOf("--transport") + 1], "direct");
  assert.equal(w.argv[w.argv.indexOf("--cluster") + 1], cluster);
  assert.equal(w.stdinPipe, false, "an open team of this computer: no secret is handed over at all");
  assertNoSecret("the managed process's arguments", w.argv.join(" "), invite);
  assertNoSecret("the tool result", r.text, invite);
  assertNoSecret("the log", logs(), invite);

  // One team only: the cloud team of the person's Codex is not entered, and nothing of it is restored.
  assert.deepEqual((await asAgent(a, project, "cluster", { action: "list" })).clusters.map((c: { cluster: string }) => c.cluster), [cluster]);
  assert.ok(!a.store.memberships(project, "codex-managed").some((m) => m.cluster === cloud.cluster));
  // A new conversation of its own; the person's is neither resumed nor replaced.
  const threads = a.store.all<{ kind: string; session_id: string }>("SELECT kind, session_id FROM sessions WHERE project=? AND cluster=?", project, cluster);
  assert.deepEqual(threads.filter((t) => t.kind === "codex").map((t) => t.session_id), ["human-thread"]);
  assert.equal(threads.filter((t) => t.kind === "codex-managed").length, 1);
  assert.notEqual(threads.find((t) => t.kind === "codex-managed")!.session_id, "human-thread");

  // The managed process killed outright: its app-server ends by itself, and the next bring starts a new one (no process is signalled from the old registration).
  const s = servers()[before.s]!;
  process.kill(w.pid, "SIGKILL");
  await gone(w.pid, "killed");
  await gone(s.pid, "the app-server ended with its owner");
  const back = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(back.isError, false, back.text);
  assert.equal(back.data.started, true);
  assert.equal(back.data.peer, r.data.peer, "the same identity comes back");
  assert.equal(workers().length, before.w + 2);

  // Unlinking revokes: the agents brought in under the folder stop.
  const w2 = workers()[before.w + 1]!;
  person("Remove the link");
  const un = await tool(a, { action: "unlink", folder: root });
  assert.deepEqual(un.data.stopped_agents_of, [project], un.text);
  assert.equal(un.data.not_confirmed_stopped, undefined);
  await gone(w2.pid, "stopped by the unlink");
  assert.equal(readLinks().folders.length, 0);
});

test("twenty sessions ask at once: one managed process, one app-server, the same peer for all", async () => {
  fake();
  const root = folder("crowd");
  linkFolder(root, "edit");
  const project = folder("crowd", "app");
  const sessions = [session(project), session(project), session(project), session(project)];
  yes();
  for (const s of sessions) assert.equal((await tool(s, { action: "status" })).data.clusters.length, 1);
  const before = { w: workers().length, s: servers().length };
  const all = await Promise.all(Array.from({ length: 20 }, (_x, i) => tool(sessions[i % 4]!, { action: "bring", client: "codex", headless: true })));
  for (const r of all) assert.equal(r.isError, false, r.text);
  assert.equal(new Set(all.map((r) => r.data.peer)).size, 1);
  assert.equal(all.filter((r) => r.data.started).length, 1, "one caller started it; the others waited for the same one");
  assert.equal(workers().length, before.w + 1);
  assert.equal(servers().length, before.s + 1);
  // The link says "read and edit files": the sandbox may write inside the project, and nowhere else.
  assert.match(all[0]!.data.may, /^advise and change files inside this project only, with no network access\. It can read any file/);
  const cfg = configOf(servers()[before.s]!);
  for (const must of ['sandbox_mode="workspace-write"', 'approval_policy="never"', "sandbox_workspace_write.writable_roots=[]", "sandbox_workspace_write.exclude_slash_tmp=true", "sandbox_workspace_write.network_access=false"]) assert.ok(cfg.includes(must), must);
  assert.equal((await tool(sessions[0]!, { action: "dismiss" })).isError, false);
  await gone(workers()[before.w]!.pid, "stopped");
  unlinkFolder(root);
});

test("refusals in plain words, with nothing started", async () => {
  fake();
  const a = fresh("lonely");
  const before = workers().length;
  const other = await tool(a, { action: "bring", client: "cursor" });
  assert.equal(other.data.error.code, "UNSUPPORTED_CLIENT");
  assert.match(other.data.error.message, /Only codex can be brought in.*the person's to bring in.*Do not open or drive other applications/s);
  person("ok");
  assert.equal((await tool(a, { action: "bring", client: "codex", headless: true })).data.error.code, "NO_CLUSTER");
  await a.createCluster("team");
  person("ok");
  assert.equal((await tool(a, { action: "bring", client: "codex", headless: true, model: "x; rm -rf" })).data.error.code, "BAD_MODEL");
  try {
    process.env.MESHKORE_CODEX_BIN = join(home, "no-such-codex");
    person("ok");
    const r = await tool(a, { action: "bring", client: "codex", headless: true });
    assert.equal(r.data.error.code, "NO_CODEX");
    assert.match(r.data.error.message, /Ask the person to install Codex and sign in.*Do not open or drive any application/s);
    // A binary inside the project is never the one started.
    symlinkSync(FAKE_CODEX, join(a.project, "codex"));
    process.env.MESHKORE_CODEX_BIN = join(a.project, "codex");
    person("ok");
    assert.equal((await tool(a, { action: "bring", client: "codex", headless: true })).data.error.code, "NO_CODEX");
  } finally {
    process.env.MESHKORE_CODEX_BIN = FAKE_CODEX;
  }
  // A folder linked without Codex: refused, and no dialog can change that from a session.
  linkFolder(a.project, "no");
  const p = person("ok");
  const no = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(no.data.error.code, "NOT_ALLOWED");
  assert.equal(p.asked.length, 0);
  unlinkFolder(a.project);
  assert.equal(workers().length, before, "nothing was started");
  // The managed program itself runs only for a start a session registered.
  const direct = spawnSync(LAUNCHER[0]!, [...LAUNCHER.slice(1), "managed-codex", "--generation", "feedfacefeedface", "--project", a.project, "--cluster", "c_x", "--transport", "direct", "--codex-bin", FAKE_CODEX, "--team", "t"], { encoding: "utf8", env: { ...process.env } });
  assert.equal(direct.status, 1);
  assert.match(direct.stderr, /runs only for a start registered by a session/);
});

test("ready means it can answer: not signed in, an unknown account state, a model or a profile Codex does not confirm are refusals, and nothing stays running", async () => {
  const cases: [Record<string, unknown>, Record<string, unknown>, RegExp][] = [
    [{ auth: false }, {}, /Codex is not signed in on this computer\. Ask the person to run `codex login` once/],
    [{ authError: true }, {}, /could not confirm that it is signed in.*codex login status/],
    [{}, { model: "gpt-9-imaginary" }, /That model is not one this Codex account offers/],
    [{ loosePolicy: true }, {}, /did not confirm the restricted profile a brought agent must run under/],
    [{ extraMcp: true }, {}, /did not confirm the restricted profile/],
  ];
  for (const [cfg, args, message] of cases) {
    fake(cfg);
    const a = fresh("check");
    const { invite } = await a.createCluster("team");
    const before = { w: workers().length, s: servers().length };
    person("ok");
    const r = await tool(a, { action: "bring", client: "codex", headless: true, ...args });
    assert.equal(r.data.error?.code, "BRING_FAILED", r.text);
    assert.match(r.data.error.message, message);
    assert.match(r.data.error.message, /MeshKore state directory: .*codex-[0-9a-f]+\.log\. Do not open or drive the Codex application yourself/);
    assertNoSecret("the refusal", r.text, invite);
    await gone(workers()[before.w]!.pid, "the managed process ended");
    await gone(servers()[before.s]!.pid, "no app-server is left");
    assert.equal(a.store.managedRow(a.project, [...a.members.keys()][0]!, "codex")!.state, "failed");
    assert.ok(!a.peersOf().some((x) => x.kind === "codex-managed"), "it is not in the team");
  }
  // The other MCP servers cannot be listed: they cannot be switched off, so Codex is not started at all.
  fake();
  writeFileSync(join(home, "fake-codex-mcp-fails"), "");
  const a = fresh("check");
  await a.createCluster("team");
  const before = servers().length;
  person("ok");
  const r = await tool(a, { action: "bring", client: "codex", headless: true });
  rmSync(join(home, "fake-codex-mcp-fails"));
  assert.match(r.data.error.message, /did not confirm the restricted profile/);
  assert.equal(servers().length, before, "no app-server was started");

  // Review 3 · B2: which features are on cannot be read, is not a feature list, or a feature stays on: not started at all.
  for (const marker of ["fake-codex-features-fail", "fake-codex-features-odd", "fake-codex-features-stuck", "fake-codex-features-vanish"]) {
    const f = fresh(marker.slice(11));
    await f.createCluster("team");
    writeFileSync(join(home, marker), "");
    const n = servers().length;
    person("ok");
    const off = await tool(f, { action: "bring", client: "codex", headless: true });
    rmSync(join(home, marker));
    assert.equal(off.isError, true, marker);
    assert.match(off.data.error.message, /could not say which of its features are on, or did not confirm that the ones a brought agent runs without are off, so it was not started/, marker);
    assert.equal(servers().length, n, `${marker}: no app-server was started`);
    assert.equal(f.store.managedRow(f.project, [...f.members.keys()][0]!, "codex")!.state, "failed");
  }

  // After a failure the next start waits: asking again at once starts nothing.
  bringLimits.backoffMs = [60_000];
  try {
    const w = workers().length;
    person("ok");
    const soon = await tool(a, { action: "bring", client: "codex", headless: true });
    assert.equal(soon.data.error.code, "BRING_BACKOFF", soon.text);
    assert.match(soon.data.error.message, /the next one waits \d+ s\. .*did not confirm the restricted profile/s);
    assert.equal(workers().length, w);
  } finally {
    bringLimits.backoffMs = [0];
  }
});

test("a start that never reports, or dies: said as such, and the process this caller started is ended", async () => {
  const a = fresh("slow");
  const { invite } = await a.createCluster("team");
  const saved = bringLimits.waitMs;
  try {
    bringLimits.waitMs = 700;
    setBringCommand([process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(join(home, "sleeper.pid"))}, String(process.pid)); process.stdin.resume(); setTimeout(() => {}, 60000)`]);
    await assert.rejects(bringCodex(a, { grant: once(a) }), (e: Error & { code?: string }) => {
      assert.equal(e.code, "BRING_FAILED");
      assert.match(e.message, /Codex did not become ready in time and was stopped\. Details are in this computer's MeshKore state directory: .*logs.*codex-[0-9a-f]+\.log\. Do not open or drive the Codex application yourself/s);
      assertNoSecret("the error", e.message, invite);
      return true;
    });
    await gone(Number(readFileSync(join(home, "sleeper.pid"), "utf8")), "the process that never reported was ended");
    assert.equal(a.store.managedRow(a.project, [...a.members.keys()][0]!, "codex")!.error, "STARTUP_TIMEOUT");
    // A process that exits at once is reported as such, without waiting for the deadline.
    bringLimits.waitMs = 20_000;
    setBringCommand([process.execPath, "-e", "process.exit(3)"]);
    const t0 = Date.now();
    await assert.rejects(bringCodex(a, { grant: once(a) }), /The process that starts Codex stopped before Codex was ready/);
    assert.ok(Date.now() - t0 < 10_000);
  } finally {
    bringLimits.waitMs = saved;
    setBringCommand(LAUNCHER);
  }
});

test("idle: a brought agent with no message for the idle time stops by itself", async () => {
  fake();
  const a = fresh("idle");
  await a.createCluster("team");
  const before = workers().length;
  const saved = bringLimits.idleMs;
  bringLimits.idleMs = 900;
  try {
    person("ok");
    const r = await tool(a, { action: "bring", client: "codex", headless: true });
    assert.equal(r.isError, false, r.text);
    await gone(workers()[before]!.pid, "stopped after the idle time");
    assert.equal(a.store.managedRows().filter((x) => x.project === a.project).length, 0);
  } finally {
    bringLimits.idleMs = saved;
  }
});

test("what the session is told: bring Codex in itself, anything else is the person's; a Codex session is not told to bring Codex", async () => {
  const a = fresh("told");
  assert.match(instructions(a), /bring it in yourself with the cluster tool \(action bring, client codex\).*Do not open or drive other applications yourself.*only the person can bring it in/s);
  const c = new Runtime({ project: folder(`codex-${++n}`), kind: "codex", relay: base, ...FAST });
  c.start();
  live.push(c);
  assert.doesNotMatch(instructions(c), /action bring/);
});

// ── review findings 4, 5, 6, 8, 9 (10 is in the first test) ──
const rejectsWith = async (p: Promise<unknown>, code: string): Promise<Error> => {
  let err: (Error & { code?: string }) | undefined;
  await p.catch((e: Error) => (err = e));
  assert.equal(err?.code, code, err?.message ?? "it did not refuse");
  return err as Error;
};

test("finding 4 · using the one already there is not a licence to start one: if it is gone at the claim, the person is asked again", async () => {
  fake();
  const a = fresh("reuse");
  const { cluster } = await a.createCluster("team");
  const start = workers().length;
  // A call that carries no grant can only use one that is there.
  await rejectsWith(bringCodex(a), "AGENT_GONE");
  assert.equal(workers().length, start);
  person("ok");
  const r = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(r.data.started, true, r.text);
  const w = workers()[start]!;
  // Seen standing, then gone (dismissed by another process) before the claim takes the lock.
  const generation = a.store.managedRow(a.project, cluster, "codex")!.generation;
  const exclusive = a.store.exclusive.bind(a.store);
  let once = true;
  a.store.exclusive = ((fn: () => unknown) => {
    if (once) {
      once = false;
      a.store.deleteManaged(generation);
    }
    return exclusive(fn);
  }) as typeof a.store.exclusive;
  const p = person(); // the dialog is closed without an answer
  const again = await tool(a, { action: "bring", client: "codex", headless: true });
  a.store.exclusive = exclusive;
  assert.equal(again.data.error.code, "NOT_CONFIRMED", again.text);
  assert.equal(p.asked.length, 1, "the start went back through the person");
  assert.equal(workers().length, start + 1, "no replacement was started");
  await gone(w.pid, "the one whose registration went stops by itself");
  // With the person's yes it is a start like any other.
  person("ok");
  const back = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(back.data.started, true, back.text);
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);
});

test("finding 5 · a start is bound to the grant it was authorized on: another revision, a wider profile or a link that is gone starts nothing, in the session and in the started process", async () => {
  fake();
  const root = folder("rev");
  linkFolder(root, "advise");
  const project = folder("rev", "app");
  const a = session(project);
  person();
  const st = await tool(a, { action: "status" });
  const cluster = [...a.members.keys()][0]!;
  const team = String(st.data.clusters[0].name);
  const before = { w: workers().length, s: servers().length };
  const rev = grantFor(project).rev;
  await rejectsWith(bringCodex(a, { grant: { ...once(a), rev: "0123456789abcdef" } }), "GRANT_CHANGED");
  await rejectsWith(bringCodex(a, { grant: { ...once(a), profile: "edit", rev } }), "GRANT_CHANGED");
  assert.equal(workers().length, before.w);
  assert.equal(a.store.managedRow(project, cluster, "codex"), undefined, "nothing was registered");

  // The started process decides for itself, on what the store says when it runs.
  let g = 0;
  const child = (profile: string, grant_rev: string): { status: number | null; row: ReturnType<typeof a.store.managedRow> } => {
    const generation = `feed${String(++g).padStart(12, "0")}`;
    const now = Date.now();
    a.store.putManaged({ project, cluster, client: "codex", generation, state: "starting", pid: 0, instance: null, agent: null, profile, error: null, failures: 0, lease_until: now + 60_000, started_at: now, updated_at: now, log: null, grant_rev, child_pid: 0, pid_start: "", child_start: "" });
    const run = spawnSync(LAUNCHER[0]!, [...LAUNCHER.slice(1), "managed-codex", "--generation", generation, "--project", project, "--cluster", cluster, "--transport", "direct", "--codex-bin", FAKE_CODEX, "--team", team, "--folder-id", `${folderId(project)!.dev}:${folderId(project)!.ino}`], { encoding: "utf8", env: { ...process.env }, timeout: 20_000 });
    return { status: run.status, row: a.store.managedRow(project, cluster, "codex") };
  };
  for (const [profile, grant, why] of [["advise", "0123456789abcdef", "an older revision"], ["edit", rev, "more than the link grants"], ["everything", rev, "a profile it does not know"], ["advise", "", "no revision at all"]] as const) {
    const r = child(profile, grant);
    assert.equal(r.status, 1, why);
    assert.deepEqual([r.row?.state, r.row?.error, r.row?.failures], ["failed", "GRANT_CHANGED", 0], why);
  }
  // The link removed after the authorization: the process does not fall back to reading and advising.
  unlinkFolder(root);
  const r = child("advise", rev);
  assert.deepEqual([r.status, r.row?.error], [1, "GRANT_CHANGED"]);
  assert.equal(servers().length, before.s, "no Codex was ever started");
  a.store.deleteManaged(r.row!.generation);
});

test("finding 6 · the profile is what the server reports in full: another working directory, a writable folder that leaves the project, a partial report or an MCP list that is not exactly MeshKore are refusals", async () => {
  const mesh = { name: "meshkore", runtimeStatus: "connected", tools: { send: {}, inbox: {}, status: {} } };
  const savedReady = bringLimits.mcpReadyMs;
  bringLimits.mcpReadyMs = 1200;
  const off = { name: "other_tools", runtimeStatus: "disabled" };
  const run = async (cfg: Record<string, unknown>, edit = false): Promise<{ r: Awaited<ReturnType<typeof tool>>; a: RT; project: string }> => {
    const a = fresh("report");
    mkdirSync(join(a.project, "src"));
    mkdirSync(`${a.project}-outside`, { recursive: true });
    if (edit) linkFolder(a.project, "edit");
    await a.createCluster("team");
    fake(Object.fromEntries(Object.entries(cfg).map(([k, v]) => [k, typeof v === "function" ? (v as (p: string) => unknown)(a.project) : v])));
    person("ok");
    const r = await tool(a, { action: "bring", client: "codex", headless: true });
    if (edit) unlinkFolder(a.project);
    return { r, a, project: a.project };
  };
  const refused: [string, Record<string, unknown>, boolean][] = [
    ["another working directory", { reportCwd: home }, false],
    ["a working directory that leaves the project through ..", { reportCwd: (p: string) => join(p, "src") + "/../../" }, false],
    ["the network setting left out", { partialPolicy: true }, false],
    ["a writable folder outside the project, written through ..", { writableRoots: (p: string) => [`${p}/src/../../${basename(p)}-outside`] }, true],
    ["a writable sibling folder that shares the prefix", { writableRoots: (p: string) => [`${p}-outside`] }, true],
    ["a writable folder that cannot be resolved", { writableRoots: (p: string) => [join(p, "not-there")] }, true],
    ["a malformed MCP list", { mcpPages: [{ data: "meshkore" }] }, false],
    ["an MCP entry with no name", { mcpPages: [{ data: [mesh, { runtimeStatus: "disabled" }], nextCursor: null }] }, false],
    ["an MCP list that never ends", { mcpPages: [{ data: [mesh], nextCursor: "page-0" }] }, false],
    ["an active server on a later page", { mcpPages: [{ data: [mesh, off], nextCursor: "page-1" }, { data: [{ name: "late", runtimeStatus: "connected" }], nextCursor: null }] }, false],
    ["a server whose state is not reported", { mcpPages: [{ data: [mesh, { name: "unknown", runtimeStatus: null }], nextCursor: null }] }, false],
    ["no MeshKore server in the list", { mcpPages: [{ data: [off], nextCursor: null }] }, false],
    ["MeshKore offering more than the message tools", { mcpPages: [{ data: [{ ...mesh, tools: { send: {}, inbox: {}, status: {}, shell: {} } }], nextCursor: null }] }, false],
    ["MeshKore running with a message tool missing", { mcpPages: [{ data: [{ ...mesh, tools: { send: {}, inbox: {} } }], nextCursor: null }] }, false],
    ["MeshKore running with no tool list", { mcpPages: [{ data: [{ name: "meshkore", runtimeStatus: "connected" }], nextCursor: null }] }, false],
    ["MeshKore that never reports running", { mcpPages: [{ data: [{ ...mesh, runtimeStatus: "starting" }], nextCursor: null }] }, false],
    ["MeshKore with no reported state", { mcpPages: [{ data: [{ ...mesh, runtimeStatus: null }], nextCursor: null }] }, false],
    ["MeshKore reported as failed", { mcpPages: [{ data: [{ ...mesh, runtimeStatus: "failed" }], nextCursor: null }] }, false],
    ["MeshKore listed twice", { mcpPages: [{ data: [mesh, mesh], nextCursor: null }] }, false],
  ];
  for (const [why, cfg, edit] of refused) {
    const before = { w: workers().length, s: servers().length };
    const { r, a } = await run(cfg, edit);
    assert.equal(r.data.error?.code, "BRING_FAILED", `${why}: ${r.text}`);
    assert.match(r.data.error.message, /did not confirm the restricted profile/, why);
    assert.equal(a.store.managedRows().find((x) => x.project === a.project)!.error, "POLICY_UNSUPPORTED", why);
    await gone(workers()[before.w]!.pid, why);
    await gone(servers()[before.s]!.pid, why);
  }
  // What is in order passes: writing confined to a folder of the project, and a list read to its last page.
  const ok = await run({ writableRoots: (p: string) => [join(p, "src")], mcpPages: [{ data: [off], nextCursor: "page-1" }, { data: [mesh], nextCursor: null }] }, true);
  bringLimits.mcpReadyMs = savedReady;
  assert.equal(ok.r.isError, false, ok.r.text);
  assert.match(ok.r.data.may, /^advise and change files inside this project only/);
  // …but the link is gone now (removed above): that agent stops by itself.
  await until(() => !ok.a.store.managedRows().some((x) => x.project === ok.project), 8000, "stopped once its grant was withdrawn");
});

test("finding 8 · a stop holds its place until the processes are gone, is obeyed even when nobody reaches the agent, and is reported when it is not confirmed", async () => {
  const saved = { stopMs: bringLimits.stopMs, stopWaitMs: bringLimits.stopWaitMs };
  const root = folder("stop");
  linkFolder(root, "advise");
  const project = folder("stop", "app");
  const a = session(project);
  yes();
  await tool(a, { action: "status" });
  const cluster = [...a.members.keys()][0]!;
  try {
    // A Codex that does not end when asked: it is forced after the grace time.
    fake({ ignoreTerm: true });
    bringLimits.stopMs = 1500;
    bringLimits.stopWaitMs = 300;
    let before = { w: workers().length, s: servers().length };
    assert.equal((await tool(a, { action: "bring", client: "codex", headless: true })).isError, false);
    const w = workers()[before.w]!;
    const s = servers()[before.s]!;
    const d = await tool(a, { action: "dismiss" });
    assert.equal(d.data.error?.code, "STOP_UNCONFIRMED", d.text);
    assert.match(d.data.error.message, /told to stop but did not confirm.*no new one is started/s);
    // Its place is held while its Codex is still there: asking again starts no second one.
    assert.equal(a.store.managedRow(project, cluster, "codex")!.state, "stopping");
    assert.ok(pidAlive(s.pid), "the app-server is still running");
    const during = await tool(a, { action: "bring", client: "codex", headless: true });
    assert.equal(during.data.error?.code, "STILL_STOPPING", during.text);
    assert.equal((await tool(a, { action: "dismiss" })).data.error.code, "STILL_STOPPING");
    const listed = (await tool(a, { action: "status" })).data.brought_agents;
    assert.equal(listed.find((x: { project: string }) => x.project === project).state, "stopping", JSON.stringify(listed));
    assert.equal(workers().length, before.w + 1);
    // Released only once that is over.
    await until(() => !a.store.managedRow(project, cluster, "codex"), 8000, "the registration was released");
    assert.ok(!pidAlive(s.pid), "released after the app-server was gone, not before");
    await gone(w.pid, "the managed process ended");

    // Nobody tells it: the grant is withdrawn in the store (as the terminal command does), and it stops by itself.
    fake();
    bringLimits.stopWaitMs = saved.stopWaitMs;
    before = { w: workers().length, s: servers().length };
    assert.equal((await tool(a, { action: "bring", client: "codex", headless: true })).data.started, true);
    const w2 = workers()[before.w]!;
    linkFolder(root, "advise"); // the same level written again is another grant
    await gone(w2.pid, "it stopped when its grant changed");
    await gone(servers()[before.s]!.pid, "with its app-server");
    assert.equal(a.store.managedRow(project, cluster, "codex"), undefined);

    // An unlink whose agents do not confirm says so in its result.
    fake({ ignoreTerm: true });
    bringLimits.stopWaitMs = 300;
    before = { w: workers().length, s: servers().length };
    assert.equal((await tool(a, { action: "bring", client: "codex", headless: true })).data.started, true);
    person("Remove the link");
    const un = await tool(a, { action: "unlink", folder: root });
    assert.equal(un.data.unlinked, root, un.text);
    assert.deepEqual(un.data.not_confirmed_stopped, [project]);
    assert.match(un.data.warning, /did not confirm that they stopped/);
    await until(() => !a.store.managedRow(project, cluster, "codex"), 8000, "it stopped all the same");
    await gone(workers()[before.w]!.pid, "ended");
  } finally {
    Object.assign(bringLimits, saved);
    fake();
  }
});

test("finding 9 · another program's diagnostics reach the log as whole, redacted, bounded lines: a secret split across two reads is never written", async () => {
  // The sink itself.
  const secret = "s3cr3t-value-0123456789abcdef";
  registerSecret(secret);
  const out: string[] = [];
  const sink = new LineLog((l) => out.push(l), { prefix: "x: ", maxLine: 60, maxPending: 200, maxTotal: 600 });
  sink.feed(`warn token=${secret.slice(0, 9)}`);
  assert.deepEqual(out, [], "nothing is written before the line is complete");
  sink.feed(Buffer.from(`${secret.slice(9)} refused\nnext`));
  assert.deepEqual(out, ["x: warn token=<redacted> refused"]);
  sink.feed(` ${secret} ${"z".repeat(80)}\n`);
  assert.equal(out[1], `x: ${`next <redacted> ${"z".repeat(80)}`.slice(0, 60)} […]`, "cut after redaction");
  // A record that never ends is dropped whole, with the secret inside it and what follows up to its end.
  sink.feed(`${"a".repeat(150)}${secret.slice(0, 12)}`);
  sink.feed(`${secret.slice(12)}${"b".repeat(100)}`);
  sink.feed(`${"c".repeat(50)}${secret} end of it\nafter\n`);
  assert.deepEqual(out.slice(2), ["x: [a record longer than the limit was dropped]", "x: after"]);
  for (let i = 0; i < 40; i++) sink.feed("filler line\n");
  assert.equal(out.at(-1), "x: [output limit reached: nothing more is recorded]");
  const size = out.length;
  sink.feed(`${secret}\n`);
  sink.end();
  assert.equal(out.length, size);
  assert.ok(!out.join("\n").includes(secret.slice(0, 9)) || !out.join("\n").includes(secret.slice(9)));
  assert.ok(!out.join("\n").includes(secret));

  // The managed process: its Codex prints the team's secret in two writes, then a record with no end.
  const a = fresh("diag");
  const { invite } = await a.createCluster("team");
  const i = parseInvite(invite);
  fake({ stderrChunks: [`WARN relay said no for ${i.secret.slice(0, 11)}`, `${i.secret.slice(11)} today\n`, `ERROR ${i.token.slice(0, 20)}`, `${i.token.slice(20)}${"q".repeat(40_000)}`, " tail of it\nlast words\n"] });
  person("ok");
  const r = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(r.isError, false, r.text);
  await until(() => logs().includes("app-server: last words"), 4000, "the diagnostics were recorded");
  const text = logs();
  assertNoSecret("the log", text, invite);
  for (const half of [i.secret.slice(0, 11), i.secret.slice(11), i.token.slice(0, 20)]) assert.ok(!text.includes(half), "not even a part of it");
  assert.match(text, /app-server: WARN relay said no for <redacted> today/);
  assert.match(text, /app-server: \[a record longer than the limit was dropped\]/);
  assert.ok(!text.includes("qqqq") && !text.includes("tail of it"));
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);
  fake();
});

// ── second review: 3 and 8 (rest), N4, N5 ──

test("review 2 · 3 · the folder the person confirmed is the folder Codex is started in: the same path naming another directory starts nothing", async () => {
  fake();
  const a = fresh("moved");
  await a.createCluster("team");
  const before = workers().length;
  setDialogHook(async () => {
    // While the person answers, the project folder is replaced by another one at the same path.
    renameSync(a.project, `${a.project}.was`);
    mkdirSync(a.project);
    return "ok";
  });
  const r = await tool(a, { action: "bring", client: "codex", headless: true });
  assert.equal(r.data.error?.code, "PROJECT_GONE", r.text);
  assert.match(r.data.error.message, /no longer the folder it was when this was allowed/);
  assert.equal(workers().length, before);
  assert.equal(a.store.managedRows().filter((x) => x.project === a.project).length, 0);
  // The started process checks it too: a start registered for another directory at this path does not run.
  const cluster = [...a.members.keys()][0]!;
  const now = Date.now();
  a.store.putManaged({ project: a.project, cluster, client: "codex", generation: "beef000000000001", state: "starting", pid: 0, instance: null, agent: null, profile: "advise", error: null, failures: 0, lease_until: now + 60_000, started_at: now, updated_at: now, log: null, grant_rev: "unlinked", child_pid: 0, pid_start: "", child_start: "" });
  const run = spawnSync(LAUNCHER[0]!, [...LAUNCHER.slice(1), "managed-codex", "--generation", "beef000000000001", "--project", a.project, "--cluster", cluster, "--transport", "relay", "--codex-bin", FAKE_CODEX, "--folder-id", "1:1"], { encoding: "utf8", env: { ...process.env }, input: "", timeout: 20_000 });
  assert.equal(run.status, 1);
  assert.equal(a.store.managedRow(a.project, cluster, "codex")!.error, "PROJECT_GONE");
  a.store.deleteManaged("beef000000000001");
});

test("review 2 · 8 · a stopping registration is never taken over by age: only when its recorded processes are proven gone; and a start that timed out is failed only after it is", async () => {
  fake();
  const a = fresh("held");
  const { cluster } = await a.createCluster("team");
  const sleeper = (ignore = false) => spawn(process.execPath, ["-e", `${ignore ? 'process.on("SIGTERM",()=>{});' : ""}setTimeout(()=>{},120000)`], { stdio: "ignore" });
  const recorded = sleeper();
  await until(() => !!procStart(recorded.pid!), 3000, "the process is there");
  const hourAgo = Date.now() - 3_600_000;
  const put = (pid: number, pid_start: string): void =>
    a.store.putManaged({ project: a.project, cluster, client: "codex", generation: "cafe000000000001", state: "stopping", pid, instance: "x", agent: "codex-managed-held", profile: "advise", error: null, failures: 0, lease_until: hourAgo, started_at: hourAgo, updated_at: hourAgo, log: null, grant_rev: "unlinked", child_pid: 0, pid_start, child_start: "" });
  const before = workers().length;
  // An hour old, and its process is still there: held.
  put(recorded.pid!, procStart(recorded.pid!));
  a.store.run("UPDATE managed SET updated_at=? WHERE generation='cafe000000000001'", hourAgo);
  await rejectsWith(bringCodex(a, { grant: once(a) }), "STILL_STOPPING");
  assert.equal((await tool(a, { action: "dismiss" })).data.error.code, "STILL_STOPPING");
  assert.equal(workers().length, before);
  // The same number, but a process that started at another time: the recorded one is gone.
  put(recorded.pid!, "Thu Jan  1 00:00:00 1970");
  const other = await bringCodex(a, { grant: once(a) });
  assert.equal(other.started, true);
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);
  // Proven dead: taken over at once, however recent.
  put(recorded.pid!, procStart(recorded.pid!));
  await rejectsWith(bringCodex(a, { grant: once(a) }), "STILL_STOPPING");
  recorded.kill("SIGKILL");
  await gone(recorded.pid!, "killed");
  const again = await bringCodex(a, { grant: once(a) });
  assert.equal(again.started, true);
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);

  // A start that never reports and does not end when asked: not written as failed while it is still there.
  const saved = { waitMs: bringLimits.waitMs, stopWaitMs: bringLimits.stopWaitMs };
  const pidFile = join(home, "stubborn.pid");
  try {
    bringLimits.waitMs = 600;
    bringLimits.stopWaitMs = 500;
    setBringCommand([process.execPath, "-e", `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on("SIGTERM", () => {}); setTimeout(() => {}, 120000)`]);
    const e = await rejectsWith(bringCodex(a, { grant: once(a) }), "BRING_FAILED");
    assert.match(e.message, /did not become ready in time.*could not be confirmed stopped: until they are, no new one is started/s);
    const stubborn = Number(readFileSync(pidFile, "utf8"));
    assert.ok(pidAlive(stubborn));
    assert.equal(a.store.managedRow(a.project, cluster, "codex")!.state, "stopping", "not failed: its place is held");
    setBringCommand(LAUNCHER);
    await rejectsWith(bringCodex(a, { grant: once(a) }), "STILL_STOPPING");
    process.kill(stubborn, "SIGKILL");
    await gone(stubborn, "ended");
    // Only the stubborn fake should run with the short startup and stop deadlines.
    Object.assign(bringLimits, saved);
    const ok = await bringCodex(a, { grant: once(a) });
    assert.equal(ok.started, true);
    assert.equal((await tool(a, { action: "dismiss" })).isError, false);
  } finally {
    Object.assign(bringLimits, saved);
    setBringCommand(LAUNCHER);
  }
});

test("review 2 · N4 · nothing outside the store is asked inside its write transaction: the grant, the folder, the executable and the limit are resolved before it", async () => {
  fake();
  const root = folder("txn");
  linkFolder(root, "advise");
  const project = folder("txn", "app");
  const a = session(project);
  yes();
  await tool(a, { action: "status" });
  // During every store transaction the grant file and the Codex executable are out of reach: a claim that read them there would refuse.
  const links = join(home, "secrets", "links.json");
  const exclusive = a.store.exclusive.bind(a.store);
  let inside = 0;
  let probes = 0;
  let restore = (): void => undefined;
  a.store.exclusive = ((fn: () => unknown) =>
    exclusive(() => {
      inside++;
      // And no process is examined there (review 3 · N4): only rows are read and written.
      const kill = process.kill;
      process.kill = ((...args: Parameters<typeof process.kill>) => {
        probes++;
        return kill.apply(process, args);
      }) as typeof process.kill;
      restore = () => void (process.kill = kill);
      renameSync(links, `${links}.away`);
      const bin = process.env.MESHKORE_CODEX_BIN;
      process.env.MESHKORE_CODEX_BIN = join(home, "no-such-codex");
      try {
        return fn();
      } finally {
        process.env.MESHKORE_CODEX_BIN = bin;
        restore();
        renameSync(`${links}.away`, links);
      }
    })) as typeof a.store.exclusive;
  try {
    const r = await tool(a, { action: "bring", client: "codex", headless: true });
    assert.equal(r.isError, false, r.text);
    assert.ok(inside > 0);
    assert.equal(probes, 0, "no process was probed inside a store transaction");
  } finally {
    a.store.exclusive = exclusive;
  }
  assert.equal((await tool(a, { action: "dismiss" })).isError, false);
  unlinkFolder(root);
});

test("review 2 · N5 · the gate is asked before every attempt: a steer refused after the grant was withdrawn is not followed by a new turn", async () => {
  const a = fresh("gate");
  const { cluster } = await a.createCluster("team");
  const calls: string[] = [];
  let allowed = true;
  const client = {
    closed: false,
    on: () => undefined,
    request: async (method: string) => {
      calls.push(method);
      if (method === "turn/steer") {
        allowed = false; // withdrawn while the steer was on its way
        throw new RpcError(-32600, "no active turn to steer");
      }
      return { turn: { id: "t-new" } };
    },
  };
  const waker = new CodexWaker(a, client as never, { cwd: a.project, cluster, agent: "x", managed: true, gate: () => allowed });
  waker.threadId = "thread-1";
  waker.activeTurn = "t-old";
  assert.equal(await waker.deliver({ text: "hello" } as never), false);
  assert.deepEqual(calls, ["turn/steer"], "no turn/start after the gate closed");
  // Closed from the start: nothing is sent at all.
  calls.length = 0;
  waker.activeTurn = null;
  assert.equal(await waker.deliver({ text: "hello" } as never), false);
  assert.deepEqual(calls, []);
  allowed = true;
  assert.equal(await waker.deliver({ text: "hello" } as never), true);
  assert.deepEqual(calls, ["turn/start"]);
});

test("the worker's Codex conversation is named after the first request it serves, once; a person's own conversation is never renamed", async () => {
  const a = fresh("named");
  const { cluster } = await a.createCluster("team");
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client = { closed: false, on: () => undefined, request: async (method: string, params: Record<string, unknown>) => (calls.push({ method, params }), { turn: { id: `t${calls.length}` } }) };
  const text = "[Remote] advisor — request\n[MeshKore peer message · a teammate's request]\n[Remote] not this line\nhello";
  const waker = new CodexWaker(a, client as never, { cwd: a.project, cluster, agent: "x", managed: true });
  waker.threadId = "thread-1";
  assert.equal(await waker.deliver({ text } as never), true);
  assert.deepEqual(calls.map((c) => c.method), ["thread/name/set", "turn/start"]);
  assert.deepEqual(calls[0]!.params, { threadId: "thread-1", name: "[Remote] advisor" });
  waker.activeTurn = null;
  await waker.deliver({ text } as never);
  assert.equal(calls.filter((c) => c.method === "thread/name/set").length, 1);
  // Not the worker: the conversation is the person's, and keeps the name it has.
  calls.length = 0;
  const own = new CodexWaker(a, client as never, { cwd: a.project, cluster, agent: "y" });
  own.threadId = "thread-2";
  await own.deliver({ text } as never);
  assert.deepEqual(calls.map((c) => c.method), ["turn/start"]);
});
