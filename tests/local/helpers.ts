import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Every local test runs in its own state directory, with secrets in files and no log file. */
export function isolate(): string {
  const home = mkdtempSync(join(tmpdir(), "mk-collab-"));
  process.env.MESHKORE_HOME = home;
  process.env.MESHKORE_SECRETS = "file";
  process.env.MESHKORE_LOG = "off";
  // No test opens a dialog on the machine it runs on: questions are answered through the dialog hook.
  process.env.MESHKORE_DIALOGS = "off";
  // No test hands a link to an application on the machine it runs on: links go to the opener hook.
  process.env.MESHKORE_APP_LINKS = "off";
  // A test started from inside a client must not take that client's session for its own.
  delete process.env.CLAUDE_CODE_SESSION_ID;
  delete process.env.CODEX_THREAD_ID;
  return home;
}

export async function until(cond: () => boolean, ms = 4000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export const FAST = {
  timing: { sweepMs: 40, retryMs: [300, 600] },
  linkTiming: { backoffMinMs: 40, backoffMaxMs: 300, pingMs: 1000, pongTimeoutMs: 500 },
  limits: { cooldownMs: 0, stateMinMs: 200 },
};
