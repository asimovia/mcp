// Sensitive values stay between the operator and a local native dialog.
// macOS: osascript. Windows: PowerShell (Get-Credential, WinForms), no dependencies.
// Linux: zenity or kdialog when present and a display is available.
// The invite never goes in a process's arguments nor in our output: it travels
// on the dialog's stdin (or a 0600 file the dialog reads, then deleted) and back
// on its stdout. Only fixed prompts and validated base64url invite parts enter a script.
import { execFile } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { randomBytes } from "node:crypto";
import { parseInvite } from "../protocol/invite.js";
import { subDir } from "../paths.js";

export type DialogKind = "confirm" | "paste" | "show";

export interface DialogCommand {
  file: string;
  args: string[];
  /** Written to the dialog's stdin (a script, or the text to show). */
  input: string;
  /** A 0600 file holding the invite for a dialog that reads only files (kdialog); deleted afterwards. */
  file0600?: { path: string; content: string };
}

export const CLI_FALLBACK =
  "Use local CLI setup on this platform: `meshkore-mcp connect <claude|codex> --invite-stdin --project <dir>` " +
  "(paste the invite, then Ctrl-D) to join, or `meshkore-mcp connect <claude|codex> --create <name> --project <dir>` to open a cluster";

const PASTE_PROMPT = "Paste the private invite to join this session.";
const SHOW_PROMPT = "Copy this secret into the other agent's MeshKore dialog. Keep it out of chat.";

/** A PowerShell single-quoted literal. */
const psq = (s: string): string => "'" + s.replace(/'/g, "''") + "'";

/**
 * The command for one dialog on one platform, or null when this machine has none
 * (then the caller gives the terminal command). Pure: tested without running anything.
 */
export function dialogCommand(
  kind: DialogKind,
  text: string,
  o: { platform: NodeJS.Platform; has: (bin: string) => boolean; display: boolean; invite?: string; tmpFile?: () => string },
): DialogCommand | null {
  if (kind === "show") parseInvite(o.invite ?? ""); // only a valid invite (base64url parts) may enter a script
  const invite = o.invite ?? "";
  if (o.platform === "darwin") {
    const script =
      kind === "confirm" ? `display dialog ${JSON.stringify(text)} with title "MeshKore" buttons {"Cancel", "Confirm"} default button "Cancel" cancel button "Cancel"`
      : kind === "paste" ? `return text returned of (display dialog ${JSON.stringify(PASTE_PROMPT)} with title "MeshKore" default answer "" with hidden answer)`
      : `display dialog ${JSON.stringify(SHOW_PROMPT)} with title "MeshKore" default answer "${invite}" buttons {"Done"} default button "Done"`;
    return { file: "/usr/bin/osascript", args: ["-"], input: script };
  }
  if (o.platform === "win32") {
    const head = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms;";
    const script =
      kind === "confirm"
        ? `${head} $r=[System.Windows.Forms.MessageBox]::Show(${psq(text)},'MeshKore','OKCancel','Question'); if ($r -ne 'OK') { exit 1 }`
        : kind === "paste"
          ? `${head} $c=Get-Credential -UserName 'invite' -Message ${psq(PASTE_PROMPT)}; if (-not $c) { exit 1 }; [Console]::Out.Write($c.GetNetworkCredential().Password)`
          : `${head} $f=New-Object System.Windows.Forms.Form; $f.Text='MeshKore'; $f.Width=640; $f.Height=170; $f.StartPosition='CenterScreen'; $f.TopMost=$true;` +
            ` $l=New-Object System.Windows.Forms.Label; $l.Text=${psq(SHOW_PROMPT)}; $l.Left=10; $l.Top=10; $l.Width=600; $f.Controls.Add($l);` +
            ` $t=New-Object System.Windows.Forms.TextBox; $t.ReadOnly=$true; $t.Text=${psq(invite)}; $t.Left=10; $t.Top=40; $t.Width=600; $f.Controls.Add($t);` +
            ` $b=New-Object System.Windows.Forms.Button; $b.Text='Done'; $b.Left=520; $b.Top=75; $b.DialogResult='OK'; $f.AcceptButton=$b; $f.Controls.Add($b);` +
            ` $f.Add_Shown({ $t.SelectAll(); $t.Focus() }); [void]$f.ShowDialog()`;
    // The script is read from stdin (`-Command -`), so neither it nor the invite is in the arguments.
    return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], input: script };
  }
  if (!o.display) return null;
  if (o.has("zenity")) {
    if (kind === "confirm") return { file: "zenity", args: ["--question", "--title=MeshKore", `--text=${text}`], input: "" };
    if (kind === "paste") return { file: "zenity", args: ["--password", "--title=MeshKore " + PASTE_PROMPT], input: "" };
    // --text-info shows what it reads on stdin, selectable for copying.
    return { file: "zenity", args: ["--text-info", "--title=MeshKore — " + SHOW_PROMPT, "--width=640", "--height=160"], input: invite };
  }
  if (o.has("kdialog")) {
    if (kind === "confirm") return { file: "kdialog", args: ["--title", "MeshKore", "--yesno", text], input: "" };
    if (kind === "paste") return { file: "kdialog", args: ["--title", "MeshKore", "--password", PASTE_PROMPT], input: "" };
    const path = (o.tmpFile ?? (() => join(subDir("tmp"), `invite-${randomBytes(6).toString("hex")}.txt`)))();
    return { file: "kdialog", args: ["--title", "MeshKore — " + SHOW_PROMPT, "--textbox", path, "640", "160"], input: "", file0600: { path, content: invite } };
  }
  return null;
}

function onPath(bin: string): boolean {
  return (process.env.PATH ?? "").split(delimiter).some((d) => d && existsSync(join(d, bin)));
}

async function dialog(kind: DialogKind, text: string, invite?: string): Promise<string> {
  const cmd = dialogCommand(kind, text, {
    platform: process.platform,
    has: onPath,
    display: !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    invite,
  });
  if (!cmd) throw new Error(CLI_FALLBACK);
  if (cmd.file0600) writeFileSync(cmd.file0600.path, cmd.file0600.content, { mode: 0o600, flag: "wx" });
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(cmd.file, cmd.args, { timeout: 120000, maxBuffer: 4096, windowsHide: false }, (err, stdout) => {
        if (err) reject(new Error((err as NodeJS.ErrnoException).code === "ENOENT" ? CLI_FALLBACK : "Local confirmation cancelled or unavailable"));
        else resolve(stdout.trim());
      });
      child.stdin?.on("error", () => reject(new Error("Local dialog unavailable")));
      child.stdin?.end(cmd.input);
    });
  } finally {
    if (cmd.file0600) rmSync(cmd.file0600.path, { force: true });
  }
}

export async function confirmLocal(prompt: string): Promise<void> {
  await dialog("confirm", prompt);
}

export function localInvite(): Promise<string> {
  return dialog("paste", PASTE_PROMPT);
}

export async function showInvite(invite: string): Promise<void> {
  await dialog("show", SHOW_PROMPT, invite);
}
