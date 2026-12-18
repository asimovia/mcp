// AC-44 · native setup dialogs: the commands built for each platform. Only macOS is run
// for real on this machine; Windows and Linux commands are checked here, not executed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { isolate } from "./helpers.js";
isolate();
const { dialogCommand, CLI_FALLBACK } = await import("../../src/local/cli/dialog.js");

const invite = "mk1.c_0123456789abcdef0123.ck_" + "ab".repeat(32) + "." + Buffer.alloc(32, 9).toString("base64url");
/** The system's own dialog programs, plus one Linux one when named: the full path each is run by. */
const only = (bin?: string) => (b: string): string | null =>
  b === "osascript" ? "/usr/bin/osascript" : b === "powershell.exe" ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" : b === bin ? "/usr/bin/" + b : null;
const none = only();
const kinds = ["confirm", "paste", "show"] as const;
const build = (platform: NodeJS.Platform, kind: (typeof kinds)[number], helper: (b: string) => string | null = none, display = true) =>
  dialogCommand(kind, "Create a private cluster?", { platform, helper, display, invite, tmpFile: () => "/tmp/x/invite.txt" });

test("the invite is never in a dialog's arguments, on any platform", () => {
  for (const [platform, helper] of [["darwin", none], ["win32", none], ["linux", only("zenity")], ["linux", only("kdialog")]] as const)
    for (const kind of kinds) {
      const c = build(platform, kind, helper)!;
      assert.ok(c, `${platform} ${kind}`);
      assert.ok(!c.args.some((a) => a.includes("mk1.") || a.includes("ck_")), `${platform} ${kind}: ${c.file} ${c.args.join(" ")}`);
    }
});

test("Windows: PowerShell reads its script on stdin; MessageBox, Get-Credential, a read-only text box", () => {
  const c = build("win32", "confirm")!;
  assert.match(c.file, /^C:\\Windows\\System32\\.*powershell\.exe$/);
  assert.deepEqual(c.args.slice(-2), ["-Command", "-"]);
  assert.match(c.input, /MessageBox\]::Show\('Create a private cluster\?','MeshKore','OKCancel'/);
  assert.match(build("win32", "paste")!.input, /Get-Credential -UserName 'invite'.*GetNetworkCredential\(\)\.Password/);
  const show = build("win32", "show")!.input;
  assert.match(show, /\$t\.ReadOnly=\$true; \$t\.Text='mk1\./);
  // A quote in a prompt cannot end the PowerShell literal.
  assert.match(dialogCommand("confirm", "it's", { platform: "win32", helper: none, display: true })!.input, /Show\('it''s'/);
});

test("Linux: zenity first, then kdialog; the shown invite comes from stdin or a 0600 file", () => {
  assert.deepEqual(build("linux", "paste", only("zenity"))!.args.slice(0, 1), ["--password"]);
  const zs = build("linux", "show", only("zenity"))!;
  assert.equal(zs.args[0], "--text-info");
  assert.equal(zs.input, invite);
  const ks = build("linux", "show", only("kdialog"))!;
  assert.deepEqual(ks.args.slice(2, 4), ["--textbox", "/tmp/x/invite.txt"]);
  assert.deepEqual(ks.file0600, { path: "/tmp/x/invite.txt", content: invite });
  assert.deepEqual(build("linux", "confirm", only("kdialog"))!.args.slice(2, 3), ["--yesno"]);
  assert.equal(build("linux", "confirm", (b) => (b === "zenity" || b === "kdialog" ? "/usr/bin/" + b : null))!.file, "/usr/bin/zenity");
});

test("no dialog available: null, and the caller's message names the exact terminal command", () => {
  assert.equal(build("linux", "paste", none), null);
  assert.equal(build("linux", "paste", only("zenity"), false), null, "no display");
  assert.match(CLI_FALLBACK, /meshkore connect <claude\|codex> --invite-stdin --project <dir>/);
});

test("macOS: osascript from stdin; only a valid invite enters a script", () => {
  const c = build("darwin", "show")!;
  assert.deepEqual([c.file, c.args], ["/usr/bin/osascript", ["-"]]);
  assert.throws(() => dialogCommand("show", "", { platform: "darwin", helper: none, display: true, invite: 'mk1." & do shell script "x' }));
});
