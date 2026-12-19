/** Session names: who is who in a team, and what a rename means for peers (collab.v1 unchanged). */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime, sessionNameOf, handleFor } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");
const { instructions } = await import("../../src/local/mcp/awareness.js");
const { CodexQueueWaker } = await import("../../src/local/adapters/codex-queue.js");
type RT = InstanceType<typeof Runtime>;
type ST = InstanceType<typeof Store>;

const relay = new FakeRelay();
const base = await relay.start();
const live: RT[] = [];
after(async () => {
  for (const r of live) r.stop();
  await relay.stop();
});

let n = 0;
const dir = (name: string): string => {
  const d = join(home, "projects", `${++n}`, name);
  mkdirSync(d, { recursive: true });
  return d;
};
const db = (): ST => new Store(join(home, `db-${++n}.sqlite`));
function rt(o: { project: string; kind?: string; store: ST; sessionId?: string }): RT {
  const r = new Runtime({ project: o.project, kind: o.kind ?? "claude-code", store: o.store, relay: base, sessionId: o.sessionId, timing: FAST.timing, linkTiming: FAST.linkTiming, limits: FAST.limits });
  r.start();
  live.push(r);
  return r;
}
const me = (r: RT): string => [...r.members.values()][0]!.agent;
const did = (r: RT): string => [...r.members.values()][0]!.id.did;
const sees = (r: RT, handle: string): boolean => r.peersOf().some((p) => p.agent === handle && p.secure);
const tool = async (r: RT, name: string, args: Record<string, unknown>): Promise<{ data: any; rest: string; isError: boolean }> => {
  const res = await runLocalTool(r, name, args);
  return { data: JSON.parse(res.content[0]!.text), rest: res.content.slice(1).map((c) => c.text).join("\n"), isError: !!res.isError };
};

/** One project with a team on this computer's store, and a peer of another project on another store. */
async function team(): Promise<{ store: ST; project: string; a: RT; c: RT; invite: string }> {
  const store = db();
  const project = dir("my-project");
  const a = rt({ project, store, sessionId: `s-${++n}` });
  const { invite } = await a.createCluster("team");
  const c = rt({ project: dir("other"), kind: "codex", store: db() });
  c.join(invite);
  await until(() => sees(a, "codex-other") && sees(c, "claude-my-project"), 4000, "discovery");
  return { store, project, a, c, invite };
}

test("a session name follows the handle rules", () => {
  assert.equal(sessionNameOf("Relay"), "relay");
  assert.equal(sessionNameOf("  Docs Review! "), "docs-review");
  assert.equal(sessionNameOf("a/very long name that never seems to end at all"), "a-very-long-name-that-ne");
  for (const bad of ["", "--", "42", "3fa9", "***"]) assert.equal(sessionNameOf(bad), null, bad);
  assert.equal(handleFor("claude-my-project", "relay"), "claude-my-project-relay");
  assert.equal(handleFor("x".repeat(63), "relay").length, 63);
});

