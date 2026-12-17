/**
 * Where the runtime keeps its state: one directory per user, outside any
 * repository. `MESHKORE_HOME` overrides it (tests, throwaway installs).
 */

import { chmodSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

export function stateDir(): string {
  const env = process.env.MESHKORE_HOME;
  let dir: string;
  if (env && env.trim()) dir = env.trim();
  else if (platform() === "darwin") dir = join(homedir(), "Library", "Application Support", "MeshKore", "collab");
  else if (platform() === "win32") dir = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "MeshKore", "collab");
  else dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "meshkore", "collab");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* not ours to change (Windows) */
  }
  // A real path: unix sockets and the Codex listener refuse symlinked parents.
  return realpathSync(dir);
}

export function subDir(name: string): string {
  const d = join(stateDir(), name);
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}

export const shortHash = (s: string, n = 10): string => createHash("sha256").update(s).digest("hex").slice(0, n);

/** A local socket address: a unix socket path, or a named pipe on Windows. */
export function socketPath(group: string, name: string): string {
  if (platform() === "win32") return `\\\\.\\pipe\\meshkore-${shortHash(stateDir(), 8)}-${group}-${name}`;
  return join(subDir(group), `${name}.sock`);
}

/** The project a runtime is bound to: the host's project directory. */
export function projectDir(explicit?: string): string {
  const p = explicit || process.env.MESHKORE_PROJECT || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
