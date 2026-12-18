// AC-7 · proof of possession at join: a fresh signed proof per attempt, takeover
// by the same identity (close 4001 → `replaced`, no ping-pong), clock window, replay.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { ClusterLink, makeProof } = await import("../../src/local/net/link.js");
const { dial, UpgradeError } = await import("../../src/local/net/ws.js");
const { signEd25519, generateIdentity } = await import("../../src/local/crypto/keys.js");
const { encodeMeta } = await import("../../src/local/crypto/seal.js");
const { unb64u } = await import("../../src/local/util/enc.js");

type RT = InstanceType<typeof Runtime>;
const relay = new FakeRelay();
const base = await relay.start();
const live: { stop(): void }[] = [];
const extra: InstanceType<typeof FakeRelay>[] = [];
after(async () => {
  for (const r of live) r.stop();
  await relay.stop();
  for (const r of extra) await r.stop();
});

let n = 0;
function rt(relayBase = base): RT {
  const d = join(home, "p", String(++n));
  mkdirSync(d, { recursive: true });
  const r = new Runtime({ project: d, kind: "codex", store: new Store(join(home, `db-${n}.sqlite`)), relay: relayBase, ...FAST });
  r.start();
  live.push(r);
  return r;
}
const member = (r: RT) => [...r.members.values()][0]!;

/** What a second process holding the same identity would open. */
function twin(r: RT, b = base) {
  const m = member(r);
  const l = new ClusterLink({
    base: b, cluster: m.cluster, token: m.secret.token, agent: m.agent, did: m.id.did,
    meta: encodeMeta(unb64u(m.secret.secret), m.cluster, m.agent, m.id.did, m.id.pk, m.row.kind, m.secret.ed),
    sign: (d) => signEd25519(m.secret.ed, d), timing: FAST.linkTiming,
  });
  live.push({ stop: () => l.close() });
  return l;
}

test("every attempt carries a fresh signed proof; reconnects too", async () => {
  const a = rt();
  await a.createCluster("p1", "codex-a");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  const before = relay.proofs.length;
  member(a).link.drop();
  await until(() => relay.proofs.length > before && member(a).link.state === "ready", 3000, "re-dial");
  const all = relay.proofs.slice(-2).map((p) => JSON.parse(Buffer.from(p, "base64url").toString()));
  assert.notEqual(all[0].n, all[1].n, "nonce changes per attempt");
  assert.equal(Buffer.from(all[1].n, "base64url").length, 16);
  assert.ok(Number.isInteger(all[1].ts));
});

test("takeover after an abrupt loss: the live process gets the name back; the stale socket is replaced", async () => {
  const a = rt();
  await a.createCluster("p2", "codex-b");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  // A stale socket of the same identity still holds the name at the relay (a crashed process's).
  const ghost = twin(a);
  ghost.start();
  await until(() => ghost.state === "ready" && member(a).link.state === "replaced", 3000, "ghost took over");
  ghost.drop(); // the crash: no close handshake reaches the ghost's side
  a.reconnect();
  await until(() => member(a).link.state === "ready", 3000, "taken back");
  assert.ok(a.drain().notices.some((t) => /Another process connected/.test(t)), "the person was told");
});

test("two processes with one identity do not push each other out in a loop", async () => {
  const a = rt();
  await a.createCluster("p3", "codex-c");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  const other = twin(a);
  other.start();
  await until(() => member(a).link.state === "replaced", 3000, "replaced");
  const count = () => relay.joins.filter((j) => j.agent === "codex-c").length;
  const c0 = count();
  await sleep(1200); // many backoff periods at FAST timing
  assert.equal(count(), c0, "no further join attempts by either side");
  assert.equal(other.state, "ready");
  assert.equal(member(a).link.state, "replaced");
  // The person asks: one swap, and the other side now stays put.
  a.reconnect();
  await until(() => member(a).link.state === "ready" && other.state === "replaced", 3000, "one swap");
  await sleep(600);
  assert.equal(count(), c0 + 1);
});

