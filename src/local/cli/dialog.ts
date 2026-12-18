// Sensitive values stay between the operator and a local native dialog.
// macOS: osascript. Windows: PowerShell (Get-Credential, WinForms), no dependencies.
// Linux: zenity or kdialog when present and a display is available.
// The invite never goes in a process's arguments nor in our output: it travels
// on the dialog's stdin (or a 0600 file the dialog reads, then deleted) and back
// on its stdout. Only fixed prompts and validated base64url invite parts enter a script.
// The program that shows a dialog is a fixed system one (never looked up on PATH): an answer is
// only the person's if the program asking is not one a project or another account could replace.
import { execFile } from "node:child_process";
import { realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse } from "node:path";
import { randomBytes } from "node:crypto";
import { parseInvite } from "../protocol/invite.js";
import { projectDir, subDir } from "../paths.js";
import { under } from "../runtime/links.js";

export type DialogKind = "confirm" | "paste" | "show" | "choose";

export interface DialogCommand {
  file: string;
  args: string[];
  /** Written to the dialog's stdin (a script, or the text to show). */
  input: string;
  /** A 0600 file holding the invite for a dialog that reads only files (kdialog); deleted afterwards. */
  file0600?: { path: string; content: string };
}

export const CLI_FALLBACK =
  "Use local CLI setup on this platform: `meshkore connect <claude|codex> --invite-stdin --project <dir>` " +
  "(paste the invite, then Ctrl-D) to join, or `meshkore connect <claude|codex> --create <name> --project <dir>` to open a cluster";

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
  o: { platform: NodeJS.Platform; helper: Helper; display: boolean; invite?: string; tmpFile?: () => string; options?: readonly string[] },
): DialogCommand | null {
  if (kind === "show") parseInvite(o.invite ?? ""); // only a valid invite (base64url parts) may enter a script
  const invite = o.invite ?? "";
  if (kind === "choose") return chooseCommand(text, o.options ?? [], o);
  if (o.platform === "darwin") {
    const osascript = o.helper("osascript");
    if (!osascript) return null;
    const script =
      kind === "confirm" ? `display dialog ${JSON.stringify(text)} with title "MeshKore" buttons {"Cancel", "Confirm"} default button "Cancel" cancel button "Cancel"`
      : kind === "paste" ? `return text returned of (display dialog ${JSON.stringify(PASTE_PROMPT)} with title "MeshKore" default answer "" with hidden answer)`
      : `display dialog ${JSON.stringify(SHOW_PROMPT)} with title "MeshKore" default answer "${invite}" buttons {"Done"} default button "Done"`;
    return { file: osascript, args: ["-"], input: script };
  }
  if (o.platform === "win32") {
    const powershell = o.helper("powershell.exe");
    if (!powershell) return null;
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
    return { file: powershell, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], input: script };
  }
  if (!o.display) return null;
  const zenity = o.helper("zenity");
  if (zenity) {
    if (kind === "confirm") return { file: zenity, args: ["--question", "--title=MeshKore", `--text=${text}`], input: "" };
    if (kind === "paste") return { file: zenity, args: ["--password", "--title=MeshKore " + PASTE_PROMPT], input: "" };
    // --text-info shows what it reads on stdin, selectable for copying.
    return { file: zenity, args: ["--text-info", "--title=MeshKore — " + SHOW_PROMPT, "--width=640", "--height=160"], input: invite };
  }
  const kdialog = o.helper("kdialog");
  if (kdialog) {
    if (kind === "confirm") return { file: kdialog, args: ["--title", "MeshKore", "--yesno", text], input: "" };
    if (kind === "paste") return { file: kdialog, args: ["--title", "MeshKore", "--password", PASTE_PROMPT], input: "" };
    const path = (o.tmpFile ?? (() => join(subDir("tmp"), `invite-${randomBytes(6).toString("hex")}.txt`)))();
    return { file: kdialog, args: ["--title", "MeshKore — " + SHOW_PROMPT, "--textbox", path, "640", "160"], input: "", file0600: { path, content: invite } };
  }
  return null;
}

/** Fixed labels only: a label is a button, a list row or a menu tag, never free text. */
const LABEL = /^[A-Za-z][A-Za-z ,]{0,39}$/;

/**
 * One question with two or three fixed answers; the dialog prints the chosen label. The first
 * option is the default: callers put the answer that changes nothing first.
 */
