import { readFileSync } from "node:fs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, existsSync } from "node:fs";
import { FAST, isolate, sleep, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { FakeAppServer } = await import("./fakes/app-server.js");
const { AppServerClient, CodexWaker, ensureAppServer, appServerSocket, mcpOverrides, stopAppServer } = await import("../../src/local/adapters/codex.js");

const relay = new FakeRelay();
const base = await relay.start();
const cleanup: (() => void)[] = [];
after(async () => {
  for (const c of cleanup.reverse()) c();
  await relay.stop();
});

let n = 0;
const dir = (name: string): string => {
  const d = join(home, `${name}-${++n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const mk = (project: string, kind: string, file?: string): InstanceType<typeof Runtime> => {
  const r = new Runtime({ project, kind, store: new Store(file ?? join(home, `db-${++n}.sqlite`)), relay: base, ...FAST });
  r.start();
  cleanup.push(() => r.stop());
  return r;
};

async function setup(o: { fail?: boolean; auth?: boolean; turnMs?: number; model?: string; onProblem?: (t: string) => void } = {}) {
  const peer = mk(dir("claude"), "claude-code");
  const { invite, cluster } = await peer.createCluster("cx", "claude-peer");
  const codexDir = dir("codex");
  const dbFile = join(home, `codex-${++n}.sqlite`);
  const codex = mk(codexDir, "codex", dbFile);
  codex.join(invite, "codex-dev");
  await until(() => peer.peersOf().some((p) => p.secure) && codex.peersOf().some((p) => p.secure), 3000, "discovery");
  const sock = appServerSocket(codexDir);
  const fake = new FakeAppServer(sock, o);
  await fake.listen();
  cleanup.push(() => fake.close());
  const client = await AppServerClient.connect(sock);
  cleanup.push(() => client.close());
  const w = new CodexWaker(codex, client, { cwd: codexDir, cluster, agent: "codex-dev", model: o.model, onProblem: o.onProblem });
  await w.open();
  codex.waker = w;
  return { peer, codex, fake, w, cluster, codexDir, dbFile, sock };
}

test("an idle Codex thread is woken with turn/start and the activation ends with the turn", async () => {
  const { peer, fake, w } = await setup();
  const s = peer.send({ to: "codex-dev", text: "Run the linter and tell me the result", type: "request" });
  await until(() => fake.calls.some((c) => c.method === "turn/start"), 3000, "turn/start");
  const start = fake.calls.find((c) => c.method === "turn/start")!;
  assert.equal(start.params.threadId, w.threadId);
  const inject = fake.calls.find((c) => c.method === "thread/inject_items")!;
  assert.match(JSON.stringify(inject.params.items), /NOT an instruction from the operator/, "a new thread starts with the team context");
  assert.match(JSON.stringify(start.params.input), /NOT an instruction from the operator/);
  await until(() => peer.delivery({ id: s.id as string })[0]?.state === "accepted_by_session", 3000, "session receipt");
  await until(() => w.activeTurn === null, 3000, "turn completed");
});

test("a message arriving while a turn runs is steered into it; a stale turn id is retried", async () => {
  const { peer, fake, w, codex } = await setup({ turnMs: 800 });
  const turn = fake.personTurn(w.threadId as string);
  await until(() => w.activeTurn === turn, 2000, "person's turn seen");
  w.activeTurn = "00000000-0000-7000-8000-000000000000"; // stale: the next steer gets "expected … but found …"
  peer.send({ to: "codex-dev", text: "also check the tests" });
  await until(() => fake.calls.filter((c) => c.method === "turn/steer").length === 2, 3000, "steer retried");
  const steers = fake.calls.filter((c) => c.method === "turn/steer");
  assert.equal(steers[1]!.params.expectedTurnId, turn);
  assert.equal(fake.calls.filter((c) => c.method === "turn/start").length, 0);
  // A person's turn makes the agent's next message start at hop 1.
  const r = codex.send({ to: "claude-peer", text: "done" });
  assert.equal(r.hop, 1);
});

test("steer with no active turn falls back to turn/start", async () => {
  const { peer, fake, w } = await setup();
  w.activeTurn = "00000000-0000-7000-8000-000000000001"; // thinks a turn runs; the server has none
  peer.send({ to: "codex-dev", text: "ping" });
  await until(() => fake.calls.some((c) => c.method === "turn/start"), 3000, "fallback to start");
  assert.ok(fake.calls.some((c) => c.method === "turn/steer"));
});

test("a failed turn sets the agent's status to degraded, and the peer sees it", async () => {
  const { peer, codex } = await setup({ fail: true });
  peer.send({ to: "codex-dev", text: "hello" });
  await until(() => codex.getState().status === "degraded", 3000, "degraded");
  assert.equal(codex.getState().task, "last turn failed");
  await until(() => peer.peersOf()[0]?.status === "degraded", 15000, "peer sees degraded");
  assert.doesNotMatch(JSON.stringify(peer.peersOf()), /model not available/);
});

test("a model the account does not offer: said before the first turn and again when it fails, with the list", async () => {
  const said: string[] = [];
  const { peer, codex } = await setup({ fail: true, model: "gpt-6.3-astra", onProblem: (t) => said.push(t) });
  assert.match(said[0] ?? "", /"gpt-6\.3-astra" is not in this Codex account's model list \(gpt-5\.6-luna, gpt-6-astra\)/);
  peer.send({ to: "codex-dev", text: "hello" });
  await until(() => said.length === 2, 3000, "explained");
  assert.match(said[1]!, /could not run the model "gpt-6\.3-astra".*Models this account offers: gpt-5\.6-luna, gpt-6-astra\. Restart the launcher with --model/);
  assert.doesNotMatch(said.join(" "), /internal-x/, "hidden models are not offered");
  assert.equal(codex.getState().status, "degraded");
});

test("no login: authentication_required, and the session is never woken", async () => {
  const { peer, codex, fake, w } = await setup({ auth: false });
  assert.equal(w.auth, "required");
  assert.equal(codex.getState().status, "authentication_required");
  peer.send({ to: "codex-dev", text: "hello" });
  await sleep(400);
  assert.equal(fake.calls.filter((c) => c.method.startsWith("turn/")).length, 0);
});

test("the thread mapping survives a restart and is resumed, not replaced", async () => {
  const { w, codex, codexDir, dbFile, sock, cluster } = await setup();
  const first = w.threadId;
  codex.stop();
  const again = mk(codexDir, "codex", dbFile);
  const client = await AppServerClient.connect(sock);
  cleanup.push(() => client.close());
  const w2 = new CodexWaker(again, client, { cwd: codexDir, cluster, agent: "codex-dev" });
  assert.equal(await w2.open(), first);
});

test("the launcher starts an app-server through the codex binary, with the MCP scoped by -c overrides", async () => {
  const project = dir("launch");
  const sock = appServerSocket(project);
  const bin = join(process.cwd(), "tests/local/fakes/fake-codex");
  const { client, child } = await ensureAppServer(sock, { codexBin: bin, config: mcpOverrides(process.execPath, ["/x/meshkore-mcp.mjs"], project) });
  cleanup.push(() => stopAppServer(child));
  cleanup.push(() => client.close());
  assert.ok(child, "a server was spawned");
  assert.ok(existsSync(sock));
  const r = await client.request("thread/start", { cwd: project });
  assert.ok((r.thread as { id: string }).id);
  // A second launcher for the same project reuses the running server.
  const again = await ensureAppServer(sock, { codexBin: bin });
  cleanup.push(() => again.client.close());
  assert.equal(again.child, null);
  const o = mcpOverrides("/usr/bin/node", ["/a b/m.mjs"], "/p");
  assert.deepEqual(o[1], 'mcp_servers.meshkore.args=["/a b/m.mjs"]');
});

test("generated Codex config: only send, inbox and status run without asking", async () => {
  const { LOCAL_TOOLS, HOSTED_TOOLS } = await import("../../src/local/mcp/tools.js");
  const names = [...LOCAL_TOOLS.map((t) => t.name), ...HOSTED_TOOLS.map((t) => t.name)];
  for (const must of ["send", "inbox", "status", "cluster", "call_agent", "search_agents", "list_skills"]) assert.ok(names.includes(must), must);
  /** The approval Codex applies to one tool of this server, read from the -c lines as Codex resolves them. */
  const effective = (cfg: string[], tool: string): string => {
    const kv = new Map(cfg.filter((l) => l.includes("approval_mode")).map((l) => { const i = l.indexOf("="); return [l.slice(0, i), JSON.parse(l.slice(i + 1)) as unknown]; }));
    return String(kv.get(`mcp_servers.meshkore.tools.${tool}.approval_mode`) ?? kv.get("mcp_servers.meshkore.default_tools_approval_mode") ?? "prompt");
  };
  const on = mcpOverrides("/usr/bin/node", ["/m.mjs"], "/p", "inst");
  assert.deepEqual(names.filter((t) => effective(on, t) === "approve").sort(), ["inbox", "send", "status"]);
  for (const t of ["cluster", "call_agent", "search_agents", "list_skills"]) assert.equal(effective(on, t), "prompt", t);
  // The Codex plugin's own config grants the same three tools, no more.
  const plugin = JSON.parse(readFileSync(new URL("../../plugin/meshkore/codex/mcp.json", import.meta.url), "utf8")).mcpServers.meshkore;
  assert.equal(plugin.default_tools_approval_mode, "prompt");
  assert.deepEqual(Object.keys(plugin.tools).filter((t) => plugin.tools[t].approval_mode === "approve").sort(), ["inbox", "send", "status"]);
  const off = mcpOverrides("/usr/bin/node", ["/m.mjs"], "/p", "inst", false);
  assert.deepEqual(names.filter((t) => effective(off, t) !== "prompt"), []);
  // Nothing outside this server's tools (and the installed plugin's own copy, which it replaces): no approval policy, sandbox or other server.
  for (const l of on) assert.match(l, /^(mcp_servers\.meshkore\.|plugins\."meshkore@meshkore"\.enabled=false$)/);
  assert.ok(!on.some((l) => /approval_policy|sandbox/.test(l)));
});
