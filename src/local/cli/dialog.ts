// Sensitive values stay between the operator and a local native dialog.
// Only fixed prompts and validated base64url invite components enter the script.
import { execFile } from "node:child_process";
import { parseInvite } from "../protocol/invite.js";

async function dialog(script: string): Promise<string> {
  // Windows and Linux need their own native dialog (pending); until then, the terminal.
  if (process.platform !== "darwin")
    throw new Error(
      "Use local CLI setup on this platform: `meshkore-mcp connect <claude|codex> --invite-stdin --project <dir>` " +
        "(paste the invite, then Ctrl-D) to join, or `meshkore-mcp connect <claude|codex> --create <name> --project <dir>` to open a cluster",
    );
  return new Promise((resolve, reject) => {
    const child = execFile("/usr/bin/osascript", ["-"], { timeout: 120000, maxBuffer: 4096 }, (err, stdout) => {
      if (err) reject(new Error("Local confirmation cancelled or unavailable"));
      else resolve(stdout.trim());
    });
    child.stdin?.on("error", () => reject(new Error("Local dialog unavailable")));
    child.stdin?.end(script);
  });
}

export async function confirmLocal(prompt: string): Promise<void> {
  await dialog(`display dialog ${JSON.stringify(prompt)} with title "MeshKore" buttons {"Cancel", "Confirm"} default button "Cancel" cancel button "Cancel"`);
}

export function localInvite(): Promise<string> {
  return dialog('return text returned of (display dialog "Paste the private invite to join this session." with title "MeshKore" default answer "" with hidden answer)');
}

export async function showInvite(invite: string): Promise<void> {
  parseInvite(invite);
  await dialog(`display dialog "Copy this secret into the other device’s MeshKore dialog. Keep it out of chat." with title "MeshKore" default answer "${invite}" buttons {"Done"} default button "Done"`);
}