function chooseCommand(text: string, options: readonly string[], o: { platform: NodeJS.Platform; helper: Helper; display: boolean }): DialogCommand | null {
  if (options.length < 2 || options.length > 3 || !options.every((x) => LABEL.test(x))) throw new Error("a choice has two or three fixed labels");
  if (o.platform === "darwin") {
    const osascript = o.helper("osascript");
    if (!osascript) return null;
    const buttons = options.map((x) => JSON.stringify(x)).join(", ");
    return {
      file: osascript,
      args: ["-"],
      input: `return button returned of (display dialog ${JSON.stringify(text)} with title "MeshKore" buttons {${buttons}} default button ${JSON.stringify(options[0])})`,
    };
  }
  if (o.platform === "win32") {
    const powershell = o.helper("powershell.exe");
    if (!powershell) return null;
    const script =
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Windows.Forms;" +
      " $f=New-Object System.Windows.Forms.Form; $f.Text='MeshKore'; $f.Width=680; $f.Height=220; $f.StartPosition='CenterScreen'; $f.TopMost=$true;" +
      ` $l=New-Object System.Windows.Forms.Label; $l.Text=${psq(text)}; $l.Left=10; $l.Top=10; $l.Width=640; $l.Height=110; $f.Controls.Add($l);` +
      options
        .map((x, i) => ` $b${i}=New-Object System.Windows.Forms.Button; $b${i}.Text=${psq(x)}; $b${i}.Left=${10 + i * 220}; $b${i}.Top=130; $b${i}.Width=210; $b${i}.Add_Click({ $f.Tag=${psq(x)}; $f.Close() }); $f.Controls.Add($b${i});`)
        .join("") +
      " [void]$f.ShowDialog(); if (-not $f.Tag) { exit 1 }; [Console]::Out.Write($f.Tag)";
    return { file: powershell, args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"], input: script };
  }
  if (!o.display) return null;
  const zenity = o.helper("zenity");
  if (zenity) return { file: zenity, args: ["--list", "--title=MeshKore", `--text=${text}`, "--column=Answer", "--hide-header", ...options], input: "" };
  const kdialog = o.helper("kdialog");
  if (kdialog) return { file: kdialog, args: ["--title", "MeshKore", "--menu", text, ...options.flatMap((x) => [x, x])], input: "" };
  return null;
}

/** `MESHKORE_DIALOGS=off`: this process shows no dialog (automation, tests); every question counts as unanswered. */
const dialogsOff = (): boolean => process.env.MESHKORE_DIALOGS === "off";

export type DialogHook = (kind: DialogKind, text: string, options?: readonly string[]) => Promise<string>;
let hook: DialogHook | null = null;
/** Test hook: answer dialogs in place of the person. */
export function setDialogHook(h: DialogHook | null): void {
  hook = h;
}

/** The full path of the program that shows a dialog, or null when this machine has no trusted one. */
export type Helper = (bin: string) => string | null;

/** Where a dialog program may live: fixed system folders, never PATH. */
const SYSTEM_DIRS = (platform: NodeJS.Platform): string[] =>
  platform === "darwin" ? ["/usr/bin"] : platform === "win32" ? ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0"] : ["/usr/bin", "/bin"];

/**
 * The dialog program `bin` of this system, or null. It is taken only from a fixed system folder,
 * and only if what that name finally points at (links resolved) is a file that neither its group
 * nor others can write, in a folder they cannot write either, outside every project folder and
 * outside the home directory. Anything else: this machine has no dialog, and nothing is granted.
 */
export function trustedHelper(bin: string, o: { platform?: NodeJS.Platform; dirs?: string[]; outside?: string[] } = {}): string | null {
  const platform = o.platform ?? process.platform;
  const outside = (o.outside ?? [process.cwd(), safeProject(), homedir()])
    .map((d) => {
      try {
        return realpathSync(d);
      } catch {
        return "";
      }
    })
    .filter((d) => d && d !== parse(d).root);
  for (const dir of o.dirs ?? SYSTEM_DIRS(platform)) {
    try {
      const real = realpathSync(join(dir, bin));
      const st = statSync(real);
      if (!st.isFile()) continue;
      if (platform === "win32") {
        if (!real.toLowerCase().startsWith(dir.toLowerCase() + "\\")) continue;
      } else if (st.mode & 0o022 || statSync(dirname(real)).mode & 0o022) continue;
      if (outside.some((d) => under(d, real))) continue;
      return real;
    } catch {
      /* not there */
    }
  }
  return null;
}
function safeProject(): string {
  try {
    return projectDir();
  } catch {
    return "";
  }
}

async function dialog(kind: DialogKind, text: string, invite?: string, options?: readonly string[]): Promise<string> {
  if (hook) return hook(kind, text, options);
  if (dialogsOff()) throw new Error(CLI_FALLBACK);
  const cmd = dialogCommand(kind, text, {
    platform: process.platform,
    helper: trustedHelper,
    display: !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    invite,
    options,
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

/**
 * Ask the person one question with fixed answers. Returns the chosen label, or null when no
 * answer was given (no dialog on this machine, closed, timed out): the caller then changes nothing.
 */
export async function chooseLocal<T extends string>(prompt: string, options: readonly T[]): Promise<T | null> {
  try {
    const out = await dialog("choose", prompt, undefined, options);
    return options.find((x) => x === out) ?? null;
  } catch {
    return null;
  }
}
