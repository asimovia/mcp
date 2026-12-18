// collab.v1 §3.3 and §9 (relay load rules, AC-38): the client paces its frames, sends its
// state as one group frame above 8 peers, reconnects with full-jitter backoff from 1 s
// capped at 30 s, honours `retry_ms`, and a flapping link does not reset its backoff.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { FakeRelay } = await import("./fakes/relay.js");
const { ClusterLink, backoffDelay, retryAfterMs, DEFAULT_TIMING } = await import("../../src/local/net/link.js");
const { Runtime } = await import("../../src/local/runtime/runtime.js");
const relay = new FakeRelay({ proof: false });
const base = await relay.start();
const live: { stop(): void }[] = [];
after(async () => {
  for (const r of live) r.stop();
  await relay.stop();
});

test("backoff: from 1 s doubling, capped at 30 s, full jitter; never under the relay's retry_ms", () => {
  assert.equal(DEFAULT_TIMING.backoffMinMs, 1000);
  assert.equal(DEFAULT_TIMING.backoffMaxMs, 30_000);
  const caps = [1, 2, 3, 4, 5, 6, 7, 12].map((a) => backoffDelay(a, DEFAULT_TIMING, false, null, 0.999999));
  assert.deepEqual(caps, [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  assert.equal(backoffDelay(3, DEFAULT_TIMING, false, null, 0), 50, "full jitter reaches (almost) zero");
  assert.equal(backoffDelay(1, DEFAULT_TIMING, false, 4500, 0.5), 4500, "retry_ms is a floor");
  assert.equal(retryAfterMs('{"error":"join_rate_limited","retry_ms":4500}'), 4500);
  assert.equal(retryAfterMs("not json"), null);
});

function rawLink(agent: string, cluster: string, token: string, timing: Record<string, number>) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const l = new ClusterLink({
    base, cluster, token, agent, did: "", meta: "", timing,
    sign: (d) => edSign(null, d, privateKey).toString("base64url"),
  });
  live.push({ stop: () => l.close() });
  return l;
}

async function cluster(): Promise<{ id: string; token: string }> {
  const r = await fetch(`${base}/v1/clusters`, { method: "POST", body: "{}" });
  const j = (await r.json()) as { cluster_id: string; token: string };
  return { id: j.cluster_id, token: j.token };
}

test("429 join_rate_limited with retry_ms: the next attempt waits at least that long", async () => {
  const c = await cluster();
  let refusals = 2;
  relay.onJoin = (a) => (a === "rl" && refusals-- > 0 ? { status: 429, body: { error: "join_rate_limited", retry_ms: 700 } } : undefined);
  const l = rawLink("rl", c.id, c.token, { backoffMinMs: 20, backoffMaxMs: 100 });
  l.start();
  await until(() => l.state === "ready", 5000, "ready after the refusals");
  const at = relay.attempts.filter((x) => x.agent === "rl").map((x) => x.at);
  assert.equal(at.length, 3);
  assert.ok(at[1]! - at[0]! >= 690 && at[2]! - at[1]! >= 690, `gaps ${at[1]! - at[0]!}, ${at[2]! - at[1]!}`);
  assert.equal(l.honouredRetryMs, 2);
  relay.onJoin = null;
});

test("a link accepted and dropped again keeps backing off: the relay's 10 joins a minute are not burnt", async () => {
  const c = await cluster();
  relay.onJoin = (a) => (a === "flap" ? "drop-after-ready" : undefined);
  const l = rawLink("flap", c.id, c.token, { backoffMinMs: 50, backoffMaxMs: 800, stableMs: 60_000 });
  l.start();
  await sleep(2500);
  relay.onJoin = null;
  l.close();
  const n = relay.attempts.filter((x) => x.agent === "flap").length;
  // Reset on every `ready`, 50 ms·jitter retries would make dozens; with growth to 800 ms, a handful.
  assert.ok(n <= 15, `${n} joins in 2.5 s`);
});

test("frames are paced: never more than the per-second and per-10-s allowance, none lost, in order", async () => {
  const c = await cluster();
  const l = rawLink("pacer", c.id, c.token, { framesPerSecond: 5, framesPer10s: 8 });
  l.start();
  await until(() => l.state === "ready", 3000, "ready");
  for (let i = 0; i < 12; i++) assert.equal(l.send({ to: "nobody", payload: { mk: "test", i } }), true);
  await sleep(1500);
  const mine = () => relay.log.filter((x) => x.from === "pacer");
  assert.equal(mine().length, 8, "the 10 s allowance");
  const times = mine().map((x) => x.at!);
  assert.ok(times[5]! - times[0]! >= 990, "no more than 5 in a second");
  assert.deepEqual(mine().map((x) => ((x.frame as { payload: { i: number } }).payload.i)), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test("the initial state goes as ONE group frame to the handles when there are more than 8 peers", async () => {
  const peers: InstanceType<typeof Runtime>[] = [];
  const mk = (i: number) => {
    const d = join(home, "p", `g${i}`);
    mkdirSync(d, { recursive: true });
    const r = new Runtime({ project: d, kind: "codex", relay: base, ...FAST });
    r.start();
    live.push(r);
    return r;
  };
  const owner = mk(0);
  const { invite } = await owner.createCluster("big", "m0");
  peers.push(owner);
  for (let i = 1; i < 10; i++) {
    const r = mk(i);
    r.join(invite, `m${i}`);
    peers.push(r);
  }
  await until(() => peers.every((p) => p.peersOf().filter((x) => x.secure).length === 9), 15000, "10 members see each other");
  await sleep(500);
  const late = mk(10);
  late.setState({ status: "busy", task: "reviewing" });
  late.join(invite, "m10");
  await until(() => peers.every((p) => p.peersOf().find((x) => x.agent === "m10")?.status === "busy"), 8000, "everyone has m10's state");
  const m = [...(late as unknown as { members: Map<string, { stateFrames: { dm: number; grp: number } }> }).members.values()][0]!;
  assert.deepEqual(m.stateFrames, { dm: 0, grp: 1 }, "one group frame, no per-peer directs");
  const frame = relay.log.find((x) => x.from === "m10" && Array.isArray((x.frame as { to?: unknown }).to))!.frame as { to: string[] };
  assert.equal(frame.to.length, 10);
  // A later change, owed to 10 peers whose spacing ends at different times, is still one group frame.
  const o = [...(owner as unknown as { members: Map<string, { stateFrames: { dm: number; grp: number } }> }).members.values()][0]!;
  const before = { ...o.stateFrames };
  owner.setState({ status: "blocked", task: "waiting on review" });
  await until(() => [...peers.slice(1), late].every((p) => p.peersOf().find((x) => x.agent === "m0")?.status === "blocked"), 8000, "everyone has m0's new state");
  assert.deepEqual(o.stateFrames, { dm: before.dm, grp: before.grp + 1 });
});