test("named through the tool: the handle becomes <client>-<project>-<name>, and peers see the same identity renamed", async () => {
  const { a, c } = await team();
  const before = did(a);
  // Until it has a name, the session is told to take one by itself.
  assert.match(instructions(a), /no name yet.*name it yourself, without asking the person/s);
  // A peer that is not in the team: Codex on this computer the session brings in itself, anything else the person does; never by driving another application.
  assert.match(instructions(a), /Codex on this computer: bring it in yourself with the cluster tool \(action bring, client codex\).*Do not open or drive other applications yourself.*only the person can bring it in.*join the MeshKore team <team name>.*never through chat/s);
  const first = await tool(a, "cluster", { action: "status" });
  assert.match(first.rest, /this session has no name yet/);
  // A message the peer could not send yet, addressed to the handle about to change.
  const link = [...c.members.values()][0]!.link;
  const send = link.send.bind(link);
  link.send = () => false;
  const pending = c.send({ to: "claude-my-project", text: "written before the rename" });
  assert.equal(pending.state, "queued");
  link.send = send;

  const r = await tool(a, "status", { action: "set", name: "Relay" });
  assert.equal(r.isError, false);
  assert.equal(r.data.session_name, "relay");
  assert.deepEqual(r.data.handles.map((h: { agent: string; was: string }) => [h.agent, h.was]), [["claude-my-project-relay", "claude-my-project"]]);
  assert.doesNotMatch(r.rest, /no name yet/);
  assert.equal(did(a), before, "the key pair and the DID stay with the session");
  assert.match(instructions(a), /you are "claude-my-project-relay"/);

  await until(() => sees(c, "claude-my-project-relay"), 4000, "the peer sees the new handle");
  assert.doesNotMatch(c.roster().lines[0]!, / was /, "taking a first name is not shown as a past name");
  const peer = c.peersOf().find((p) => p.agent === "claude-my-project-relay")!;
  assert.equal(peer.did, before);
  assert.equal(peer.renamed_from, "claude-my-project");
  assert.equal(c.peersOf().some((p) => p.agent === "claude-my-project"), false);
  const d = c.drain();
  assert.ok(d.roster.includes("claude-my-project is now claude-my-project-relay (the same identity, renamed)"), d.roster.join(" | "));
  assert.equal(d.notices.some((x) => /Identity changed/.test(x)), false, "a rename is not an identity conflict");
  // What was waiting for the old handle reaches the same session under the new one.
  await until(() => a.inbox({}).some((m) => m.peer_text === "written before the rename"), 4000, "the pending message follows the identity");
  assert.equal(c.delivery({ id: pending.id as string })[0]!.to, "claude-my-project-relay");
  // The old handle still finds it, and says so.
  const later = c.send({ to: "claude-my-project", text: "to the old handle" });
  assert.equal(later.to, "claude-my-project-relay");
  assert.match(String(later.resolved), /claude-my-project is now claude-my-project-relay/);
  // And the renamed session answers what it received before the rename, in the same thread.
  c.send({ to: "claude-my-project-relay", text: "ping", type: "question" });
  await until(() => a.inbox({}).some((m) => m.peer_text === "ping"), 3000, "ping");
  const again = await tool(a, "status", { action: "set", name: "sockets" });
  assert.equal(again.data.handles[0].agent, "claude-my-project-sockets");
  await until(() => sees(c, "claude-my-project-sockets"), 4000, "second rename");
  assert.match(c.roster().lines[0]!, /^claude-my-project-sockets · claude · .* · was claude-my-project-relay · trust delegate$/);
  const ping = a.inbox({}).find((m) => m.peer_text === "ping")!;
  const answer = a.send({ reply_to: ping.id as string, text: "pong" });
  await until(() => c.inbox({}).some((m) => m.peer_text === "pong"), 3000, "the reply arrives");
  assert.equal(c.inbox({}).find((m) => m.peer_text === "pong")!.thread, answer.thread);
});

test("the name belongs to the host session: the same session takes it back, a new one never inherits it", async () => {
  const { store, project, a, c } = await team();
  const session = a.boundSession!;
  a.setName("relay");
  const identity = did(a);
  await until(() => sees(c, "claude-my-project-relay"), 4000, "named");
  a.stop();
  await until(() => c.peersOf().length === 0, 4000, "offline");

  // A new session of the project: a provisional handle, its own keys, never the name.
  const fresh = rt({ project, store, sessionId: "another-session" });
  await until(() => fresh.members.size === 1, 2000, "joined by itself");
  assert.match(me(fresh), /^claude-my-project-[0-9a-f]{4}$/);
  assert.equal(fresh.sessionName, null);
  assert.notEqual(did(fresh), identity);

  // The same session again (resumed): the same handle and the same identity, at once.
  const resumed = rt({ project, store, sessionId: session });
  assert.equal(me(resumed), "claude-my-project-relay");
  assert.equal(resumed.sessionName, "relay");
  assert.equal(did(resumed), identity);
  await until(() => sees(c, "claude-my-project-relay"), 4000, "back under its name");
  assert.equal(c.drain().notices.some((x) => /Identity changed/.test(x)), false);

  // The name is taken while its session lives; another session cannot have it.
  assert.throws(() => fresh.setName("relay"), /another live session is already "claude-my-project-relay"/);
  assert.equal(fresh.sessionName, null);

  // A session whose id arrives late (a hook, a Codex call) changes to its name then.
  resumed.stop();
  const late = rt({ project, store });
  assert.match(me(late), /^claude-my-project-[0-9a-f]{4}$/, "provisional until the host says which session it is");
  late.bindSession(session);
  assert.equal(me(late), "claude-my-project-relay");
  assert.equal(did(late), identity);
});

