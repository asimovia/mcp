// Mode 2 · client side: clusters on the machine's MeshKore daemon (a fake one here,
// speaking the relay's contract), the `l` invite marker, and a clear error when it is missing.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { FAST, isolate, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { parseInvite } = await import("../../src/local/protocol/invite.js");

const daemon = new FakeRelay();
const daemonUrl = await daemon.start();
type RT = InstanceType<typeof Runtime>;
const live: RT[] = [];
after(async () => {
  for (const r of live) r.stop();
  await daemon.stop();
});
let n = 0;
function rt(kind: string, transport?: "daemon"): RT {
  const d = join(home, "p", String(++n));
  mkdirSync(d, { recursive: true });
  const r = new Runtime({ project: d, kind, store: new Store(join(home, `db-${n}.sqlite`)), relay: "http://127.0.0.1:9", transport, ...FAST });
  r.start();
  live.push(r);
  return r;
}

test("create and join on the local daemon: invite marked l, messages go through it, not the relay", async () => {
  process.env.MESHKORE_DAEMON = daemonUrl;
  const a = rt("claude-code", "daemon");
  const created = await a.createCluster("local", "claude-l");
  assert.equal(parseInvite(created.invite).transport, "daemon");
  assert.ok(created.invite.endsWith(".l"));
  assert.equal(daemon.created, 1, "the cluster was made by the daemon");
  const b = rt("codex"); // default mode: the invite decides
  const j = b.join(created.invite, "codex-l");
  assert.equal(j.transport, "daemon");
  await until(() => a.peersOf().some((p) => p.secure) && b.peersOf().some((p) => p.secure), 4000, "discovery via the daemon");
  const woke: unknown[] = [];
  b.waker = { name: "fake", ready: () => true, deliver: async (x) => { woke.push(x); setImmediate(() => b.activationEnded()); return true; } };
  a.send({ to: "codex-l", text: "hello over loopback" });
  await until(() => woke.length === 1, 4000, "wake");
  assert.ok(daemon.log.some((l) => l.from === "claude-l"), "the frame went through the daemon");
});

test("no daemon: creating says so with the way to install it; joining too", async () => {
  process.env.MESHKORE_DAEMON = "http://127.0.0.1:9";
  const a = rt("claude-code", "daemon");
  await assert.rejects(a.createCluster("x", "claude-nod"), /no MeshKore daemon answered at http:\/\/127\.0\.0\.1:9\. Install or start the daemon: https:\/\/api\.meshkore\.com\/v1\/standard\/companions\/daemon\.md/);
  process.env.MESHKORE_DAEMON = daemonUrl;
  const owner = rt("claude-code", "daemon");
  const { invite } = await owner.createCluster("y", "claude-y");
  process.env.MESHKORE_DAEMON = "http://127.0.0.1:9";
  const b = rt("codex");
  b.join(invite, "codex-nod");
  await assert.rejects(b.connectionState(parseInvite(invite).cluster), /Install or start the daemon/);
  assert.equal(b.members.size, 0, "the failed join left nothing behind");
  delete process.env.MESHKORE_DAEMON;
});
