// The local direct hub (mode 3) classifies client frames exactly as the cloud relay
// (collab.v1 §3.1.1, api cluster-lib.ts parseClientFrame) and bounds its proof nonces
// like the relay (§9.1): same routing, same error details, same 429 when full.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { isolate, until } from "./helpers.js";
const home = isolate();

const { LocalHub, parseClientFrame } = await import("../../src/local/net/hub.js");
const { dial, UpgradeError } = await import("../../src/local/net/ws.js");
const { makeProof } = await import("../../src/local/net/link.js");
const { generateIdentity, signEd25519 } = await import("../../src/local/crypto/keys.js");

const CLUSTER = "c_" + "ab".repeat(10);
const sockPath = join(home, "hub.sock");
const hub = new LocalHub(() => true, undefined, 2);
await hub.listen(sockPath);
const open: { close(): void }[] = [];
after(async () => {
  for (const w of open) w.close();
  await hub.close();
});

const url = (q: Record<string, string>) => "ws://localhost/v1/clusters/" + CLUSTER + "/ws?" + new URLSearchParams({ token: "ck_x", ...q }).toString();
async function member(agent: string) {
  const ws = await dial(url({ agent }), { socketPath: sockPath, timeoutMs: 2000 });
  open.push(ws);
  const got: Record<string, unknown>[] = [];
  ws.on("message", (t) => got.push(JSON.parse(t)));
  return { ws, got };
}

test("frame classification matches the relay, case by case", () => {
  const ok = (m: string) => parseClientFrame(m) as { ok: true; to: unknown; payload: unknown };
  const err = (m: string) => (parseClientFrame(m) as { ok: false; detail: string }).detail;
  assert.deepEqual(ok("hello"), { ok: true, to: null, payload: "hello" }, "a bare string is a broadcast");
  assert.deepEqual(ok("[1,2]"), { ok: true, to: null, payload: [1, 2] });
  assert.match(err('[{"to":"b"}]'), /^invalid_to: nested recipient/);
  assert.deepEqual(ok('{"kind":"note","payload":{"x":1}}'), { ok: true, to: null, payload: { x: 1 } }, "kind beside a payload is routed");
  assert.deepEqual(ok('{"to":["b"],"payload":1}').to, "b", "a one-element list is a direct");
  assert.match(err('{"to":"","payload":1}'), /^invalid_to:/);
  assert.match(err('{"to":5,"payload":1}'), /^invalid_to:/);
  assert.match(err('{"to":[],"payload":1}'), /^empty_to:/);
  assert.match(err(JSON.stringify({ to: Array.from({ length: 2001 }, (_, i) => "h" + i), payload: 1 })), /^invalid_to: too many targets/);
  assert.equal(ok(JSON.stringify({ to: Array.from({ length: 2000 }, (_, i) => "h" + i), payload: 1 })).ok, true);
  assert.match(err('{"to":["b","c"],"payload":{"mk":"collab.v1","k":"dm"}}'), /^invalid_to: sealed direct messages require one recipient/);
  assert.match(err('{"payload":{"mk":"collab.v1","k":"dm"}}'), /^invalid_to: sealed direct/);
  assert.match(err('{"to": "b", "payload": '), /^invalid_json:/);
  assert.match(err('{"kind":"ready"}'), /^control_frame:/);
  assert.equal(ok('{"type":"note","text":"hi"}').ok, true, "control key with content is a message");
});

test("over the socket: bare strings and kind+payload are routed, long lists are not truncated, bad frames get the relay's errors", async () => {
  const a = await member("a");
  const b = await member("b");
  await until(() => a.got.some((f) => f.kind === "ready") && b.got.some((f) => f.kind === "ready"), 2000, "ready");
  const msgs = () => b.got.filter((f) => f.kind === "message");
  a.ws.send("hello");
  a.ws.send(JSON.stringify({ kind: "note", payload: { x: 1 } }));
  a.ws.send(JSON.stringify({ to: [...Array.from({ length: 80 }, (_, i) => "ghost" + i), "b"], payload: "late in the list" }));
  await until(() => msgs().length === 3, 2000, "three routed");
  assert.deepEqual(msgs().map((f) => f.payload), ["hello", { x: 1 }, "late in the list"]);
  a.ws.send(JSON.stringify({ to: ["b", "c"], payload: { mk: "collab.v1", k: "dm" } }));
  a.ws.send('{"to": "b", "payload": ');
  a.ws.send(JSON.stringify({ kind: "ready" }));
  await until(() => a.got.filter((f) => f.kind === "error").length === 3, 2000, "three errors");
  assert.deepEqual(a.got.filter((f) => f.kind === "error").map((f) => String(f.detail).split(":")[0]), ["invalid_to", "invalid_json", "control_frame"]);
  assert.equal(msgs().length, 3, "nothing refused was routed");
});

test("proof nonces are bounded: a full memory refuses joins with meta (429 join_rate_limited, retry_ms)", async () => {
  const meta = Buffer.from(JSON.stringify({ v: 1 })).toString("base64url");
  const join1 = async (agent: string) => {
    const id = generateIdentity();
    const proof = makeProof(CLUSTER, agent, (d) => signEd25519(id.secret.ed, d));
    try {
      const ws = await dial(url({ agent, did: id.did, meta, proof }), { socketPath: sockPath, timeoutMs: 2000 });
      open.push(ws);
      return "ok";
    } catch (e) {
      return e instanceof UpgradeError ? `${e.status} ${e.body}` : String(e);
    }
  };
  assert.equal(await join1("m1"), "ok");
  assert.equal(await join1("m2"), "ok");
  const third = await join1("m3");
  assert.match(third, /^429 .*join_rate_limited/);
  assert.match(third, /"retry_ms":10000/);
});
