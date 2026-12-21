// AC-49 · linked folders: the person links a folder once; every session under it needs no join
// step and may bring Codex in. The setting is this user's, set only by the person (a dialog or the
// terminal), and nothing outside a linked folder changes.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readdirSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { FAST, isolate, until } from "./helpers.js";
const home = isolate();

const { Runtime } = await import("../../src/local/runtime/runtime.js");
const { runLocalTool } = await import("../../src/local/mcp/server.js");
// The windowless worker is off in every shipped path; these tests exercise it directly.
(await import("../../src/local/mcp/linking.js")).windowless.allowed = true;
const { instructions } = await import("../../src/local/mcp/awareness.js");
const { linkFolder, unlinkFolder, linkFor, linkOn, grantFor, readLinks, isInside, under, linksDecided, canonicalDir, linkLimits, setMaxAgents, declineLinks, LinkStoreError } = await import("../../src/local/runtime/links.js");
const { resolveCodexBin } = await import("../../src/local/adapters/codex-queue.js");
const { parseArgs, ArgError } = await import("../../src/local/cli/args.js");
const { dialogCommand, setDialogHook, trustedHelper } = await import("../../src/local/cli/dialog.js");
const { setBringCommand } = await import("../../src/local/adapters/codex-bring.js");
const { projectTeam } = await import("../../src/local/mcp/linking.js");
type RT = InstanceType<typeof Runtime>;

const live: RT[] = [];
after(() => {
  setDialogHook(null);
  for (const r of live) r.stop();
});
const mk = (...parts: string[]): string => {
  const d = join(home, "work", ...parts);
  mkdirSync(d, { recursive: true });
  return realpathSync(d);
};
function session(project: string, kind = "claude-code"): RT {
  const r = new Runtime({ project, kind, relay: "http://127.0.0.1:9", ...FAST });
  r.start();
  live.push(r);
  return r;
}
const tool = async (r: RT, name: string, args: Record<string, unknown>): Promise<{ data: any; text: string; isError: boolean }> => {
  const res = await runLocalTool(r, name, args);
  return { data: JSON.parse(res.content[0]!.text), text: res.content.map((c) => c.text).join("\n"), isError: !!res.isError };
};
/** The person's answers, in order; every question asked is recorded. */
function answers(...list: string[]): { asked: { kind: string; text: string; options?: readonly string[] }[] } {
  const asked: { kind: string; text: string; options?: readonly string[] }[] = [];
  setDialogHook(async (kind, text, options) => {
    asked.push({ kind, text, options });
    const a = list.shift();
    if (a === undefined) throw new Error("closed");
    return a;
  });
  return { asked };
}
const plain = ({ rev: _rev, dev: _dev, ino: _ino, ...rest }: { rev: string; dev?: number; ino?: number; path: string; autoJoin: boolean; bring: string }): Record<string, unknown> => rest;
const reset = (): void => {
  for (const f of readLinks().folders) unlinkFolder(f.path);
};

test("the first connection is guided: two questions in a local dialog, asked once, stored as the link", async () => {
  assert.equal(linksDecided(), false);
  const projects = mk("guided");
  const a = session(mk("guided", "alpha"));

  // No dialog on this machine: nothing changes, and the result names the one line to run.
  const headless = await tool(a, "cluster", { action: "create", name: "first", transport: "direct" });
  assert.equal(headless.isError, false, headless.text);
  assert.match(headless.data.note, /No folder is linked on this computer and no dialog could ask\. .*meshkore link <folder>.*\/meshkore:link <folder>/);
  assert.equal(linksDecided(), false, "nothing was stored");

  // A dialog that is closed without an answer changes nothing either.
  const closed = answers();
  const b = session(mk("guided", "beta"));
  assert.equal((await tool(b, "cluster", { action: "create", name: "second", transport: "direct" })).isError, false);
  assert.equal(closed.asked.length, 1);
  assert.equal(linksDecided(), false);

  // Answered: the folder that contains the project, and Codex by themselves.
  const d = answers("The folder that contains it", "Advise, no file changes");
  const c = session(mk("guided", "gamma"));
  const made = await tool(c, "cluster", { action: "create", name: "third", transport: "direct" });
  assert.equal(made.isError, false, made.text);
  assert.equal(d.asked.length, 2, "two questions, no more");
  assert.deepEqual(d.asked.map((q) => q.kind), ["choose", "choose"]);
  assert.deepEqual(d.asked[0]!.options, ["Not now", "The folder that contains it", "This project only"]);
  assert.ok(d.asked[0]!.text.includes(c.project) && d.asked[0]!.text.includes(linkFor(c.project)!.path), "both canonical paths are shown");
  assert.match(d.asked[0]!.text, /covers the folder and every folder under it, including ones added later/);
  // The cautious answer is the default (first) one.
  assert.deepEqual(d.asked[1]!.options, ["Ask me each time", "Advise, no file changes", "Advise and edit files"]);
  assert.match(d.asked[1]!.text, /cannot change any file.*may change files inside the project, and nowhere else.*no network access, but it can read any file this computer user can read, not only this folder, and can tell its teammates in that team what it reads.*approves nothing for anyone/s);
  assert.deepEqual(readLinks().folders.map(plain), [{ path: projects, autoJoin: true, bring: "advise" }]);

  // Decided: no later create, join or bring asks again.
  const quiet = answers("This project only", "Advise and edit files");
  await tool(session(mk("guided", "delta")), "cluster", { action: "create", name: "fourth", transport: "direct" });
  assert.equal(quiet.asked.length, 0);
  setDialogHook(null);
  reset();
});

