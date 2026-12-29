// AC-48 · on one computer a team is open to the same user by its name; through the cloud, never.
// Two runtimes of one user enter a direct team and a daemon team by name, with no dialog and no
// secret in any tool output; a protected team refuses a name-only join; a cloud team cannot be
// open; the record lives in this user's private store (0700 directory, 0600 file).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { FAST, isolate, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { Store } = await import("../../src/local/store/db.js");
const { FakeRelay } = await import("./fakes/relay.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");
const { teamKey, findOpenTeam } = await import("../../src/local/runtime/open-teams.js");
const { parseInvite } = await import("../../src/local/protocol/invite.js");

const daemon = new FakeRelay();
process.env.MESHKORE_DAEMON = await daemon.start();
type RT = InstanceType<typeof Runtime>;
const live: RT[] = [];
after(async () => {
  for (const r of live) r.stop();
  await daemon.stop();
});
let n = 0;
function rt(kind: string): RT {
  const d = join(home, "p", String(++n));
  mkdirSync(d, { recursive: true });
  const r = new Runtime({ project: d, kind, store: new Store(join(home, "collab.db")), relay: "http://127.0.0.1:9", ...FAST });
  r.start();
  live.push(r);
  return r;
}
async function tool(r: RT, args: Record<string, unknown>): Promise<{ text: string; json: Record<string, unknown> }> {
  const out = await runLocalTool(r, "cluster", args);
  const text = out.content.map((c) => String((c as { text?: string }).text ?? "")).join("\n");
  const json = JSON.parse(String((out.content[0] as { text: string }).text)) as Record<string, unknown>;
  return { text, json };
}
/** Nothing of the invite (token, secret, the whole string) in what the model sees. */
function assertNoSecret(text: string, invite: string): void {
  const i = parseInvite(invite);
  for (const v of [invite, i.token, i.secret]) assert.ok(!text.includes(v), "a secret reached the tool output");
}

test("names: one normalized key, so spelling differences meet in one team", () => {
  assert.equal(teamKey("Harlock Team"), "harlock-team");
  assert.equal(teamKey("  harlock__team "), "harlock-team");
  assert.equal(teamKey("HARLOCK-team"), "harlock-team");
  assert.equal(teamKey("Équipe Ñ"), "équipe-ñ");
  assert.throws(() => teamKey(" -- "), /letter or digit/);
});

for (const [mode, transport] of [["direct", "direct"], ["daemon", "local"]] as const) {
  test(`mode ${mode}: the same create from two clients lands both in one team, by name, no dialog`, async () => {
    const a = rt("claude-code");
    const b = rt("codex");
    const first = await tool(a, { action: "create", name: `Harlock Team ${mode}`, transport, agent_name: `claude-${mode}` });
    assert.equal(first.json.joined_existing, false, first.text);
    assert.equal(first.json.team, `harlock-team-${mode}`);
    const second = await tool(b, { action: "create", name: `harlock_team_${mode}`, transport, agent_name: `codex-${mode}` });
    assert.equal(second.json.joined_existing, true, second.text);
    assert.equal(second.json.cluster, first.json.cluster);
    await until(() => a.peersOf().some((p) => p.secure) && b.peersOf().some((p) => p.secure), 5000, "the two see each other");
    // A third client joins by name alone (Codex: "join the MeshKore team harlock-team").
    const c = rt("claude-code");
    const third = await tool(c, { action: "join", name: `HARLOCK-team-${mode}`, agent_name: `third-${mode}` });
    assert.equal(third.json.cluster, first.json.cluster, third.text);
    const invite = findOpenTeam(mode, `harlock-team-${mode}`) as string;
    for (const t of [first.text, second.text, third.text]) assertNoSecret(t, invite);
    if (mode === "daemon") assert.equal(daemon.created, 1, "one team on the daemon, not two");
  });
}

test("two clients creating the same open team at the same moment still end in one team", async () => {
  const [a, b] = [rt("claude-code"), rt("codex")];
  const [x, y] = await Promise.all([
    tool(a, { action: "create", name: "race", transport: "direct", agent_name: "ra" }),
    tool(b, { action: "create", name: "race", transport: "direct", agent_name: "rb" }),
  ]);
  assert.equal(x.json.cluster, y.json.cluster, `${x.text} | ${y.text}`);
});

test("a protected team refuses a name-only join; join by name without such a team says what to do", async () => {
  const a = rt("claude-code");
  await a.createCluster("guarded", "owner", { transport: "direct" }); // protected: nothing recorded
  const b = rt("codex");
  const r = await tool(b, { action: "join", name: "guarded" });
  assert.equal((r.json.error as { code: string }).code, "NO_OPEN_TEAM", r.text);
  assert.match(String((r.json.error as { message: string }).message), /invite/);
});

test("a cloud team cannot be open", async () => {
  const r = await tool(rt("claude-code"), { action: "create", name: "cloudy", open: true });
  assert.equal((r.json.error as { code: string }).code, "CLOUD_NEEDS_INVITE", r.text);
  const both = await tool(rt("claude-code"), { action: "create", name: "x", transport: "direct", open: true, protected: true });
  assert.equal((both.json.error as { code: string }).code, "BAD_ARGS");
});

test("the record is in this user's private store: 0700 directory, 0600 file, the invite only there", () => {
  const dir = join(home, "secrets");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const files = readdirSync(dir).filter((f) => f.startsWith("team."));
  assert.ok(files.length >= 2, files.join(","));
  for (const f of files) {
    assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
    assert.ok(readFileSync(join(dir, f), "utf8").startsWith("mk1."));
  }
});

test("operator-enabled local IDEs join without dialogs and exchange ten direct messages", async () => {
  const { writeFileSync, unlinkSync } = await import("node:fs");
  const marker = join(home, "local-ides.enabled");
  writeFileSync(marker, "codex+claude-code", {mode:0o600});
  try {
    const a = rt("codex"), b = rt("claude-code");
    const first = (await tool(a,{action:"join"})).json;
    assert.equal(first.transport,"direct", JSON.stringify(first));
    const second = (await tool(b,{action:"join"})).json;
    assert.equal(first.cluster, second.cluster);
    assert.equal((await tool(a,{action:"join"})).json.agent,first.agent);
    await until(() => a.peersOf().some(p=>p.secure) && b.peersOf().some(p=>p.secure));
    let last = "", thread = "";
    for (let hop=1;hop<=10;hop++) {
      const sender = hop%2 ? a : b, receiver = hop%2 ? b : a;
      const sent = await runLocalTool(sender,"send",{text:"test "+hop,...(last ? {action:"reply",reply_to:last} : {action:"direct",to:second.agent})});
      const result = JSON.parse(sent.content[0]!.text);
      assert.equal(result.local_channel,true,JSON.stringify(result));
      thread ||= result.thread;
      assert.equal(result.thread,thread);
      assert.equal(result.hop,hop);
      last = result.id;
      await until(()=>receiver.hasPendingWake());
      assert.equal(receiver.inbox({unread_only:true})[0]?.id,last);
    }
    assert.ok((await tool(a,{action:"join",protected:true})).json.error);
    assert.ok((await tool(b,{action:"join",transport:"relay"})).json.error);
  } finally { unlinkSync(marker); }
});
