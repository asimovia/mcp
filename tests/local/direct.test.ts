// AC-45 · mode 3, local direct: two runtimes converse through the hub one of them
// serves, with every outbound network path trapped; failover; invite marker.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, statSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import { FAST, isolate, until } from "./helpers.js";
const home = isolate();

// ── the network is off: any attempt to leave the machine is recorded and fails ──
const outbound: string[] = [];
const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  // net.connect() passes its normalized [options, callback] array as the first argument.
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  const o = first as { path?: string; port?: number; host?: string } | string | number;
  const isPath = (typeof o === "object" && o !== null && typeof o.path === "string") || (typeof o === "string" && isNaN(Number(o)));
  if (!isPath) {
    outbound.push(`tcp ${JSON.stringify(o)}`);
    throw new Error("network disabled in this test");
  }
  return (realConnect as (...a: unknown[]) => net.Socket).apply(this, args);
} as typeof net.Socket.prototype.connect;
const trap = (what: string) => (...a: unknown[]) => {
  outbound.push(`${what} ${String(a[0]).slice(0, 80)}`);
  throw new Error("network disabled in this test");
};
(globalThis as { fetch: unknown }).fetch = trap("fetch");
(tls as { connect: unknown }).connect = trap("tls.connect");
(http as { request: unknown }).request = trap("http.request");
(https as { request: unknown }).request = trap("https.request");
(dns as { lookup: unknown }).lookup = trap("dns.lookup");
process.env.MESHKORE_RELAY = "https://relay.invalid"; // would be used if anything fell back to mode 1

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { parseInvite, formatInvite } = await import("../../src/local/protocol/invite.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");

type RT = InstanceType<typeof Runtime>;
const live: RT[] = [];
const children: { kill(sig?: NodeJS.Signals): boolean }[] = [];
after(() => {
  for (const r of live) r.stop();
  for (const c of children) c.kill("SIGKILL");
});
let n = 0;
function rt(kind: string, transport: "direct" | undefined = "direct"): RT {
  const d = join(home, "p", String(++n));
  mkdirSync(d, { recursive: true });
  // One shared store file: the machine's state directory, as separate processes would share it.
  const r = new Runtime({ project: d, kind, store: new Store(join(home, "collab.db")), transport, ...FAST });
  r.start();
  live.push(r);
  return r;
}

test("invite marker: mode 1 unchanged, l = daemon, d = direct; unknown markers refused", () => {
  const base = { cluster: "c_0123456789abcdef0123", token: "ck_" + "ab".repeat(32), secret: Buffer.alloc(32, 7).toString("base64url") };
  const plain = formatInvite(base);
  assert.equal(plain.split(".").length, 4, "mode 1 invites keep the four parts");
  assert.equal(parseInvite(plain).transport, "relay");
  assert.equal(parseInvite(formatInvite({ ...base, transport: "daemon" })).transport, "daemon");
  const d = formatInvite({ ...base, transport: "direct" });
  assert.ok(d.endsWith(".d"));
  assert.deepEqual(parseInvite(d), { ...base, transport: "direct" });
  assert.throws(() => parseInvite(plain + ".x"), /unknown transport/);
});

test("two runtimes converse in mode 3 with the network disabled; nothing tries to leave the machine", async () => {
  const a = rt("claude-code");
  const created = await a.createCluster("solo", "claude-d");
  assert.equal(created.transport, "direct");
  assert.equal(parseInvite(created.invite).transport, "direct");
  const b = rt("codex", undefined); // a default-mode process: the invite decides
  b.join(created.invite, "codex-d");
  await until(() => a.peersOf().some((p) => p.secure) && b.peersOf().some((p) => p.secure), 5000, "discovery over the local hub");
  const woke: unknown[] = [];
  b.waker = { name: "fake", ready: () => true, deliver: async (x) => { woke.push(x); setImmediate(() => b.activationEnded()); return true; } };
  const s = a.send({ to: "codex-d", text: "port of the web app?" });
  await until(() => woke.length === 1, 4000, "wake");
  const r = b.send({ action: "reply", reply_to: woke.length ? ((woke[0] as { items: { id: string }[] }).items[0]!.id) : "", text: "5173" } as never);
  void r;
  await until(() => a.delivery({ id: s.id as string })[0]?.state === "responded", 4000, "reply");
  // The public network's tools answer with a clear error and make no request.
  const out = await runLocalTool(a, "search_agents", { query: "translation" });
  assert.equal(out.isError, true);
  assert.match(JSON.stringify(out.content), /local direct mode \(mode 3\)/);
  assert.deepEqual(outbound, [], "no outbound connection was attempted");
});

test("the hub socket is private: 0600 socket in a 0700 directory", async () => {
  const a = rt("claude-code");
  await a.createCluster("perm", "claude-perm");
  await until(() => [...a.members.values()][0]!.link.state === "ready", 3000, "ready");
  const hub = (a as unknown as { hub: { socket: string } | null }).hub ?? (live.find((r) => (r as unknown as { hub: { serving: boolean } | null }).hub?.serving) as unknown as { hub: { socket: string } }).hub;
  if (process.platform === "win32") return;
  assert.equal(statSync(hub.socket).mode & 0o777, 0o600);
  assert.equal(statSync(join(hub.socket, "..")).mode & 0o777, 0o700);
});

test("failover: when the serving process dies, another process serves and the links come back", async () => {
  // Nothing of this process may serve: stop the earlier tests' runtimes (the hub closes with the last one).
  for (const r of live.splice(0)) r.stop();
  await new Promise((r) => setTimeout(r, 200));
  // A separate process serves first (it creates the cluster), as another agent's MCP would.
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["--import", "tsx", join(import.meta.dirname, "fakes/direct-peer.ts"), join(home, "p", "child")], {
    stdio: ["ignore", "pipe", "inherit"], env: process.env,
  });
  children.push(child);
  let line = "";
  child.stdout!.on("data", (d) => (line += d));
  await until(() => line.includes("\n"), 15000, "child created the cluster");
  const { invite } = JSON.parse(line.trim()) as { invite: string };
  const b = rt("codex");
  b.join(invite, "codex-fo");
  await until(() => b.peersOf().some((p) => p.agent === "claude-child" && p.secure), 5000, "discovery across processes");
  assert.equal(live.some((r) => (r as unknown as { hub: { serving: boolean } | null }).hub?.serving && r === b), false, "the child serves, not us");
  child.kill("SIGKILL"); // no clean exit: the lock is left behind with a dead pid
  await until(() => (b as unknown as { hub: { serving: boolean } | null }).hub?.serving === true, 8000, "this process took over the hub");
  await until(() => [...b.members.values()].every((m) => m.link.state === "ready"), 5000, "re-dialed");
  assert.deepEqual(outbound, []);
});