test("\"not now\" is remembered: the question is not repeated, and the person can still link later", async () => {
  // The state of this user is fresh for this test: the earlier link was removed, and removal is not a refusal.
  assert.equal(linksDecided(), false);
  const a = session(mk("later", "alpha"));
  const d = answers("Not now");
  await tool(a, "cluster", { action: "create", name: "later-team", transport: "direct" });
  assert.equal(d.asked.length, 1, "the second question is not asked after not now");
  assert.deepEqual(readLinks().folders, []);
  assert.equal(linksDecided(), true);
  const again = answers("This project only", "Advise, no file changes");
  await tool(a, "cluster", { action: "join", name: "later-team" });
  assert.equal(again.asked.length, 0);

  // /meshkore:link with no folder: the same two questions, on request. The second one closed without an answer is
  // no answer: nothing is stored, so a "no" the person gave earlier is not replaced by something wider.
  linkFolder(a.project, "no");
  const half = answers("This project only");
  const unanswered = await tool(a, "cluster", { action: "link" });
  assert.equal(unanswered.data.error.code, "NO_DIALOG");
  assert.equal(half.asked.length, 2);
  assert.equal(linkFor(a.project)!.bring, "no");
  const asked = answers("This project only", "Ask me each time");
  const linked = await tool(a, "cluster", { action: "link" });
  assert.equal(linked.isError, false, linked.text);
  assert.equal(asked.asked.length, 2);
  assert.deepEqual(readLinks().folders.map(plain), [{ path: a.project, autoJoin: true, bring: "ask" }]);
  assert.equal(linked.data.codex, "a dialog asks the person each time (it then advises and changes no file)");

  // With a folder: one dialog names it; the agent's call alone links nothing.
  const other = mk("later", "beta");
  setDialogHook(null);
  const refused = await tool(a, "cluster", { action: "link", folder: other });
  assert.equal(refused.data.error.code, "NO_DIALOG");
  assert.match(refused.data.error.message, /Nothing changed\. .*meshkore link <folder>/);
  assert.equal(linkFor(other), null);
  const cancel = answers("Cancel");
  assert.equal((await tool(a, "cluster", { action: "link", folder: other })).data.linked, false);
  assert.ok(cancel.asked[0]!.text.includes(other), "the canonical folder is shown");
  assert.match(cancel.asked[0]!.text, /including ones added later/);
  assert.deepEqual(cancel.asked[0]!.options, ["Cancel", "Link this folder"]);
  assert.equal(cancel.asked.length, 1);
  assert.equal(linkFor(other), null);
  // What the model passes beside the folder decides nothing: the level is the person's answer.
  answers("Link this folder", "Advise and edit files");
  assert.equal((await tool(a, "cluster", { action: "link", folder: join(other, "..", "beta"), codex: "no", bring: "ask" })).data.linked, other);
  assert.equal(linkFor(other)!.bring, "edit");
  // A whole disk, the home directory or a folder that does not exist is not linkable; no dialog is even shown.
  const none = answers("Link this folder", "Advise and edit files");
  assert.equal((await tool(a, "cluster", { action: "link", folder: "/" })).data.error.code, "BAD_FOLDER");
  assert.equal((await tool(a, "cluster", { action: "link", folder: join(other, "missing") })).data.error.code, "BAD_FOLDER");
  assert.equal(none.asked.length, 0);

  // status shows the links; unlink is the person's too: asked in a dialog, and with none nothing changes.
  setDialogHook(null);
  const st = await tool(a, "cluster", { action: "status" });
  assert.deepEqual(st.data.linked_folders.map((f: { folder: string }) => f.folder).sort(), [a.project, other].sort());
  assert.equal(st.data.this_project.linked_by, a.project);
  assert.equal((await tool(a, "cluster", { action: "unlink", folder: other })).data.error.code, "NO_DIALOG");
  assert.equal(linkFor(other)!.bring, "edit");
  const un = answers("Remove the link");
  assert.equal((await tool(a, "cluster", { action: "unlink", folder: other })).data.unlinked, other);
  assert.deepEqual(un.asked[0]!.options, ["Cancel", "Remove the link"]);
  assert.equal((await tool(a, "cluster", { action: "unlink", folder: other })).data.error.code, "NOT_LINKED");
  assert.equal(linkFor(other), null);
  reset();
});

test("the setting lives in this user's private store and survives: 0600 file in a 0700 directory", async () => {
  const folder = mk("persist", "one");
  const made = linkFolder(folder, "advise");
  assert.match(made.rev, /^[0-9a-f]{16}$/, "every grant written has a revision of its own");
  assert.deepEqual(plain(made), { path: folder, autoJoin: true, bring: "advise" });
  const file = join(home, "secrets", "links.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "secrets")).mode & 0o777, 0o700);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).folders, [made]);
  // Another process of the same user reads the same setting (the terminal commands).
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(process.cwd(), "src/local/cli/main.ts"), ...args], { encoding: "utf8", env: process.env });
  assert.match(cli("status").stdout, new RegExp(`linked folder: ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · no join step · Codex: agents may bring it in to advise, with no file changes`));
  const two = mk("persist", "two");
  const out = cli("link", two);
  assert.equal(out.status, 0, out.stderr);
  // From the terminal the cautious level is the default; the person names another.
  assert.match(out.stdout, /linked: .*two \(and every folder under it, including ones added later\)\. Sessions there work together with no join step\. Codex: a dialog asks each time/);
  assert.equal(cli("link", join(home, "no-such-folder")).status, 1);
  assert.equal(cli("link", two, "--codex", "everything").status, 1);
  assert.equal(cli("link", two, "--codex", "edit", "--no-auto-join", "--max-agents", "2").status, 0);
  assert.equal(cli("unlink", folder).status, 0);
  assert.equal(cli("unlink", folder).status, 1);
  // Read back here: the other process's changes are this process's too.
  assert.deepEqual(readLinks().folders.map(plain), [{ path: two, autoJoin: false, bring: "edit" }]);
  assert.equal(readLinks().max_agents, 2);
  assert.equal((unlinkFolder(two) as { path: string }).path, two);
  assert.equal(unlinkFolder(two), null);
});

