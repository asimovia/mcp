/**
 * Secrets: the invite parts and the identity seeds of one membership.
 *
 * Kept in the OS keychain when there is one, else in a `0600` file under the
 * state directory. `MESHKORE_SECRETS=file` forces the file (tests, CI).
 * Values are handed to the keychain tools on stdin, never in argv.
 */

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { join } from "node:path";
import { checkFile, subDir } from "../paths.js";
import { registerSecret } from "../log.js";

const SERVICE = "meshkore-collab";

export interface MembershipSecret {
  token: string;
  secret: string;
  ed: string;
  x: string;
}

export type Backend = "keychain" | "secret-service" | "file";

function has(cmd: string): boolean {
  const r = spawnSync(platform() === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
  return r.status === 0;
}

let cached: Backend | undefined;

export function backend(): Backend {
  if (cached) return cached;
  const forced = process.env.MESHKORE_SECRETS;
  if (forced === "file") return (cached = "file");
  if (platform() === "darwin" && has("security")) return (cached = "keychain");
  if (platform() === "linux" && has("secret-tool") && process.env.DBUS_SESSION_BUS_ADDRESS) return (cached = "secret-service");
  return (cached = "file");
}

/** Test hook: forget the detected backend. */
export function resetBackend(): void {
  cached = undefined;
}

const fileFor = (account: string): string => join(subDir("secrets"), account.replace(/[^A-Za-z0-9_.-]/g, "_") + ".json");

// `security -i` reads commands from stdin, so the value is not in any argv.
const q = (s: string): string => '"' + s.replace(/(["\\])/g, "\\$1") + '"';

function putFile(account: string, value: string): void {
  const f = fileFor(account);
  checkFile(f);
  writeFileSync(f, value, { mode: 0o600, flag: "wx" });
  chmodSync(f, 0o600);
}

export function putSecret(account: string, s: MembershipSecret): Backend {
  registerSecret(s.token, s.secret, s.ed, s.x);
  return putValue(account, JSON.stringify(s));
}

/** Any private value of this user, by account: the keychain when there is one, else a 0600 file. */
export function putValue(account: string, value: string): Backend {
  const b = backend();
  if (b === "keychain") {
    const r = spawnSync("/usr/bin/security", ["-i"], {
      input: `add-generic-password -U -s ${q(SERVICE)} -a ${q(account)} -w ${q(value)}\n`,
      encoding: "utf8",
    });
    if (r.status === 0 && !/error|SecKeychain/i.test(r.stderr || "")) return b;
  } else if (b === "secret-service") {
    const r = spawnSync("secret-tool", ["store", "--label", `MeshKore ${account}`, "service", SERVICE, "account", account], {
      input: value,
      encoding: "utf8",
    });
    if (r.status === 0) return b;
  }
  putFile(account, value);
  return "file";
}

export function getValue(account: string): string | null {
  let raw: string | null = null;
  const b = backend();
  if (b === "keychain") {
    const r = spawnSync("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", account, "-w"], { encoding: "utf8" });
    if (r.status === 0) raw = r.stdout.trim();
  } else if (b === "secret-service") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE, "account", account], { encoding: "utf8" });
    if (r.status === 0 && r.stdout) raw = r.stdout.trim();
  }
  if (raw === null) {
    const f = fileFor(account);
    checkFile(f);
    if (existsSync(f)) raw = readFileSync(f, "utf8");
  }
  return raw || null;
}

export function getSecret(account: string): MembershipSecret | null {
  const raw = getValue(account);
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as MembershipSecret;
    if (!s.token || !s.secret || !s.ed || !s.x) return null;
    registerSecret(s.token, s.secret, s.ed, s.x);
    return s;
  } catch {
    return null;
  }
}

export function deleteSecret(account: string): void {
  const b = backend();
  if (b === "keychain") spawnSync("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", account], { stdio: "ignore" });
  else if (b === "secret-service") spawnSync("secret-tool", ["clear", "service", SERVICE, "account", account], { stdio: "ignore" });
  rmSync(fileFor(account), { force: true });
}

export const secretAccount = (cluster: string, agent: string): string => `${cluster}.${agent}`;