test("a clock outside the relay's window: not definitive, the person is told, retried slowly", async () => {
  let skew = 900;
  const r2 = new FakeRelay({ now: () => Math.floor(Date.now() / 1000) + skew });
  extra.push(r2);
  const b2 = await r2.start();
  const a = rt(b2);
  await a.createCluster("p4", "codex-d").catch(() => undefined);
  await until(() => member(a).link.detail.startsWith("proof_expired"), 3000, "expired");
  assert.equal(member(a).link.state === "refused", false);
  assert.ok(a.drain().notices.some((t) => /date and time/.test(t)));
  skew = 0;
  await until(() => member(a).link.state === "ready", 3000, "recovers once the clock agrees");
});

test("a replayed or forged proof is refused for good", async () => {
  const a = rt();
  const { cluster } = await a.createCluster("p5", "codex-e");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  const m = member(a);
  const used = relay.proofs.at(-1)!;
  const url = (proof: string) =>
    base.replace(/^http/, "ws") + `/v1/clusters/${cluster}/ws?` +
    new URLSearchParams({ agent: m.agent, token: m.secret.token, did: m.id.did, proof }).toString();
  const status = async (proof: string) => {
    try { (await dial(url(proof), { timeoutMs: 2000 })).close(); return "ok"; }
    catch (e) { return e instanceof UpgradeError ? `${e.status} ${e.body}` : String(e); }
  };
  assert.match(await status(used), /401.*proof_replayed/);
  const forged = makeProof(cluster, m.agent, () => "A".repeat(86));
  assert.match(await status(forged), /401.*proof_invalid/);
  const wrongAgent = makeProof(cluster, "someone-else", (d) => signEd25519(m.secret.ed, d));
  assert.match(await status(wrongAgent), /401.*proof_invalid/);
  // A link whose signatures do not verify ends `refused`, without retrying.
  const bad = new ClusterLink({ base, cluster, token: m.secret.token, agent: "codex-e2", did: m.id.did, meta: "", sign: () => "A".repeat(86), timing: FAST.linkTiming });
  live.push({ stop: () => bad.close() });
  bad.start();
  await until(() => bad.state === "refused", 2000, "refused");
  assert.equal(bad.detail, "proof_invalid");
});

test("another identity under the same name: 409, slow retry, a clear notice", async () => {
  const a = rt();
  await a.createCluster("p6", "codex-f");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  const m = member(a);
  const other = generateIdentity();
  const l = new ClusterLink({ base, cluster: m.cluster, token: m.secret.token, agent: "codex-f", did: other.did, meta: "", sign: (d) => signEd25519(other.secret.ed, d), timing: FAST.linkTiming });
  live.push({ stop: () => l.close() });
  l.start();
  await until(() => l.detail.startsWith("name_taken"), 3000, "409");
  assert.equal(l.state, "offline");
  assert.equal(m.link.state, "ready", "the holder keeps its name");
});

test("the relay's closed/replaced frame alone (no close code arrives) ends in replaced, without reconnecting", async () => {
  const r3 = new FakeRelay({ replaceNotice: "frame-only" });
  extra.push(r3);
  const b3 = await r3.start();
  const a = rt(b3);
  await a.createCluster("p7", "codex-g");
  await until(() => member(a).link.state === "ready", 3000, "ready");
  const other = twin(a, b3);
  other.start();
  await until(() => member(a).link.state === "replaced", 3000, "replaced by the frame");
  const joins = () => r3.joins.filter((j) => j.agent === "codex-g").length;
  const j0 = joins();
  await sleep(1000);
  assert.equal(joins(), j0, "no reconnect on its own");
  assert.equal(other.state, "ready");
  assert.ok(a.drain().notices.some((t) => /Another process connected/.test(t)));
});