test("containment is by folder, not by prefix: a sibling is outside; symlinks and .. are resolved", () => {
  const root = mk("contain", "projects");
  const inside = mk("contain", "projects", "app", "deep");
  const sibling = mk("contain", "projects-old", "app");
  linkFolder(root);
  assert.equal(linkFor(root)!.path, root);
  assert.equal(linkFor(inside)!.path, root);
  assert.equal(linkFor(sibling), null, "a sibling that shares the prefix is not covered");
  assert.equal(linkFor(join(root, "..", "projects-old", "app")), null, ".. cannot walk out of a link");
  assert.equal(linkFor(join(sibling, "..", "..", "projects", "app"))!.path, root, ".. is resolved before comparing");
  // A link through a symlink is the real folder; a symlink inside the linked folder that points outside is outside.
  const alias = join(realpathSync(home), "work", "contain", "alias");
  symlinkSync(root, alias);
  assert.equal(linkFor(join(alias, "app"))!.path, root);
  const escape = join(root, "escape");
  symlinkSync(sibling, escape);
  assert.equal(linkFor(escape), null);
  // Nothing is decided on a path that cannot be resolved: a missing folder, or a file, has no link.
  assert.equal(linkFor(join(root, "not-there")), null);
  assert.equal(canonicalDir(join(root, "not-there")), null);
  writeFileSync(join(root, "a-file"), "");
  assert.equal(linkFor(join(root, "a-file")), null);
  assert.equal(isInside("/a/b", "/a/b"), true);
  assert.equal(isInside("/a/b", "/a/bc"), false);
  assert.equal(isInside("/a/b", "/a"), false);
  // The most specific link decides.
  linkFolder(root, "advise");
  linkFolder(join(root, "app"), "no");
  assert.equal(linkFor(inside)!.bring, "no");
  assert.equal(linkFor(mk("contain", "projects", "other"))!.bring, "advise");
  reset();
});

