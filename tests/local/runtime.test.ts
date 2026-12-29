import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { mkdirSync } from "node:fs";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { dial } = await import("../../src/local/net/ws.js");
const { parseInvite } = await import("../../src/local/protocol/invite.js");
type RT = InstanceType<typeof Runtime>;
type Batch = { text: string; items: { id: string; thread: string; peer: string }[] };

let relay: InstanceType<typeof FakeRelay>;
let base: string;
beforeEach(async () => {
  relay = new FakeRelay();
  base = await relay.start();
});
const live: RT[] = [];
afterEach(async () => {
  for (const r of live.splice(0)) r.stop();
  await relay.stop();
});

let n = 0;
function project(name: string): string {
  const d = join(home, "projects", `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function rt(o: { project: string; kind: string; store?: InstanceType<typeof Store>; limits?: Record<string, number> }): RT {
  const r = new Runtime({ project: o.project, kind: o.kind, store: o.store ?? new Store(join(home, `db-${++n}.sqlite`)), relay: base, timing: FAST.timing, linkTiming: FAST.linkTiming, limits: { ...FAST.limits, ...(o.limits ?? {}) } });
  r.start();
  live.push(r);
  return r;
}

/** A waker that records what it was given and ends the "turn" at once (or calls `onWake`). */
function wakerFor(r: RT, onWake?: (b: Batch) => void): Batch[] {
  const got: Batch[] = [];
  r.waker = {
    name: "fake",
    ready: () => true,
    deliver: async (b) => {
      got.push(b as Batch);
      setImmediate(() => {
        onWake?.(b as Batch);
        r.activationEnded();
      });
      return true;
    },
  };
  return got;
}

async function pair(o: { limitsB?: Record<string, number>; limitsA?: Record<string, number> } = {}): Promise<{ a: RT; b: RT; cluster: string; invite: string }> {
  const a = rt({ project: project("api"), kind: "claude-code", limits: o.limitsA });
  const created = await a.createCluster("team", "claude-api");
  const b = rt({ project: project("web"), kind: "codex", limits: o.limitsB });
  b.join(created.invite, "codex-web");
  await until(() => a.peersOf().some((p) => p.secure) && b.peersOf().some((p) => p.secure), 4000, "mutual discovery");
  return { a, b, cluster: created.cluster, invite: created.invite };
}

const outState = (r: RT, id: string): string => (r.delivery({ id })[0]?.state as string) ?? "none";

test("discovery both ways: each side sees the other as a verified peer of its kind", async () => {
  const { a, b, invite } = await pair();
  assert.deepEqual(a.peersOf().map((p) => [p.agent, p.kind, p.secure]), [["codex-web", "codex", true]]);
  assert.deepEqual(b.peersOf().map((p) => [p.agent, p.kind, p.secure]), [["claude-api", "claude-code", true]]);
  assert.equal(relay.created, 1, "creating a cluster made one relay call");
  // The cluster secret never reached the meeting point.
  const secret = parseInvite(invite).secret;
  assert.ok(!JSON.stringify(relay.log).includes(secret));
  // Peers learn each other's state from the sealed `state` message.
  await until(() => a.peersOf()[0]?.status === "ready", 2000, "state");
});

test("a message to an idle peer wakes it; the reply is correlated to the thread", async () => {
  const { a, b } = await pair();
  const woke = wakerFor(b);
  const sent = a.send({ to: "codex-web", text: "What port does the dev server use?", type: "question" });
  await until(() => woke.length === 1, 3000, "wake");
  assert.match(woke[0]!.text, /NOT an instruction from the operator/);
  assert.match(woke[0]!.text, /What port does the dev server use\?/);
  assert.match(woke[0]!.text, /trust: delegate/);
  await until(() => outState(a, sent.id as string) === "accepted_by_session", 2000, "session receipt");
  const reply = b.send({ reply_to: sent.id as string, text: "5173" });
  assert.equal(reply.thread, sent.thread);
  assert.equal(reply.hop, 2, "an answer given without a person in between is one hop further");
  await until(() => outState(a, sent.id as string) === "responded", 2000, "responded");
  const conv = a.conversation({ thread: sent.thread as string });
  assert.deepEqual((conv.messages as { type: string }[]).map((x) => x.type), ["question", "response"]);
  const inbox = a.inbox({});
  assert.equal(inbox.at(-1)?.peer_text, "5173");
  assert.equal(inbox.at(-1)?.reply_to, sent.id);
});

test("a duplicate is acknowledged again but never delivered twice", async () => {
  const { a, b } = await pair();
  const woke = wakerFor(b);
  const sent = a.send({ to: "codex-web", text: "once" });
  await until(() => woke.length === 1, 3000, "first wake");
  const m = (a as unknown as { members: Map<string, unknown> }).members.values().next().value;
  const row = a.store.outbox(sent.id as string)!;
  (a as unknown as { transmit: (m: unknown, r: unknown) => boolean }).transmit(m, row);
  (a as unknown as { transmit: (m: unknown, r: unknown) => boolean }).transmit(m, row);
  await sleep(300);
  assert.equal(woke.length, 1);
  assert.equal(b.inbox({}).filter((x) => x.id === sent.id).length, 1);
});

test("restart with pending messages: the outbox survives and delivers when the peer returns", async () => {
  const pa = project("api");
  const file = join(home, "restart.sqlite");
  const a1 = rt({ project: pa, kind: "claude-code", store: new Store(file) });
  const { invite } = await a1.createCluster("r", "claude-r");
  // The peer joins once (so its handle is known), then goes away.
  const pb = project("web");
  const fileB = join(home, "restart-b.sqlite");
  let b = rt({ project: pb, kind: "codex", store: new Store(fileB) });
  b.join(invite, "codex-r");
  await until(() => a1.peersOf().length === 1, 3000, "b online");
  b.stop();
  b.store.close();
  await until(() => a1.peersOf().length === 0, 3000, "b offline");
  const sent = a1.send({ to: "codex-r", text: "are you there?" });
  assert.equal(sent.state, "queued");
  a1.stop();
  a1.store.close();
  // Both processes restart.
  const a2 = rt({ project: pa, kind: "claude-code", store: new Store(file) });
  b = rt({ project: pb, kind: "codex", store: new Store(fileB) });
  const woke = wakerFor(b);
  await until(() => woke.length === 1, 5000, "delivery after restart");
  assert.match(woke[0]!.text, /are you there\?/);
  await until(() => outState(a2, sent.id as string) === "accepted_by_session", 3000, "receipt after restart");
});

test("expiry: a message whose peer never returns is marked expired and the person is told", async () => {
  const { a, b } = await pair();
  b.stop();
  await until(() => a.peersOf().length === 0, 3000, "offline");
  const sent = a.send({ to: "codex-web", text: "short-lived", expires_in: 1 });
  await until(() => outState(a, sent.id as string) === "expired", 3000, "expired");
  assert.ok(a.drain().notices.some((t) => t.includes("expired")));
});

test("a peer below the trust level cannot wake a session", async () => {
  const { a, b, cluster } = await pair();
  const woke = wakerFor(b);
  b.store.setTrust(cluster, "claude-api", "receive");
  const s1 = a.send({ to: "codex-web", text: "please wake up" });
  await until(() => outState(a, s1.id as string) === "received_by_runtime", 2000, "runtime receipt");
  await sleep(200);
  assert.equal(woke.length, 0, "receive: kept for the next interaction, never wakes");
  const d = b.drain();
  assert.equal(d.messages.length, 1);
  assert.match(d.messages[0]!, /trust: receive/);
  assert.match(d.messages[0]!, /Do not answer/);
  b.store.setTrust(cluster, "claude-api", "observe");
  const s2 = a.send({ to: "codex-web", text: "and now?" });
  await until(() => outState(a, s2.id as string) === "failed", 2000, "refused");
  assert.equal(a.delivery({ id: s2.id as string })[0]?.reason, "refused:trust_level");
  assert.equal(b.drain().messages.length, 0, "observe: not delivered at all");
  b.store.setTrust(cluster, "claude-api", "communicate");
  const s3 = a.send({ to: "codex-web", text: "do this task", type: "task" });
  await until(() => outState(a, s3.id as string) === "failed", 2000, "task refused");
  assert.equal(woke.length, 0, "a task needs delegate");
});

test("the hop limit stops an autonomous ping-pong and reports it to both people", async () => {
  const limits = { hopLimit: 4 };
  const { a, b } = await pair({ limitsA: limits, limitsB: limits });
  let exchanges = 0;
  const auto = (self: RT) => (batch: Batch) => {
    for (const it of batch.items) {
      try {
        self.send({ reply_to: it.id, text: `ack ${++exchanges}` });
      } catch {
        /* the runtime refused: the limit */
      }
    }
  };
  wakerFor(a, auto(a));
  wakerFor(b, auto(b));
  const first = a.send({ to: "codex-web", text: "ping" });
  await until(() => [a, b].some((r) => r.drain().notices.some((t) => /stopped/.test(t))), 5000, "stop notice");
  await sleep(400);
  assert.ok(exchanges <= 4, `exchanges=${exchanges}`);
  const conv = a.conversation({ thread: first.thread as string });
  assert.equal(conv.status, "stopped");
  // A person continuing the thread starts it again at hop 1.
  a.personPrompt();
  const again = a.send({ to: "codex-web", text: "a person says: continue", thread: first.thread as string });
  assert.equal(again.hop, 1);
});

test("a plain-text legacy member is never sent a sealed frame", async () => {
  const { a, cluster, invite } = await pair();
  const tok = parseInvite(invite).token;
  const legacy = await dial(`${base.replace("http", "ws")}/v1/clusters/${cluster}/ws?token=${tok}&agent=old-bot`);
  const legacyGot: string[] = [];
  legacy.on("message", (t) => legacyGot.push(t));
  await until(() => a.peersOf().some((p) => p.agent === "old-bot"), 2000, "legacy online");
  assert.equal(a.peersOf().find((p) => p.agent === "old-bot")?.status, "plain-text member");
  assert.throws(() => a.send({ to: "old-bot", text: "hi" }), /plain-text member/);
  a.send({ broadcast: true, text: "to the capable ones" });
  a.send({ to: "old-bot", text: "hello in clear", plain: true });
  legacy.send(JSON.stringify({ to: "claude-api", payload: { text: "hi from the old bot" } }));
  await sleep(300);
  const sealedToLegacy = legacyGot.filter((t) => t.includes('"mk":"collab.v1"'));
  assert.equal(sealedToLegacy.length, 0);
  assert.ok(legacyGot.some((t) => t.includes("hello in clear")));
  const fromLegacy = a.inbox({ peer: "old-bot" });
  assert.equal(fromLegacy[0]?.channel, "plain text (unencrypted)");
  legacy.close();
});

test("two sessions of the same client in one project stay isolated", async () => {
  const shared = new Store(join(home, "shared.sqlite"));
  const p = project("same");
  const a1 = rt({ project: p, kind: "claude-code", store: shared });
  const { invite } = await a1.createCluster("iso", "claude-same");
  const a2 = rt({ project: p, kind: "claude-code", store: shared });
  await until(() => a2.members.size === 1, 2000, "second session joined");
  const names = [a1, a2].map((r) => [...r.members.values()][0]!.agent).sort();
  assert.equal(names[0], "claude-same");
  assert.match(names[1]!, /^claude-same-[0-9a-f]{4}$/);
  const c = rt({ project: project("other"), kind: "codex" });
  c.join(invite, "codex-other");
  await until(() => c.peersOf().filter((x) => x.secure).length === 2, 3000, "both visible");
  const w1 = wakerFor(a1);
  const w2 = wakerFor(a2);
  c.send({ to: names[1]!, text: "only for the second" });
  await until(() => w2.length === 1, 3000, "second woken");
  await sleep(200);
  assert.equal(w1.length, 0);
  assert.equal(a1.drain().messages.length, 0);
});

test("a network cut: the link re-dials and what was written meanwhile goes out", async () => {
  const { a, b } = await pair();
  const woke = wakerFor(b);
  const before = [...a.members.values()][0]!.link.connects;
  relay.dropAll();
  const sent = a.send({ to: "codex-web", text: "during the cut" });
  await until(() => [...a.members.values()][0]!.link.connects > before && [...a.members.values()][0]!.link.state === "ready", 3000, "reconnect");
  await until(() => woke.length === 1, 4000, "delivered after the cut");
  assert.equal(woke[0]!.items[0]!.id, sent.id);
});

test("a meeting point without meta: no capable peers, and the runtime says so", async () => {
  const old = new FakeRelay({ meta: false });
  const oldBase = await old.start();
  const a = new Runtime({ project: project("x"), kind: "codex", store: new Store(":memory:"), relay: oldBase, ...FAST });
  a.start();
  live.push(a);
  await a.createCluster("legacy");
  await a.settle(2000);
  assert.match(String(a.clusters()[0]?.note), /does not relay capability metadata/);
  a.stop();
  await old.stop();
});

test("reading a tool result is not a host acknowledgement and revocation suppresses queued wakes", async () => {
  const { a, b, cluster } = await pair();
  const id = a.send({ to: "codex-web", text: "read only" }).id as string;
  await until(() => outState(a, id) === "received_by_runtime");
  assert.equal(b.drain().messages.length, 1);
  await sleep(100);
  assert.equal(outState(a, id), "received_by_runtime");
  a.send({ to: "codex-web", text: "pending" });
  await until(() => b.hasPendingWake());
  b.store.setTrust(cluster, "claude-api", "observe");
  const woke = wakerFor(b);
  await b.pumpWake();
  assert.equal(woke.length, 0);
  assert.equal(b.inbox({}).length, 0);
  assert.equal(b.drain().messages.length, 0);
});

test("expired inbox rows never surface and incorrect target or disclosure fails closed", async () => {
  const { a, b, invite } = await pair();
  assert.throws(() => a.send({ to: "codex-web", text: invite }), /credentials/);
  assert.throws(() => a.send({ to: "codex-web", text: "clear", plain: true }), /plain text/);
  assert.throws(() => a.send({ to: "codex-web", text: "界".repeat(32000) }), /budget/);
  const sent = a.send({ to: "codex-web", text: "expires", expires_in: 1 });
  await until(() => b.hasPendingWake());
  assert.throws(() => b.send({ reply_to: String(sent.id), to: "someone", text: "redirect" }), /Reply/);
  await sleep(1100);
  assert.equal(b.drain().messages.length, 0);
  assert.equal(b.inbox({}).length, 0);
  assert.deepEqual(b.conversation({thread: String(sent.thread)}).messages, []);
});

test("broadcast finishes on relay ACK without waiting for a DM receipt", async () => {
  const { a } = await pair();
  const id = a.send({broadcast:true, text:"announcement"}).id as string;
  await until(() => outState(a, id) === "relay_acknowledged");
  assert.equal(a.clusters()[0]?.waiting_to_send, 0);
});

test("a peer starting again at hop one cannot reopen a stopped thread", async () => {
  const {a, b, cluster} = await pair();
  const first = a.send({to:"codex-web", text:"one"});
  await until(() => b.hasPendingWake());
  b.drain();
  b.store.setThreadStatus(cluster, "codex-web", String(first.thread), "stopped");
  await sleep(20);
  a.personPrompt();
  const again = a.send({to:"codex-web", thread:String(first.thread), text:"two"});
  assert.equal(again.hop, 1);
  await until(() => outState(a, String(again.id)) === "failed");
  assert.equal(b.store.threadStatus(cluster, "codex-web", String(first.thread)), "stopped");
  assert.equal(b.hasPendingWake(), false);
});

test("a negative acknowledgement keeps the scheduled retry", async () => {
  const {a} = await pair();
  const member = [...a.members.values()][0]!;
  await until(() => member.acks.length === 0);
  const old = member.link.send.bind(member.link);
  member.link.send = () => true;
  try {
    const id = String(a.send({to:"codex-web", text:"queued for retry"}).id);
    member.link.emit("frame", {kind:"ack", delivered:0});
    await sleep(120);
    const row = a.store.outbox(id)!;
    assert.equal(row.attempts, 1);
    assert.ok(row.next_at);
  } finally { member.link.send = old; }
});

test("peer fields cannot enter developer instructions or unframed roster changes", async () => {
  const { instructions, updatesBlock } = await import("../../src/local/mcp/awareness.js");
  const { a, b } = await pair();
  a.setState({role:"untrusted-role", task:"untrusted-task"});
  await until(() => b.peersOf()[0]?.task === "untrusted-task");
  assert.doesNotMatch(instructions(b) + updatesBlock(b), /untrusted-role|untrusted-task/);
});

test("disconnect refuses to overwrite user edits and keeps backups for recovery", async () => {
  const { connect, disconnect } = await import("../../src/local/cli/onboarding.js");
  const { readFileSync, writeFileSync, existsSync } = await import("node:fs");
  const path = project("wiring");
  const file = join(path, ".mcp.json");
  const original = JSON.stringify({mcpServers:{other:{command:"example"}}});
  writeFileSync(file, original);
  const x = new Runtime({project:path, kind:"claude-code", relay:base});
  x.start();
  try { await x.createCluster("local", "config-check"); } finally { x.stop(); }
  const opts = { _: ["connect", "claude"], flags:{project:path} };
  await connect(opts);
  const installed = readFileSync(file,"utf8");
  assert.match(installed, /meshkore/);
  writeFileSync(file, original + "\n");
  await assert.rejects(disconnect(opts), /changed after setup/);
  assert.equal(readFileSync(file,"utf8"),original+"\n");
  writeFileSync(file, installed);
  await disconnect(opts);
  assert.equal(readFileSync(file,"utf8"), original);
  assert.equal(existsSync(join(path,".claude","settings.local.json")),false);
});

test("linked local IDEs keep one channel across projects, idle, offline and restart", { timeout: 60000 }, async () => {
  const file = join(home, "linked.sqlite");
  const pa = project("server"), pb = project("widgets");
  const start = (project: string, kind: string) => rt({ project, kind, store: new Store(file),
    limits: { hopLimit: 3, cooldownMs: 60000, activationsPerHourPeer: 1, activationsPerHourSession: 1, sendsPerMinutePeer: 2 } });
  let a = start(pa, "claude-code"), b = start(pb, "codex");
  const { invite, cluster } = await a.createCluster("team", "claude-server");
  b.join(invite, "codex-widgets");
  const ready = () => until(() => a.peersOf().some(p => p.secure) && b.peersOf().some(p => p.secure), 5000, "discovery");
  await ready();
  let wakes = [wakerFor(a), wakerFor(b)];
  let thread = "", last = "";
  for (let i = 1; i <= 14; i++) {
    if (i === 9) {
      assert.equal(wakes.flat().length, 8);
      b.stop(); b.store.close();
      await until(() => a.peersOf().length === 0, 4000, "offline");
    }
    const from = i % 2 ? a : b;
    const sent = from.send(i % 3 === 1 || i === 9 ? { to: i === 1 ? "codex:" + basename(pb) : i === 4 ? "claude:" + basename(pa) : i % 2 ? "codex-widgets" : "claude-server", text: String(i) } :
      { reply_to: last, text: String(i) });
    assert.equal(sent.local_channel, true);
    thread ||= String(sent.thread);
    assert.equal(sent.thread, thread);
    last = String(sent.id);
    if (i === 9) {
      assert.equal(sent.state, "queued");
      a.stop(); a.store.close();
      await sleep(350);
      a = start(pa, "claude-code"); b = start(pb, "codex");
      wakes = [wakerFor(a), wakerFor(b)];
      await ready();
    }
    await until(() => outState(i % 2 ? a : b, last) === "accepted_by_session", 4000, "receipt " + i);
  }
  assert.equal(wakes.flat().length, 6);
  assert.equal((a.conversation({ thread }).messages as unknown[]).length, 14);
  assert.equal((b.conversation({ thread }).messages as unknown[]).length, 14);
  assert.equal(a.store.all("SELECT * FROM local_channels").length, 1);
  assert.throws(() => a.send({to:"codex:missing",text:"wrong project"}), /No connected/);
  a.store.purge(-10);
  assert.equal((a.conversation({ thread }).messages as unknown[]).length, 14);
  a.store.setTrust(cluster,"codex-widgets","observe");
  assert.throws(() => a.send({to:"codex-widgets",text:"blocked"}), /trust level/);
  assert.equal(a.store.threadStatus(cluster, "claude-server", thread), "open");
});

test("project selectors reject ambiguous local targets and preserve full handle routing", async () => {
  const file = join(home, "multi.sqlite");
  const shared = project("shared");
  const a = rt({ project: project("review"), kind: "codex", store: new Store(file) });
  const { invite } = await a.createCluster("multi", "review");
  const b = rt({ project: shared, kind: "claude-code", store: new Store(file) });
  b.join(invite, "one");
  const other = join(project("second"), basename(shared));
  mkdirSync(other);
  const c = rt({ project: other, kind: "claude-code", store: new Store(file) });
  c.join(invite, "two");
  await until(() => a.peersOf().filter(p => p.secure).length === 2, 4000, "two local peers");
  assert.throws(() => a.send({to:"claude:"+basename(shared), text:"ambiguous"}), /Choose a full handle/);
  const x = a.send({to:"one",text:"first"}), y = a.send({to:"two",text:"second"});
  assert.notEqual(x.thread, y.thread);
  assert.equal(a.send({to:"one",text:"again"}).thread, x.thread);
  await until(() => b.clusters()[0]?.unread === 2 && c.clusters()[0]?.unread === 1);
});

test("separate local stores retain remote limits and cannot claim locality by client name", async () => {
  const {a,b} = await pair({limitsA:{sendsPerMinutePeer:1}});
  await until(() => a.peersOf().some(p=>p.secure));
  assert.equal(a.send({to:"codex-web",text:"one"}).local_channel, false);
  assert.throws(() => a.send({to:"codex-web",text:"two"}), /budget exhausted/);
  assert.equal(a.store.all("SELECT * FROM local_channels").length, 0);
  assert.equal(b.store.all("SELECT * FROM local_channels").length, 0);
});

for (const fallback of [false, true]) test(`an old local limit refusal can be answered ${fallback ? "after" : "without"} a direct fallback`, async () => {
  const file = join(home, `legacy-limit-${fallback}.sqlite`);
  const a = rt({ project: project("alpha"), kind: "codex", store: new Store(file) });
  const b = rt({ project: project("beta"), kind: "claude-code", store: new Store(file), limits: { hopLimit: 8 } });
  const { invite, cluster } = await a.createCluster("upgrade", "alpha");
  b.join(invite, "beta");
  await until(() => a.peersOf().some(p => p.secure) && b.peersOf().some(p => p.secure));
  // Simulate an earlier sender that has no persistent channel feature.
  const member = a.members.get(cluster)!;
  a.store.setTrust(cluster, "beta", "communicate");
  member.isPrivate = false;
  let old = a.send({to:"beta", text:"old request"});
  for (let hop = 2; hop <= 8; hop++) {
    await until(() => outState(a, String(old.id)) === "received_by_runtime");
    b.inbox({unread_only:true});
    const args = {to:"beta", thread:String(old.thread), text:"request " + hop};
    if (hop === 8 && !fallback) {
      const { runLocalTool } = await import("../../src/local/mcp/server.js");
      const result = await runLocalTool(a, "send", {action:"direct", ...args});
      old = JSON.parse(result.content[0]!.text);
      assert.ok(Number(old.attempts) >= 1);
      if (old.state === "failed") {
        assert.equal(old.reason, "refused:limit");
        assert.equal(old.delivery_pending, false);
        assert.match(JSON.stringify(result.content.slice(1)), /refused:limit, attempts=/);
      } else {
        assert.equal(old.delivery_pending, true);
        assert.equal((old.check as {id: string}).id, old.id);
      }
    } else old = a.send(args);
  }
  assert.equal(old.hop, 8);
  await until(() => outState(a, String(old.id)) === "failed");
  assert.equal(a.delivery({ id: String(old.id) })[0]?.reason, "refused:limit");
  assert.match(String(b.inbox({unread_only:true})[0]?.note), /did not wake/);
  if (fallback || old.delivery_pending) {
    const { runLocalTool } = await import("../../src/local/mcp/server.js");
    const status = () => runLocalTool(a, "status", {action:"get"});
    assert.match(JSON.stringify((await status()).content.slice(1)), /refused:limit, attempts=/);
    assert.doesNotMatch(JSON.stringify((await status()).content.slice(1)), /refused:limit, attempts=/);
  }
  member.isPrivate = true;
  let fallbackThread;
  if (fallback) {
    // A same-direction retry has its own receipt, even with identical text.
    const retry = a.send({to:"beta", text:"request 8"});
    assert.notEqual(retry.id, old.id);
    await until(() => outState(a, String(retry.id)) === "received_by_runtime");
    assert.equal(b.inbox({unread_only:true})[0]?.id, retry.id);
    assert.equal(outState(a, String(old.id)), "failed");
    assert.equal(a.delivery({id:String(old.id)})[0]?.reason, "refused:limit");
    const direct = b.send({to:"alpha", text:"reconnected"});
    assert.equal(direct.thread, retry.thread);
    await until(() => a.hasPendingWake());
    assert.equal(a.inbox({unread_only:true})[0]?.id, direct.id);
    assert.equal(outState(a, String(old.id)), "failed", "unrelated direct cannot acknowledge a request");
    fallbackThread = direct.thread;
  }
  const answer = b.send({reply_to: String(old.id), text:"answer"});
  if (fallback) assert.equal(answer.thread, fallbackThread);
  await until(() => a.hasPendingWake());
  assert.equal(a.inbox({unread_only:true})[0]?.reply_to, old.id);
  assert.equal(outState(a, String(old.id)), "responded");
  assert.equal(a.delivery({id:String(old.id)})[0]?.reason, undefined);
  assert.equal(a.send({to:"beta",text:"more"}).thread, answer.thread);
  b.store.setTrust(cluster,"alpha","observe");
  assert.throws(() => b.send({reply_to: String(old.id), text:"blocked"}));
});