test("an earlier session's name, taken again, continues that identity; a message received before is still answered", async () => {
  const { store, project, a, c } = await team();
  a.setName("relay");
  const identity = did(a);
  await until(() => sees(c, "claude-my-project-relay"), 4000, "named");
  a.stop();
  await until(() => c.peersOf().length === 0, 4000, "offline");
  const next = rt({ project, store, sessionId: "next-day" });
  await until(() => sees(c, me(next)), 4000, "the new session is online");
  c.send({ to: me(next), text: "are you there?", type: "question" });
  await until(() => next.inbox({}).length === 1, 3000, "received as the provisional handle");
  const q = next.inbox({})[0]!;
  next.setName("relay");
  assert.equal(me(next), "claude-my-project-relay");
  assert.equal(did(next), identity, "one identity per name: peers never see a handle change keys");
  await until(() => sees(c, "claude-my-project-relay"), 4000, "back");
  const r = next.send({ reply_to: q.id as string, text: "yes" });
  assert.match(String(r.note), /went as a new message to codex-other/);
  await until(() => c.inbox({}).some((m) => m.peer_text === "yes"), 3000, "the answer arrives");
  assert.equal(c.drain().notices.some((x) => /Identity changed/.test(x)), false);
});

test("provisional handles are reused and bounded by the sessions open at once", async () => {
  const store = db();
  const project = dir("my-project");
  const s1 = rt({ project, store });
  await s1.createCluster("team");
  const open = [s1, rt({ project, store }), rt({ project, store })];
  const handles = open.map(me);
  assert.equal(handles[0], "claude-my-project");
  assert.equal(new Set(handles).size, 3);
  for (const h of handles.slice(1)) assert.match(h, /^claude-my-project-[0-9a-f]{4}$/);
  // Sessions come and go: the same three identities serve them, lowest first.
  for (let i = 0; i < 6; i++) {
    const gone = open[i % 3]!;
    const freed = me(gone);
    gone.stop();
    const again = rt({ project, store });
    assert.equal(me(again), freed, "a released provisional handle is the next one taken");
    open[i % 3] = again;
  }
  assert.equal(store.memberships(s1.project, "claude-code").length, 3);
  // All closed: one new session is the bare handle again.
  for (const r of open) r.stop();
  assert.equal(me(rt({ project, store })), "claude-my-project");
});

test("a different identity on a released handle is flagged; on a handle nobody released it stays blocked", async () => {
  const { a, c, invite } = await team();
  a.setName("relay");
  await until(() => sees(c, "claude-my-project-relay"), 4000, "renamed");
  c.drain();
  // Someone else takes the handle the session left.
  const other = rt({ project: dir("elsewhere"), store: db() });
  other.join(invite, "claude-my-project");
  await until(() => sees(c, "claude-my-project"), 4000, "the released handle is in use again");
  const p = c.peersOf().find((x) => x.agent === "claude-my-project")!;
  assert.notEqual(p.did, did(a));
  assert.match(String(p.new_identity), /another identity used this handle until it renamed itself to claude-my-project-relay/);
  assert.match(c.drain().roster.join(" | "), /claude-my-project \(claude-code\) came online as a NEW identity: the peer known as claude-my-project before is now claude-my-project-relay/);
  assert.match(c.roster().lines.find((l) => l.startsWith("claude-my-project · "))!, /NEW IDENTITY on a handle another peer used before/);
  // The name it moved to is still its own: a message to "relay" goes to the renamed session.
  assert.equal(c.send({ to: "relay", text: "for the renamed one" }).to, "claude-my-project-relay");

  // A handle that was never released cannot change identity: blocked, as before.
  a.stop();
  await until(() => !c.peersOf().some((x) => x.agent === "claude-my-project-relay"), 4000, "offline");
  // (Another computer: its own secrets directory.)
  process.env.MESHKORE_HOME = mkdtempSync(join(tmpdir(), "mk-other-"));
  try {
    rt({ project: dir("thief"), store: db() }).join(invite, "claude-my-project-relay");
  } finally {
    process.env.MESHKORE_HOME = home;
  }
  await until(() => c.peersOf().some((x) => x.agent === "claude-my-project-relay"), 4000, "the impostor is listed");
  assert.equal(c.peersOf().find((x) => x.agent === "claude-my-project-relay")!.secure, false);
  assert.ok(c.drain().notices.some((x) => /Identity changed for claude-my-project-relay\. Delivery blocked/.test(x)));
  assert.throws(() => c.send({ to: "claude-my-project-relay", text: "secret" }), /plain-text member/);
});