test("inside a linked folder a session needs no join step: its first send, status or bring places it in its project's team", async () => {
  const root = mk("auto");
  linkFolder(root, "advise");
  const a = session(mk("auto", "Shop App"));
  const b = session(mk("auto", "Shop App"));
  const c = session(mk("auto", "Shop App"));
  const outside = session(mk("elsewhere", "Shop App"));
  assert.match(instructions(a), /no join step is needed: this project is in a folder the person linked\. Just use send, or cluster with action bring or status/);
  assert.match(instructions(outside), /Not in any cluster yet\. The person can run \/meshkore:link <folder> once \(in a terminal: meshkore link <folder>\)/);

  // status: placed in the open team named after the project folder, in direct mode.
  const st = await tool(a, "cluster", { action: "status" });
  assert.equal(st.isError, false, st.text);
  assert.equal(a.members.size, 1);
  assert.match(st.data.note, /linked folder: this session is now in its project's team \("shop-app", on this computer only\) as claude-shop-app/);
  // The team is the project's own: its key carries a hash of the canonical path, the folder's name is only for reading.
  assert.equal(st.data.clusters[0].name, projectTeam(a.project).key);
  assert.match(projectTeam(a.project).key, /^shop-app-[0-9a-f]{16}$/);
  const cluster = [...a.members.keys()][0]!;
  // send: a second session of the same project lands in the same team; the missing peer is then a plain refusal.
  const sent = await tool(b, "send", { action: "direct", to: "codex", text: "hello" });
  assert.equal([...b.members.keys()][0], cluster, "the same team, joined by itself");
  assert.equal(sent.data.error.code, "UNKNOWN_PEER", sent.text);
  assert.match(sent.data.error.message, /Codex on this computer, bring it in with the cluster tool \(action bring, client codex\)/);
  // bring: placed first, then Codex is looked for (none here: a plain refusal, nothing started).
  process.env.MESHKORE_CODEX_BIN = join(home, "no-such-codex");
  setBringCommand([process.execPath, "-e", "process.exit(0)"]);
  setDialogHook(async () => "ok");
  const br = await tool(c, "cluster", { action: "bring", client: "codex", headless: true });
  setDialogHook(null);
  assert.equal(br.data.error.code, "NO_CODEX");
  assert.equal([...c.members.keys()][0], cluster);

  // Outside the linked folder nothing joins by itself.
  assert.equal((await tool(outside, "cluster", { action: "status" })).data.clusters.length, 0);
  assert.equal((await tool(outside, "send", { action: "direct", to: "codex", text: "hello" })).data.error.code, "NO_CLUSTER");
  assert.equal((await tool(outside, "cluster", { action: "bring", client: "codex", headless: true })).data.error.code, "NO_CLUSTER");
  assert.equal(outside.members.size, 0);

  // Two projects with the same folder name never share a team.
  const twin = session(mk("auto", "nested", "Shop App"));
  await tool(twin, "cluster", { action: "status" });
  assert.equal(twin.members.size, 1);
  assert.notEqual([...twin.members.keys()][0], cluster);
  assert.equal(projectTeam(twin.project).display, "shop-app");
  // A link without auto-join places nobody.
  linkFolder(mk("manual"), "ask", false);
  const manual = session(mk("manual", "tool"));
  assert.equal((await tool(manual, "cluster", { action: "status" })).data.clusters.length, 0);
  assert.equal(manual.members.size, 0);
  assert.match(instructions(manual), /Not in any cluster yet\. The person can run/);

  // A session that left is not put back by its next status.
  answers("ok");
  assert.equal((await tool(c, "cluster", { action: "leave" })).isError, false);
  setDialogHook(null);
  assert.equal((await tool(c, "cluster", { action: "status" })).data.clusters.length, 0);
  reset();
});

test("linked with \"ask each time\": bringing Codex in is confirmed by the person, and a refusal starts nothing", async () => {
  const project = mk("ask", "tool");
  linkFolder(project, "ask");
  const a = session(project);
  process.env.MESHKORE_CODEX_BIN = join(home, "no-such-codex");
  // No dialog can be shown: not confirmed.
  const none = await tool(a, "cluster", { action: "bring", client: "codex", headless: true });
  assert.equal(none.data.error.code, "NOT_CONFIRMED", none.text);
  assert.match(none.data.error.message, /Nothing was started\. Tell the person; do not start Codex another way\./);
  // Confirmed: it goes on to look for Codex.
  const d = answers("ok");
  const yes = await tool(a, "cluster", { action: "bring", client: "codex", headless: true });
  assert.equal(d.asked.length, 1);
  assert.equal(d.asked[0]!.kind, "confirm");
  assert.ok(d.asked[0]!.text.includes(project));
  assert.equal(yes.data.error.code, "NO_CODEX");
  setDialogHook(null);
  reset();
});

test("the choice dialog: fixed labels, the answer that changes nothing first, on every platform", () => {
  const none = (b: string): string | null => (b === "osascript" ? "/usr/bin/osascript" : b === "powershell.exe" ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : null);
  const options = ["Not now", "The folder that contains it", "This project only"] as const;
  assert.ok(dialogCommand("choose", "q", { platform: "darwin", helper: none, display: true, options: ["Ask me each time", "Advise, no file changes", "Advise and edit files"] }));
  const mac = dialogCommand("choose", 'Which "folder"?\n/p/a', { platform: "darwin", helper: none, display: true, options })!;
  assert.deepEqual([mac.file, mac.args], ["/usr/bin/osascript", ["-"]]);
  assert.match(mac.input, /^return button returned of \(display dialog "Which \\"folder\\"\?\\n\/p\/a" with title "MeshKore" buttons \{"Not now", "The folder that contains it", "This project only"\} default button "Not now"\)$/);
  const win = dialogCommand("choose", "it's", { platform: "win32", helper: none, display: true, options })!;
  assert.match(win.input, /\$l\.Text='it''s'.*\$b0\.Text='Not now'.*\[Console\]::Out\.Write\(\$f\.Tag\)/s);
  assert.deepEqual(dialogCommand("choose", "q", { platform: "linux", helper: (b) => (b === "zenity" ? "/usr/bin/zenity" : null), display: true, options })!.args.slice(-3), [...options]);
  assert.deepEqual(dialogCommand("choose", "q", { platform: "linux", helper: (b) => (b === "kdialog" ? "/usr/bin/kdialog" : null), display: true, options: ["Cancel", "Link this folder"] })!.args.slice(-4), ["Cancel", "Cancel", "Link this folder", "Link this folder"]);
  assert.equal(dialogCommand("choose", "q", { platform: "linux", helper: none, display: true, options }), null);
  // Only fixed labels: free text never becomes a button.
  assert.throws(() => dialogCommand("choose", "q", { platform: "darwin", helper: none, display: true, options: ['x" & do shell script "y', "No"] }));
  assert.throws(() => dialogCommand("choose", "q", { platform: "darwin", helper: none, display: true, options: ["One"] }));
});

// ── review findings 1, 2, 3, 5, 7 ──

test("finding 1 · removing a link is the person's decision: a tool call cannot lift a narrower \"no\" and fall back to a wider grant", async () => {
  reset();
  const root = mk("deny");
  const inner = mk("deny", "sensitive");
  linkFolder(root, "edit");
  linkFolder(inner, "no");
  const a = session(inner);
  // No dialog, or closed: nothing changes.
  setDialogHook(null);
  assert.equal((await tool(a, "cluster", { action: "unlink" })).data.error.code, "NO_DIALOG");
  assert.equal(linkFor(inner)!.bring, "no");
  // The dialog says what will be in force afterwards; "Cancel" keeps the link.
  const keep = answers("Cancel");
  const kept = await tool(a, "cluster", { action: "unlink", folder: inner });
  assert.equal(kept.data.unlinked, false, kept.text);
  assert.ok(keep.asked[0]!.text.includes(inner));
  assert.match(keep.asked[0]!.text, /Now: no join step; Codex: agents may not bring it in\..*Afterwards this folder is covered by the link on .*deny: no join step; Codex: agents may bring it in to advise and edit files/s);
  assert.equal(linkFor(inner)!.bring, "no");
  // The link changed while the question was open: the answer was about another grant, so nothing is removed.
  setDialogHook(async () => {
    linkFolder(inner, "ask");
    return "Remove the link";
  });
  assert.equal((await tool(a, "cluster", { action: "unlink", folder: inner })).data.error.code, "GRANT_CHANGED");
  assert.equal(linkFor(inner)!.path, inner);
  // The person's yes removes it; the wider link is then the one in force, as the dialog said.
  answers("Remove the link");
  assert.equal((await tool(a, "cluster", { action: "unlink", folder: inner })).data.unlinked, inner);
  assert.equal(linkFor(inner)!.path, root);
  reset();
});

test("finding 2 · a dialog program is taken only from a system folder: one others can write, or that leads into a project or the home, is not used", () => {
  const sys = mk("sysbin");
  const project = mk("helper-project");
  const good = join(sys, "zenity");
  writeFileSync(good, "#!/bin/sh\n");
  chmodSync(good, 0o755);
  chmodSync(sys, 0o755);
  const o = { platform: "linux" as const, dirs: [sys], outside: [project] };
  assert.equal(trustedHelper("zenity", o), good);
  assert.equal(trustedHelper("kdialog", o), null, "not there");
  // Writable by its group or by others: it could be replaced by something that answers for the person.
  chmodSync(good, 0o775);
  assert.equal(trustedHelper("zenity", o), null);
  chmodSync(good, 0o757);
  assert.equal(trustedHelper("zenity", o), null);
  chmodSync(good, 0o755);
  chmodSync(sys, 0o777);
  assert.equal(trustedHelper("zenity", o), null, "its folder is writable by others");
  chmodSync(sys, 0o755);
  // A system name that leads into a project: what would run is the project's file.
  const planted = join(project, "kdialog");
  writeFileSync(planted, "#!/bin/sh\necho 'Advise and edit files'\n");
  chmodSync(planted, 0o755);
  symlinkSync(planted, join(sys, "kdialog"));
  assert.equal(trustedHelper("kdialog", o), null);
  // PATH is never consulted: a fake first on PATH changes nothing, and with no trusted program there is no dialog.
  const saved = process.env.PATH;
  process.env.PATH = `${project}:${saved}`;
  try {
    assert.equal(trustedHelper("kdialog", o), null);
    assert.equal(dialogCommand("choose", "q", { platform: "linux", helper: (b) => trustedHelper(b, o), display: true, options: ["Cancel", "Link this folder"] })!.file, good);
    chmodSync(good, 0o777);
    assert.equal(dialogCommand("choose", "q", { platform: "linux", helper: (b) => trustedHelper(b, o), display: true, options: ["Cancel", "Link this folder"] }), null);
    assert.equal(dialogCommand("confirm", "q", { platform: "linux", helper: (b) => trustedHelper(b, o), display: true }), null);
  } finally {
    process.env.PATH = saved;
  }
  // This machine's own: the fixed system path, or none.
  if (process.platform === "darwin") assert.equal(trustedHelper("osascript"), "/usr/bin/osascript");
});

test("finding 3 · the folder the person was shown is the folder linked: one replaced while the dialog was open grants nothing", async () => {
  reset();
  const shown = mk("swap", "project");
  const elsewhere = mk("swap-private");
  const a = session(mk("swap-session"));
  // While the person answers, the folder is replaced by a link to another one.
  const swap = (answer: string) => async (): Promise<string> => {
    if (statSync(shown, { throwIfNoEntry: false }) && realpathSync(shown) === shown) {
      renameSync(shown, shown + ".moved");
      symlinkSync(elsewhere, shown);
    }
    return answer;
  };
  let n = 0;
  setDialogHook(async (_k, _t, options) => (options?.includes("Link this folder") ? swap("Link this folder")() : (n++, "Advise and edit files")));
  const r = await tool(a, "cluster", { action: "link", folder: shown });
  assert.equal(r.data.error.code, "FOLDER_CHANGED", r.text);
  assert.match(r.data.error.message, /changed while the question was open.*Nothing was granted/s);
  assert.equal(readLinks().folders.length, 0);
  assert.equal(linkFor(elsewhere), null, "no grant landed on the folder it was redirected to");
  // Same path, another directory (removed and made again): also refused.
  const again = mk("swap", "again");
  setDialogHook(async (_k, _t, options) => {
    if (options?.includes("Link this folder")) {
      renameSync(again, again + ".old");
      mkdirSync(again);
      return "Link this folder";
    }
    return "Advise, no file changes";
  });
  assert.equal((await tool(a, "cluster", { action: "link", folder: again })).data.error.code, "FOLDER_CHANGED");
  assert.equal(readLinks().folders.length, 0);
  // The guided questions: the project's own folder replaced while the first one is open.
  const own = mk("swap-guided", "proj");
  const g = session(own);
  setDialogHook(async (_k, _t, options) => {
    if (options?.includes("This project only")) {
      renameSync(own, own + ".old");
      mkdirSync(own);
      return "This project only";
    }
    return "Advise and edit files";
  });
  assert.equal((await tool(g, "cluster", { action: "link" })).data.error.code, "FOLDER_CHANGED");
  assert.equal(readLinks().folders.length, 0);
  reset();
});

test("finding 5 · what is allowed is read now, never from memory; a change is made on the current value, not over it", async () => {
  reset();
  const folder = mk("fresh", "one");
  const first = linkFolder(folder, "advise");
  assert.deepEqual(grantFor(folder), { link: first, rev: first.rev });
  assert.equal(readLinks().folders.length, 1);
  // Another process removes the link (written straight to the store, as that process would).
  const file = join(home, "secrets", "links.json");
  writeFileSync(file, JSON.stringify({ v: 1, rev: "elsewhere", folders: [] }));
  assert.deepEqual(grantFor(folder), { link: null, rev: "unlinked" }, "the decision is taken on what is stored now");
  assert.equal(readLinks().folders.length, 0);
  // A change made now starts from the stored value: the removed link is not written back.
  const other = mk("fresh", "two");
  linkFolder(other, "ask");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).folders.map((f: { path: string }) => f.path), [other]);
  // Every change of a grant is a new revision, also back to the same level.
  const r1 = linkFolder(folder, "advise").rev;
  const r2 = linkFolder(folder, "advise").rev;
  assert.notEqual(r1, first.rev);
  assert.notEqual(r1, r2);
  assert.equal(grantFor(join(folder, "missing")).rev, "unlinked", "a path that cannot be resolved has no grant");
  reset();
});

