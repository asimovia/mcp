// A relay refusal reaches the person in plain words with when to retry (never a retry loop on
// create), under its own error code; every request to the relay identifies the client as
// meshkore-mcp/<version> and nothing more.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { isolate, until } from "./helpers.js";
isolate();

const { createCluster, relayRefusal, RelayRefused, USER_AGENT } = await import("../../src/local/net/relay-api.js");
const { ClusterLink } = await import("../../src/local/net/link.js");
const { SERVER_VERSION } = await import("../../src/config.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");

const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = [];
let reply: { status: number; headers: Record<string, string>; body: string } = { status: 429, headers: {}, body: "" };
const srv = createServer((req, res) => {
  seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
  res.writeHead(reply.status, { "content-type": "application/json", ...reply.headers });
  res.end(reply.body);
});
srv.on("upgrade", (req, socket) => {
  seen.push({ method: "UPGRADE", url: req.url ?? "", headers: req.headers });
  const body = JSON.stringify({ error: "too_many_requests", reason: "excessive traffic from this address", retry_after: 120 });
  socket.end(`HTTP/1.1 429 Too Many Requests\r\ncontent-type: application/json\r\nretry-after: 120\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
});
await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
after(() => srv.close());

const SHIELD = JSON.stringify({ error: "too_many_requests", reason: "excessive traffic from this address", retry_after: 600 });

test("create, 429 from the address shield: one request, RELAY_RATE_LIMITED, when to retry and the local modes", async () => {
  seen.length = 0;
  reply = { status: 429, headers: { "retry-after": "600" }, body: SHIELD };
  const e = await createCluster(base, "team").then(() => null, (x: unknown) => x);
  assert.ok(e instanceof RelayRefused);
  assert.equal(e.code, "RELAY_RATE_LIMITED");
  assert.equal(e.retryAfterSec, 600);
  assert.equal(
    e.message,
    "Could not create the team: the MeshKore relay is refusing requests from this address because of excessive traffic (HTTP 429). Try again in about 10 min. " +
      "Meanwhile you can create the team in a local mode, which needs no relay: --local (this computer's MeshKore daemon) or --direct (this computer only).",
  );
  assert.equal(seen.length, 1, "no automatic retry");
  assert.equal(seen[0]?.headers["user-agent"], `meshkore-mcp/${SERVER_VERSION}`);
});

test("create, other refusals: RELAY_REFUSED with the relay's reason; retry time from the body when there is no header", async () => {
  reply = { status: 503, headers: {}, body: JSON.stringify({ error: "maintenance", retry_after: 30 }) };
  const e = await createCluster(base, "team").then(() => null, (x: unknown) => x);
  assert.ok(e instanceof RelayRefused);
  assert.equal(e.code, "RELAY_REFUSED");
  assert.equal(e.message, "Could not create the team: the MeshKore relay answered HTTP 503 (maintenance). Try again in about 30 seconds.");
  assert.equal(relayRefusal("create the team", 429, "", null).message, "Could not create the team: the MeshKore relay is refusing requests from this address because of excessive traffic (HTTP 429). Try again later.");
});

test("the WebSocket upgrade carries the same User-Agent, and a 429 there reads the same way", async () => {
  seen.length = 0;
  // A fast backoff: only the relay's retry-after (120 s) keeps the link from dialling again.
  const l = new ClusterLink({ base, cluster: "c_test", token: "ck_test", agent: "a", did: "", meta: "", timing: { backoffMinMs: 20, backoffMaxMs: 40 } });
  const states: string[] = [];
  l.on("state", (_s: string, d: string) => states.push(d));
  l.start();
  await until(() => states.some((d) => d.startsWith("Could not")));
  await new Promise((r) => setTimeout(r, 300));
  l.close();
  const up = seen.find((s) => s.method === "UPGRADE");
  assert.equal(up?.headers["user-agent"], USER_AGENT);
  assert.equal(USER_AGENT, `meshkore-mcp/${SERVER_VERSION}`);
  assert.ok(states.includes("Could not connect to the team: the MeshKore relay is refusing requests from this address because of excessive traffic (HTTP 429). Try again in about 2 min."), states.join(" | "));
  assert.equal(seen.filter((s) => s.method === "UPGRADE").length, 1, "the next attempt waits at least retry-after");
});

test("a tool that meets a refusal returns its own code, not INTERNAL", async () => {
  const refusal = relayRefusal("create the team", 429, SHIELD, "600", true);
  const rt = new Proxy({}, { get: (_t, k) => (k === "drain" ? () => ({ notices: [], roster: [], messages: [] }) : () => { throw refusal; }) });
  const r = await runLocalTool(rt as never, "cluster", { action: "list" });
  assert.equal(r.isError, true);
  const err = JSON.parse(r.content[0]!.text as string).error;
  assert.equal(err.code, "RELAY_RATE_LIMITED");
  assert.equal(err.message, refusal.message);
});