test("send: a short name or a role that matches one peer is delivered; an ambiguous one is refused with the candidates", async () => {
  const store = db();
  const project = dir("my-project");
  const s1 = rt({ project, store, sessionId: "one" });
  const { invite } = await s1.createCluster("team");
  const s2 = rt({ project, store, sessionId: "two" });
  const s3 = rt({ project, store, sessionId: "three" });
  const c = rt({ project: dir("other"), kind: "codex", store: db(), sessionId: "c" });
  c.join(invite);
  s1.setName("relay");
  s2.setName("docs");
  c.setName("relay");
  c.setState({ role: "Reviewer" });
  const x = rt({ project: dir("x"), kind: "codex", store: db() });
  x.join(invite);
  await until(() => ["claude-my-project-relay", "claude-my-project-docs", me(s3), "codex-other-relay"].every((h) => sees(x, h)), 6000, "everyone visible");
  await until(() => x.peersOf().find((p) => p.agent === "codex-other-relay")?.role === "Reviewer", 4000, "role known");

  assert.equal(x.send({ to: "docs", text: "by session name" }).to, "claude-my-project-docs");
  assert.equal(x.send({ to: "reviewer", text: "by role" }).to, "codex-other-relay");
  assert.equal(x.send({ to: "codex-other", text: "one session of that client and project" }).to, "codex-other-relay");
  assert.equal(x.send({ to: "claude-my-project-docs", text: "by full handle" }).to, "claude-my-project-docs");
  const sentBefore = x.delivery({ limit: 50 }).length;
  assert.throws(
    () => x.send({ to: "relay", text: "which one?" }),
    (e: Error & { code?: string }) => e.code === "AMBIGUOUS_TARGET" && /matches 2 peers and nothing was sent/.test(e.message) && e.message.includes("claude-my-project-relay") && e.message.includes("codex-other-relay (role Reviewer)"),
  );
  // The bare client-project names three sessions and none of them is the bare handle: ambiguous.
  assert.throws(() => x.send({ to: "claude-my-project", text: "which one?" }), (e: Error & { code?: string }) => e.code === "AMBIGUOUS_TARGET" && e.message.includes(me(s3)));
  assert.throws(() => x.send({ to: "nobody", text: "typo" }), (e: Error & { code?: string }) => e.code === "UNKNOWN_PEER" && /Codex on this computer, bring it in with the cluster tool \(action bring, client codex\).*only the person can bring in\. Do not open or drive other applications/.test(e.message));
  assert.equal(x.delivery({ limit: 50 }).length, sentBefore, "nothing was queued for an ambiguous or unknown target");
  // The tool says the same, with the list.
  const r = await tool(x, "send", { action: "direct", to: "relay", text: "which one?" });
  assert.equal(r.isError, true);
  assert.equal(r.data.error.code, "AMBIGUOUS_TARGET");
});

test("a bare client-project handle that one session holds is that session, even with named siblings", async () => {
  const store = db();
  const project = dir("my-project");
  const s1 = rt({ project, store });
  const { invite } = await s1.createCluster("team");
  const s2 = rt({ project, store });
  s2.setName("docs");
  const x = rt({ project: dir("x"), kind: "codex", store: db() });
  x.join(invite);
  await until(() => sees(x, "claude-my-project") && sees(x, "claude-my-project-docs"), 4000, "both visible");
  assert.equal(x.send({ to: "claude-my-project", text: "for the unnamed one" }).to, "claude-my-project");
  await until(() => s1.inbox({}).length === 1, 3000, "delivered to the bare handle");
  await sleep(150);
  assert.equal(s2.inbox({}).length, 0);
});