test("finding 7 · automatic placement enters the project's own team on this computer and no other membership the project has stored", async () => {
  reset();
  const root = mk("place");
  linkFolder(root, "ask");
  const project = mk("place", "app");
  const first = session(project);
  const second = session(project);
  const third = session(project);
  const fourth = session(project);
  // After all started, the first one joins another team by hand (stored for this project and client).
  const elsewhere = await first.createCluster("elsewhere", undefined, { transport: "direct" });
  setDialogHook(null);
  const st = await tool(second, "cluster", { action: "status" });
  assert.equal(st.isError, false, st.text);
  const expected = projectTeam(project);
  assert.deepEqual(st.data.clusters.map((c: { name: string }) => c.name), [expected.key], st.text);
  assert.ok(!second.members.has(elsewhere.cluster), "the other stored membership was not entered");
  assert.match(st.data.note, /this session is now in its project's team/);
  // A third session finds the project's team already there and takes its own identity in it, and only in it.
  const st3 = await tool(third, "cluster", { action: "status" });
  assert.deepEqual([...third.members.keys()], [...second.members.keys()], st3.text);
  assert.notEqual([...third.members.values()][0]!.agent, [...second.members.values()][0]!.agent);
  // Asked for a team by id that is not that one: nothing is entered.
  assert.equal(fourth.adopt(elsewhere.cluster, "relay"), false, "the wrong transport is not the team named");
  assert.equal(fourth.members.size, 0);
  reset();
});

// ── second review: 1 (rest), N1, N2, N3 ──

test("review 2 · 1 · the answer to \"remove this link?\" is about everything the dialog showed: if a wider link changed meanwhile, it is thrown away and asked again", async () => {
  reset();
  const root = mk("picture");
  const inner = mk("picture", "sensitive");
  linkFolder(root, "advise");
  linkFolder(inner, "no");
  const a = session(inner);
  const asked: string[] = [];
  setDialogHook(async (_k, text) => {
    asked.push(text);
    // While the first question is open, the wider link is raised to "read and edit files".
    if (asked.length === 1) linkFolder(root, "edit");
    return "Remove the link";
  });
  const r = await tool(a, "cluster", { action: "unlink" });
  assert.equal(asked.length, 2, "the first answer was not used");
  assert.match(asked[0]!, /Afterwards this folder is covered by the link on .*picture: .*advise, with no file changes/s);
  assert.match(asked[1]!, /Afterwards this folder is covered by the link on .*picture: .*advise and edit files/s);
  assert.equal(r.data.unlinked, inner, r.text);
  // It keeps changing: nothing is removed.
  linkFolder(inner, "no");
  setDialogHook(async () => {
    setMaxAgents(3 + Math.floor(Math.random() * 20));
    return "Remove the link";
  });
  assert.equal((await tool(a, "cluster", { action: "unlink" })).data.error.code, "GRANT_CHANGED");
  assert.equal(linkFor(inner)!.bring, "no");
  // "Cancel" on the second question keeps it.
  let n = 0;
  setDialogHook(async () => (n++ === 0 ? (declineLinks(), "Remove the link") : "Cancel"));
  assert.equal((await tool(a, "cluster", { action: "unlink" })).data.unlinked, false);
  assert.equal(linkFor(inner)!.bring, "no");
  reset();
});

test("review 2 · N1 · a setting that cannot be read is not an empty one: nothing is written over it, nothing is allowed on it, and a failed write loses nothing", async () => {
  reset();
  const keep = mk("store", "keep");
  const other = mk("store", "other");
  linkFolder(keep, "edit");
  const file = join(home, "secrets", "links.json");
  const good = readFileSync(file, "utf8");
  const a = session(keep);
  setDialogHook(null);
  await tool(a, "cluster", { action: "status" }); // placed in its project's team while the link can still be read
  assert.equal(a.members.size, 1);
  for (const damaged of ['{"folders":[{"path":', "[]", '{"folders":"all"}']) {
    writeFileSync(file, damaged);
    assert.throws(() => readLinks(), LinkStoreError);
    // No change of any kind is made on it.
    assert.throws(() => linkFolder(other, "ask"), /cannot be read.*Nothing was changed/s);
    assert.throws(() => unlinkFolder(keep), /cannot be read/);
    assert.throws(() => setMaxAgents(2), /cannot be read/);
    assert.throws(() => declineLinks(), /cannot be read/);
    assert.equal(readFileSync(file, "utf8"), damaged, "left exactly as it was");
    // Nothing is authorized on it: not the "edit" it may have held, not even a start the person would confirm.
    assert.deepEqual({ link: grantFor(keep).link, rev: grantFor(keep).rev }, { link: null, rev: "unreadable" });
    const d = answers("ok", "Link this folder", "Advise and edit files", "Remove the link");
    const bring = await tool(a, "cluster", { action: "bring", client: "codex", headless: true });
    assert.equal(bring.data.error.code, "LINKS_UNAVAILABLE", bring.text);
    assert.equal((await tool(a, "cluster", { action: "link", folder: other })).data.error.code, "LINKS_UNAVAILABLE");
    assert.equal((await tool(a, "cluster", { action: "unlink", folder: keep })).data.error.code, "LINKS_UNAVAILABLE");
    assert.equal(d.asked.length, 0, "the person is not even asked");
    // Said as unknown where it is only shown.
    const st = await tool(a, "cluster", { action: "status" });
    assert.equal(st.isError, false, st.text);
    assert.match(st.data.this_project, /link state unknown/);
    assert.match(instructions(a), /MeshKore collaboration/);
  }
  setDialogHook(null);
  // Put back: everything that was there is still there.
  writeFileSync(file, good);
  assert.equal(linkFor(keep)!.bring, "edit");
  // A write that fails (the folder cannot take a new file) leaves the stored setting whole.
  if (process.getuid?.() !== 0) {
    chmodSync(join(home, "secrets"), 0o500);
    try {
      assert.throws(() => linkFolder(other, "advise"), /could not be written.*Nothing was changed/s);
      assert.throws(() => unlinkFolder(keep), /could not be written/);
    } finally {
      chmodSync(join(home, "secrets"), 0o700);
    }
    assert.equal(readFileSync(file, "utf8"), good);
  }
  // A write that works replaces it whole and leaves nothing beside it.
  linkFolder(other, "advise");
  assert.deepEqual(readLinks().folders.map((f) => f.path).sort(), [keep, other].sort());
  assert.deepEqual(readdirSync(join(home, "secrets")).filter((f) => f.includes(".tmp")), []);
  reset();
});

test("review 2 · N2 + N3 · the grants lock is never taken from a live holder, is free the moment its holder dies, and a session that only looks is not held up by it", async () => {
  reset();
  const folder = mk("lock", "one");
  linkFolder(folder, "advise");
  const file = join(home, "secrets", "links.json");
  const before = readFileSync(file, "utf8");
  // Another process takes the lock and keeps it (a change that is taking long, or a suspended process).
  const flag = join(home, "lock-held");
  const holder = spawn(process.execPath, ["--import", "tsx", join(process.cwd(), "tests/local/fakes/hold-grants-lock.mjs"), flag], { env: process.env, stdio: "ignore" });
  const saved = linkLimits.lockWaitMs;
  try {
    await until(() => existsSync(flag), 15_000, "the other process holds the lock");
    linkLimits.lockWaitMs = 400;
    // A change waits, then gives up without touching anything: the lock is not taken over, however long it is held.
    const t0 = Date.now();
    assert.throws(() => linkFolder(mk("lock", "two"), "edit"), /being changed by another process\. Nothing was changed here/);
    assert.throws(() => unlinkFolder(folder), /being changed by another process/);
    assert.ok(Date.now() - t0 >= 700, "it waited for the holder");
    assert.equal(readFileSync(file, "utf8"), before);
    assert.equal(holder.exitCode, null, "the holder was not disturbed");

    // N3: a session that never links or brings anything starts, is told what it needs and reads its status at once.
    const t1 = Date.now();
    const s = session(mk("lock", "plain"));
    assert.match(instructions(s), /MeshKore collaboration/);
    const st = await tool(s, "cluster", { action: "status" });
    assert.equal(st.isError, false, st.text);
    assert.equal(st.data.this_project, "not linked");
    assert.equal((await tool(s, "status", { action: "get" })).isError, false);
    const inside = session(folder);
    assert.equal((await tool(inside, "cluster", { action: "status" })).data.this_project.linked_by, folder);
    assert.ok(Date.now() - t1 < 1500, `informational lookups do not wait on the lock (${Date.now() - t1} ms)`);
    // Authorizing a start does wait on it, and refuses rather than decide beside it.
    setBringCommand([process.execPath, "-e", "process.exit(0)"]);
    setDialogHook(async () => "ok");
    const bring = await tool(inside, "cluster", { action: "bring", client: "codex", headless: true });
    setDialogHook(null);
    assert.equal(bring.data.error.code, "LINKS_BUSY", bring.text);
    assert.match(bring.data.error.message, /being changed by another process/);
    assert.equal(inside.store.managedRows().length, 0);

    // The holder dies without releasing anything: the lock is free at once, with nothing to clean up.
    holder.kill("SIGKILL");
    await until(() => holder.exitCode !== null || holder.signalCode !== null, 5000, "the holder ended");
    linkLimits.lockWaitMs = 2000;
    const t2 = Date.now();
    assert.equal(linkFolder(mk("lock", "two"), "ask").bring, "ask");
    assert.ok(Date.now() - t2 < 1500);
  } finally {
    linkLimits.lockWaitMs = saved;
    holder.kill("SIGKILL");
    setBringCommand(null);
  }
  reset();
});

/** Another spelling of the same folder where the volume ignores letter case; null where it does not. */
function otherCase(dir: string): string | null {
  const i = dir.lastIndexOf("/");
  const v = dir.slice(0, i + 1) + dir.slice(i + 1).toUpperCase();
  try {
    return v !== dir && statSync(v).ino === statSync(dir).ino ? v : null;
  } catch {
    return null;
  }
}

test("review 3 · B1 · a grant is found by what the folder is, not by how its path is spelled: a link, and another letter case, reach the same grant", (t) => {
  reset();
  const root = mk("spell", "projects");
  const priv = mk("spell", "projects", "private");
  const deep = mk("spell", "projects", "private", "deep");
  const wide = linkFolder(root, "edit");
  const narrow = linkFolder(priv, "no");
  assert.ok(Number.isSafeInteger(narrow.dev) && narrow.ino === statSync(priv).ino, "a link is stored with the identity of its folder");
  // Through a link to the folder, and through a link to the folder above it.
  const alias = join(realpathSync(home), "work", "spell", "alias");
  symlinkSync(priv, alias);
  const above = join(realpathSync(home), "work", "spell", "above");
  symlinkSync(root, above);
  for (const spelled of [alias, join(above, "private"), join(above, "private", "deep"), join(alias, "deep")]) assert.equal(grantFor(spelled).link?.bring, "no", spelled);
  assert.equal(linkOn(alias)!.link.path, priv, "the link is named by any spelling of its folder");
  assert.equal(under(priv, join(alias, "deep")), true);
  assert.equal(under(priv, join(above, "private")), true);
  assert.equal(under(priv, root), false);
  // A program inside the project is inside it however the project is spelled.
  writeFileSync(join(priv, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.equal(resolveCodexBin({ MESHKORE_CODEX_BIN: join(alias, "codex") }, { notUnder: priv }).path, null);
  assert.equal(resolveCodexBin({ MESHKORE_CODEX_BIN: join(above, "private", "codex") }, { notUnder: priv }).path, null);
  // Never the home directory or a folder that holds it, however spelled.
  const realHome = process.env.HOME;
  const userHome = mk("spell", "homes", "user");
  const homes = join(realpathSync(home), "work", "spell", "homes-alias");
  symlinkSync(mk("spell", "homes"), homes);
  process.env.HOME = join(homes, "user");
  try {
    assert.throws(() => linkFolder(userHome), /not a whole disk or home directory/);
    assert.throws(() => linkFolder(homes), /not a whole disk or home directory/);
    const upper = otherCase(mk("spell", "homes"));
    if (upper) assert.throws(() => linkFolder(upper), /not a whole disk or home directory/);
    assert.equal(linkFolder(mk("spell", "homes", "user", "code")).bring, "ask", "a folder inside it can be linked");
    unlinkFolder(mk("spell", "homes", "user", "code"));
  } finally {
    process.env.HOME = realHome;
  }
  // A linked path that now names another directory: that link is invalid, and nothing is granted under it.
  renameSync(priv, `${priv}-moved`);
  mkdirSync(join(priv, "deep"), { recursive: true });
  const replaced = grantFor(priv);
  assert.equal(replaced.rev, "unreadable");
  assert.equal(replaced.link, null, "not the wider link either");
  assert.match(replaced.why!, /no longer the folder that was linked.*links it again, or removes the link/s);
  assert.equal(grantFor(deep).rev, "unreadable");
  assert.equal(grantFor(root).link!.rev, wide.rev, "the folder above is not affected");
  // Removed by its path, or linked again: decided again.
  assert.equal((unlinkFolder(priv) as { path: string }).path, priv);
  assert.equal(grantFor(priv).link!.bring, "edit");
  linkFolder(priv, "no");
  assert.equal(grantFor(deep).link!.bring, "no");

  // The same folder in another letter case, where the volume ignores case.
  const upper = otherCase(priv);
  if (!upper) {
    reset();
    return t.skip("this volume distinguishes letter case: there is no second spelling of a folder name to test");
  }
  assert.equal(grantFor(upper).link?.bring, "no", "the narrower \"no\" decides, not the wider \"edit\"");
  assert.equal(grantFor(join(upper, "deep")).link?.bring, "no");
  assert.equal(under(priv, join(upper, "deep")), true);
  assert.equal(resolveCodexBin({ MESHKORE_CODEX_BIN: join(upper, "codex") }, { notUnder: priv }).path, null);
  assert.equal(linkFolder(upper, "no").path, priv, "linked again under another spelling: still one link, on the folder's own path");
  assert.equal(readLinks().folders.length, 2);
  assert.equal((unlinkFolder(upper) as { path: string }).path, priv, "removed under another spelling");
  reset();
});

test("review 3 · B3 · the stored setting is used only if all of it is well formed: one bad entry and nothing is allowed, changed or guessed", () => {
  reset();
  const root = mk("strict", "projects");
  const priv = mk("strict", "projects", "private");
  linkFolder(root, "edit");
  linkFolder(priv, "no");
  const file = join(home, "secrets", "links.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(good.v, 1);
  const child = good.folders.find((f: { path: string }) => f.path === priv);
  const withChild = (c: unknown): unknown => ({ ...good, folders: good.folders.map((f: unknown) => (f === child ? c : f)) });
  const { rev: _r, ...noRev } = child;
  const { ino: _i, ...noIno } = child;
  const { v: _v, ...noVersion } = good;
  const damaged: unknown[] = [
    {},
    { folders: [] },
    noVersion,
    { ...good, v: 2 },
    { ...good, extra: true },
    { ...good, rev: "" },
    { ...good, max_agents: "many" },
    { ...good, declined_at: "yesterday" },
    { ...good, folders: [...good.folders, child] },
    withChild(null),
    withChild("private"),
    withChild({ ...child, bring: "everything" }),
    withChild({ ...child, autoJoin: "yes" }),
    withChild({ ...child, path: "relative/path" }),
    withChild({ ...child, ino: "7" }),
    withChild({ ...child, note: "x" }),
    withChild(noRev),
    withChild(noIno),
  ];
  for (const d of damaged) {
    const text = JSON.stringify(d);
    writeFileSync(file, text);
    assert.throws(() => readLinks(), LinkStoreError, text);
    // Not the wider "edit" that is still well formed, and not an empty setting.
    for (const p of [priv, root]) assert.deepEqual([grantFor(p).link, grantFor(p).rev], [null, "unreadable"], text);
    assert.match(grantFor(priv).why!, /corrects or removes this file.*links\.json/s);
    assert.throws(() => linkFolder(priv, "edit"), /cannot be read.*Nothing was changed/s);
    assert.throws(() => unlinkFolder(root), /cannot be read/);
    assert.throws(() => setMaxAgents(1), /cannot be read/);
    assert.equal(readFileSync(file, "utf8"), text, "left exactly as it was: nothing is filtered out or rewritten");
  }
  writeFileSync(file, JSON.stringify(good));
  assert.equal(grantFor(priv).link!.bring, "no");
  reset();
});

test("review 3 · B4 · a command line is taken whole or not at all: a flag without a value never takes the next word, and anything unknown changes nothing", () => {
  reset();
  const cur = mk("cli", "current");
  const target = mk("cli", "private");
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", join(process.cwd(), "src/local/cli/main.ts"), ...args], { encoding: "utf8", env: { ...process.env, MESHKORE_PROJECT: cur } });
  // The folder named after a flag that carries no value is still the folder.
  const r = cli("link", "--no-auto-join", target, "--codex", "edit");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readLinks().folders.map(plain), [{ path: target, autoJoin: false, bring: "edit" }]);
  const before = readFileSync(join(home, "secrets", "links.json"), "utf8");
  for (const bad of [
    ["link", target, "--codex"],
    ["link", target, "--codex", "--no-auto-join"],
    ["link", target, "--codex="],
    ["link", target, cur],
    ["link", target, "--no-auto-join=yes"],
    ["link", target, "--codx", "advise"],
    ["link", "--max-agents"],
    ["link", "--max-agents", "2", "--everything"],
    ["unlink", target, cur],
    ["unlink", target, "--leave"],
    ["unlink", "--project"],
    ["status", "extra"],
    ["trust", "--project"],
    ["config", "set", "a", "b", "c"],
    ["disconnect", "claude", "--leave", "now"],
    ["connect", "claude", "--global-mcp", "extra"],
  ]) {
    const out = cli(...bad);
    assert.equal(out.status, 2, `${bad.join(" ")}: ${out.stdout}${out.stderr}`);
    assert.match(out.stderr, /Nothing was changed/);
    assert.equal(readFileSync(join(home, "secrets", "links.json"), "utf8"), before, bad.join(" "));
  }
  assert.deepEqual(parseArgs(["link", "--no-auto-join", "/x", "--codex=edit"]), { _: ["link", "/x"], flags: { "no-auto-join": true, codex: "edit" } });
  assert.deepEqual(parseArgs(["--direct", "connect", "claude", "--create", "team"]), { _: ["connect", "claude"], flags: { direct: true, create: "team" } });
  assert.throws(() => parseArgs(["--channel", "connect"]), ArgError, "a flag of another command");
  assert.throws(() => parseArgs(["--relay"]), ArgError);
  // A hook is run by the client on every event: it never fails on an argument.
  assert.deepEqual(parseArgs(["hook", "stop", "--anything"]), { _: ["hook", "stop"], flags: { anything: true } });
  assert.equal((unlinkFolder(target) as { path: string }).path, target);
  reset();
});