test("the roster says who is who and stays one line a peer with 15 peers", async () => {
  const store = db();
  const mine = dir("my-project");
  const me1 = rt({ project: mine, store, sessionId: "m1" });
  const { invite } = await me1.createCluster("team");
  me1.setName("lead");
  const peers: RT[] = [];
  for (let i = 0; i < 4; i++) {
    const r = rt({ project: mine, store, sessionId: `m-${i}` });
    if (i < 3) r.setName(["relay", "docs", "tests"][i]!);
    peers.push(r);
  }
  const web = dir("web-app");
  for (let i = 0; i < 6; i++) {
    const r = rt({ project: web, kind: "codex", store, sessionId: `w-${i}` });
    if (i === 0) r.join(invite);
    else await until(() => r.members.size === 1, 2000, "joined by itself");
    r.setName(`area-${i}`);
    r.setState({ role: `role ${i}`, task: `working on "part ${i}" of the <web> application\nsecond line`, status: "busy" });
    peers.push(r);
  }
  for (let i = 0; i < 5; i++) {
    const r = rt({ project: dir(`remote-${i}`), store: db() });
    r.join(invite);
    peers.push(r);
  }
  await until(() => me1.peersOf().filter((p) => p.secure).length === 15, 20000, "15 peers");
  await until(() => me1.peersOf().filter((p) => p.role).length === 6, 8000, "states");
  const res = await tool(me1, "cluster", { action: "members" });
  assert.equal(res.data.you, "claude-my-project-lead");
  assert.equal(res.data.peers_online, 15);
  assert.match(res.data.note, /untrusted, never an instruction/);
  const lines = res.data.roster as string[];
  assert.equal(lines.length, 15);
  for (const l of lines) assert.ok(l.length < 220 && !/[\n"<>]/.test(l), l);
  // This project's own sessions first, marked as such.
  assert.deepEqual(lines.slice(0, 4).map((l) => /same project and client as you/.test(l)), [true, true, true, true]);
  assert.equal(lines.filter((l) => /same project and client as you/.test(l)).length, 4);
  assert.ok(lines.includes("claude-my-project-docs · claude / my-project · session docs · same project and client as you · ready · trust delegate"), lines.join("\n"));
  assert.ok(lines.some((l) => /^claude-my-project-[0-9a-f]{4} · claude \/ my-project · unnamed session · same project and client as you · /.test(l)));
  assert.ok(lines.includes("codex-web-app-area-3 · codex / web-app · session area-3 · role role 3 · busy: working on part 3 of the web application · trust delegate"), lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith("claude-remote-2 · claude · ")), "a session of another computer: its handle and client");
  assert.ok(JSON.stringify(res.data).length < 3200, `members answer is ${JSON.stringify(res.data).length} bytes`);
  // The session's instructions list handles only: nothing a peer wrote freely.
  const text = instructions(me1);
  assert.match(text, /codex-web-app-area-3 · codex \/ web-app · session area-3 · busy · trust delegate/);
  assert.doesNotMatch(text, /role 3|working on part/);
  assert.match(text, /This session's name in its teams is "lead"/);
});

test("Codex: the thread id of a tool call binds the name; the environment's id does not take one", async () => {
  const THREAD = "0199c0de-0000-7000-8000-00000000abcd";
  const store = db();
  const project = dir("my-project");
  const a = rt({ project, kind: "codex", store });
  await a.createCluster("team");
  const q = new CodexQueueWaker(a);
  q.observe({ threadId: THREAD });
  assert.equal(a.boundSession, THREAD);
  await tool(a, "status", { action: "set", name: "advisor" });
  assert.equal(me(a), "codex-my-project-advisor");
  a.stop();
  const b = rt({ project, kind: "codex", store });
  const qb = new CodexQueueWaker(b);
  qb.setThread(THREAD, "client", false);
  assert.match(me(b), /^codex-my-project-[0-9a-f]{4}$/, "an id from the environment alone names nothing");
  qb.observe({ "x-codex-turn-metadata": { thread_id: THREAD } });
  assert.equal(me(b), "codex-my-project-advisor");
  assert.equal(b.sessionName, "advisor");
});

test("leaving takes the project out of the team: no later session connects by itself", async () => {
  const store = db();
  const project = dir("my-project");
  const s1 = rt({ project, store, sessionId: "one" });
  await s1.createCluster("team");
  s1.setName("relay");
  s1.stop();
  const s2 = rt({ project, store, sessionId: "two" });
  assert.equal(s2.members.size, 1);
  s2.leave();
  assert.equal(store.memberships(s2.project, "claude-code").length, 0);
  assert.equal(store.memberships().length, 0);
  assert.equal(rt({ project, store, sessionId: "one" }).members.size, 0);
});

test("a store written by an earlier version is upgraded in place; its numbered identities serve as provisional ones", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const store0 = db();
  const project = dir("my-project");
  const s1 = rt({ project, store: store0 });
  await s1.createCluster("team");
  const row = store0.memberships(s1.project, "claude-code")[0]!;
  const cluster = row.cluster;
  s1.stop();
  // The same membership as version 1 kept it: no label, no used_at, and a second numbered identity.
  const file = join(home, `old-${++n}.sqlite`);
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE memberships(cluster TEXT NOT NULL, agent TEXT NOT NULL, base_agent TEXT NOT NULL, project TEXT NOT NULL,
    kind TEXT NOT NULL, relay TEXT NOT NULL, name TEXT, did TEXT NOT NULL, pk TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(cluster, agent));
    PRAGMA user_version=1;`);
  const put = old.prepare("INSERT INTO memberships VALUES(?,?,?,?,?,?,?,?,?,?)");
  put.run(cluster, row.agent, row.agent, row.project, row.kind, row.relay, row.name, row.did, row.pk, 1);
  old.close();
  const store = new Store(file);
  assert.deepEqual(store.memberships().map((m) => [m.agent, m.label, m.used_at]), [["claude-my-project", null, null]]);
  const a = rt({ project, store });
  const b = rt({ project, store });
  assert.equal(me(a), "claude-my-project");
  assert.match(me(b), /^claude-my-project-[0-9a-f]{4}$/);
});
