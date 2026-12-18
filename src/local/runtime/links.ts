/**
 * Linked folders (AC-49): a one-time setting of this operating-system user, with two separate
 * permissions per folder. `autoJoin`: a session whose project is inside it needs no create or
 * join step (it is placed in its project's own team on this computer). `bring`: whether agents
 * there may bring Codex in, and with what the Codex they bring may do.
 *
 * Rules that hold here:
 * - Only the person grants: a local dialog, or the terminal. Nothing is ever linked automatically,
 *   and a question left unanswered grants nothing.
 * - A grant is decided on existing directories, by what they are on disk (device and inode), not
 *   by how their path is spelled: a project reached through another spelling of its path (another
 *   letter case on a volume that ignores case, a symlink) has the same grant. Each folder above the
 *   project is matched against the linked folders by identity, the nearest first.
 * - A link is stored with the identity of its folder. If its path no longer names that directory
 *   (replaced, moved, removed), the link is invalid: it grants nothing, and nothing is granted to
 *   what it would have covered, until the person links it again or removes it.
 * - The stored setting is used only if all of it is well formed. One entry that is not, or a shape
 *   this version does not know, makes the whole setting unreadable: nothing is dropped or guessed.
 * - A link covers the folder and every folder under it, including ones added later.
 * - The setting lives in this user's private state directory (a 0600 file in a 0700 directory),
 *   beside the open-team registry. That protects it from other users of the computer, not from a
 *   process already running unrestricted as this user. It holds no secret.
 * - "No setting yet" and "a setting that cannot be read" are different: on the second, no change
 *   is made (nothing readable is written over) and nothing is authorized.
 * - A change replaces the file whole (written beside it, read back, then moved into place): a
 *   failed write loses nothing, and a reader always sees one complete version, with no lock.
 * - Changes, and the read that authorizes a start, are serialized by a lock the operating system
 *   holds for the process (released by it when the process ends): it is never taken from a live
 *   holder, and nobody releases a lock that is not theirs. Reads that only inform take no lock.
 * - A link changes no trust level and no tool approval.
 */

import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { checkFile, stateDir, subDir } from "../paths.js";

/**
 * What agents in a linked folder may do about Codex. `ask`: a local dialog confirms each time (the
 * Codex then advises and changes no file). `advise`: bring it by themselves; it changes no file.
 * `edit`: bring it by themselves, and it may also change files inside the project. `no`: never.
 * None of the levels limits what Codex can read: it reads whatever this computer user can read.
 */
export type BringMode = "no" | "ask" | "advise" | "edit";
export const BRING_MODES: readonly BringMode[] = ["no", "ask", "advise", "edit"];

export interface Link {
  /** Absolute, symlinks resolved. Covers the folder and everything under it. */
  path: string;
  /** The directory that path named when the link was made. */
  dev: number;
  ino: number;
  /** Sessions there are placed in their project's team with no join step. */
  autoJoin: boolean;
  bring: BringMode;
  /** Names this grant as it was written: a new value at every change. What was started under an older one stops. */
  rev: string;
}

export interface Links {
  folders: Link[];
  /** Names the whole setting as it was written: a new value at every change of anything in it. */
  rev: string;
  /** When the person answered "not now" to the first-connection question: it is not asked again. */
  declined_at?: number;
  /** How many brought agents may run at once for this user (default 4). */
  max_agents?: number;
}

/** A directory as it was when the person was asked about it: its canonical path and its identity on disk. */
export interface FolderId {
  path: string;
  dev: number;
  ino: number;
}

export const DEFAULT_MAX_AGENTS = 4;
/** The grant revision of a project no link covers. */
export const UNLINKED = "unlinked";
/** The grant revision when the setting cannot be read: it equals no stored revision, so nothing is authorized on it. */
export const UNREADABLE = "unreadable";
/** The revision of a setting never written. */
const EMPTY = "empty";

export class LinkError extends Error {}
/** The setting exists and cannot be read (damaged, wrong owner, an I/O error): not the same as no setting. */
export class LinkStoreError extends LinkError {
  constructor(why: string) {
    super(`The linked-folder setting on this computer cannot be read (${why}). Nothing was changed and nothing is allowed on it. The person corrects or removes this file (removing it removes every link): ${join(stateDir(), "secrets", "links.json")}`);
  }
}

/** Timings. Changed only by tests. */
export const linkLimits = {
  /** How long a change waits for another process's change to finish. */
  lockWaitMs: 15_000,
};

const file = (): string => join(subDir("secrets"), "links.json");

// ── one writer, and one authorizing reader, at a time ──
let lock: { path: string; db: DatabaseSync } | null = null;
let depth = 0;

/**
 * Run `fn` holding this user's grants lock: the write lock of a small database file of its own,
 * which the operating system holds for this process and releases when it ends, however it ends.
 * There is nothing to recover and nothing to steal: a holder is never displaced, only waited for.
 * Order, always: this lock first, the store's write lock inside it; never the other way round.
 */
export function lockedLinks<T>(fn: () => T): T {
  if (depth > 0) return fn();
  const path = join(stateDir(), "grants.lock.db");
  if (!lock || lock.path !== path) {
    lock?.db.close();
    lock = { path, db: new DatabaseSync(path, { timeout: linkLimits.lockWaitMs }) };
  }
  const db = lock.db;
  try {
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(linkLimits.lockWaitMs))}`);
    db.exec("BEGIN IMMEDIATE");
  } catch {
    throw new LinkError("The linked-folder setting is being changed by another process. Nothing was changed here; try again in a moment.");
  }
  depth++;
  try {
    return fn();
  } finally {
    depth--;
    try {
      db.exec("ROLLBACK");
    } catch {
      /* nothing open */
    }
  }
}

/** The setting as stored now. No file: an empty setting. A file that cannot be read or understood: `LinkStoreError`. */
function load(): Links {
  let raw: string;
  try {
    const f = file();
    checkFile(f);
    raw = readFileSync(f, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { folders: [], rev: EMPTY };
    throw new LinkStoreError((e as NodeJS.ErrnoException).code ?? "refused");
  }
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    throw new LinkStoreError("not valid JSON");
  }
  return validate(j);
}

const VERSION = 1;
const only = (o: object, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/**
 * The stored setting, if every part of it is what this version writes: the version, every key,
 * every entry. Anything else (a missing or unknown key, a value of another type, an entry that is
 * not whole, two entries for one folder) is not a setting this version may use or rewrite.
 */
function validate(j: unknown): Links {
  const bad = (why: string): never => {
    throw new LinkStoreError(why);
  };
  if (!j || typeof j !== "object" || Array.isArray(j)) return bad("not a setting");
  const o = j as Record<string, unknown>;
  if (!only(o, ["v", "rev", "folders", "declined_at", "max_agents"])) return bad("it has a key this version does not know");
  if (o.v !== VERSION) return bad("it is not a version this program knows");
  if (typeof o.rev !== "string" || !o.rev) return bad("it has no revision");
  if (!Array.isArray(o.folders)) return bad("it has no list of folders");
  const folders: Link[] = [];
  o.folders.forEach((e: unknown, i: number) => {
    const where = `linked folder ${i + 1}`;
    if (!e || typeof e !== "object" || Array.isArray(e)) return bad(`${where} is not an entry`);
    const f = e as Record<string, unknown>;
    if (!only(f, ["path", "dev", "ino", "autoJoin", "bring", "rev"])) return bad(`${where} has a key this version does not know`);
    if (typeof f.path !== "string" || !isAbsolute(f.path)) return bad(`${where} has no absolute path`);
    if (!whole(f.dev) || !whole(f.ino)) return bad(`${where} has no folder identity`);
    if (typeof f.autoJoin !== "boolean") return bad(`${where} does not say whether sessions join by themselves`);
    if (typeof f.bring !== "string" || !(BRING_MODES as readonly string[]).includes(f.bring)) return bad(`${where} has an unknown level for Codex`);
    if (typeof f.rev !== "string" || !f.rev) return bad(`${where} has no revision`);
    if (folders.some((x) => x.path === f.path || (x.dev === f.dev && x.ino === f.ino))) return bad(`${where} names a folder that is listed twice`);
    folders.push({ path: f.path, dev: f.dev, ino: f.ino, autoJoin: f.autoJoin, bring: f.bring as BringMode, rev: f.rev });
    return undefined;
  });
  if (o.declined_at !== undefined && (typeof o.declined_at !== "number" || !Number.isFinite(o.declined_at))) return bad("its \"not now\" time is not a time");
  if (o.max_agents !== undefined && (!Number.isInteger(o.max_agents) || (o.max_agents as number) < 0 || (o.max_agents as number) > 64)) return bad("its limit of brought agents is not a number from 0 to 64");
  return { folders, rev: o.rev, ...(o.declined_at !== undefined ? { declined_at: o.declined_at as number } : {}), ...(o.max_agents !== undefined ? { max_agents: o.max_agents as number } : {}) };
}

/** Replace the setting whole: written beside it, flushed, read back, then moved into place. Until the move, the old one stands. */
function store(next: Links): void {
  const f = file();
  const tmp = `${f}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const text = JSON.stringify({ v: VERSION, ...next });
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (readFileSync(tmp, "utf8") !== text) throw new Error("read back differs");
    renameSync(tmp, f);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new LinkError(`The linked-folder setting could not be written (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Nothing was changed.`);
  }
}

/**
 * The setting as stored now, read without any lock (a change replaces the file whole, so this is
 * always one complete version). Throws `LinkStoreError` when it cannot be read.
 */
export function readLinks(): Links {
  return load();
}

/** Read, change and write as one step under the lock: a change is always made on the current value, and never on one that could not be read. */
function change<T>(fn: (l: Links) => { next: Omit<Links, "rev">; out: T } | { out: T }): T {
  return lockedLinks(() => {
    const r = fn(load());
    if ("next" in r) store({ ...r.next, rev: randomBytes(8).toString("hex") });
    return r.out;
  });
}

/** The existing directory a path names, canonical (`..` and symlinks resolved), or null: nothing is decided on a path that cannot be resolved. */
export function canonicalDir(folder: string): string | null {
  return folderId(folder)?.path ?? null;
}

/** The same, with the directory's identity on disk. */
export function folderId(folder: string): FolderId | null {
  try {
    // The system's own spelling of the path: on a volume that ignores letter case, the stored case.
    const path = realpathSync.native(resolve(folder));
    const st = statSync(path);
    return st.isDirectory() ? { path, dev: st.dev, ino: st.ino } : null;
  } catch {
    return null;
  }
}

/** `path` and every folder above it, nearest first, each with its identity; null when one of them cannot be examined. */
function chain(path: string): FolderId[] | null {
  const out: FolderId[] = [];
  for (let a = path; ; a = dirname(a)) {
    try {
      const st = statSync(a);
      out.push({ path: a, dev: st.dev, ino: st.ino });
    } catch {
      return null;
    }
    if (a === dirname(a)) return out;
  }
}

/**
 * `inner` is `outer` or inside it. Decided by what the folders are on disk: `inner`, or one of the
 * folders above it, is the directory `outer` is. Both the path as written and what it resolves to
 * are walked, so neither another spelling of a path (letter case, a link) nor a link placed inside
 * `outer` reads as outside. Path components decide for what does not exist.
 */
export function under(outer: string | FolderId, inner: string): boolean {
  const o = typeof outer === "string" ? folderId(outer) : outer;
  const written = resolve(inner);
  let real = written;
  try {
    real = realpathSync.native(written);
  } catch {
    /* does not exist: as written */
  }
  const base = o?.path ?? resolve(outer as string);
  if (isInside(base, written) || isInside(base, real)) return true;
  if (!o) return false;
  for (const start of new Set([written, real]))
    for (let a = start; ; a = dirname(a)) {
      try {
        const st = statSync(a);
        if (st.dev === o.dev && st.ino === o.ino) return true;
      } catch {
        /* not there: the folder above decides */
      }
      if (a === dirname(a)) break;
    }
  return false;
}

/**
 * Whether `id.path` still names the directory `id` was taken from. One check, on one open
 * directory: it is opened once, and what is open, what the path resolves to and what the path
 * names now must all be that same directory (device and inode), under that same canonical path.
 * A folder moved away, replaced by another at the same path, or turned into a link fails it.
 */
export function sameFolder(id: FolderId): boolean {
  let fd: number | null = null;
  try {
    if (process.platform !== "win32") {
      fd = openSync(id.path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const open = fstatSync(fd);
      if (open.dev !== id.dev || open.ino !== id.ino) return false;
    }
    // While it is held open its inode cannot be given to another directory.
    if (realpathSync.native(id.path) !== id.path) return false;
    const now = statSync(id.path);
    return now.isDirectory() && now.dev === id.dev && now.ino === id.ino;
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** `inner` is `outer` or under it. Compared by path segments: a sibling that shares a prefix is outside. */
export function isInside(outer: string, inner: string): boolean {
  const rel = relative(outer, inner);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep));
}

/** A folder that may be linked: an existing directory, never a whole disk or the whole home. */
export function linkable(folder: string): string {
  return linkTarget(folder).path;
}

/** Never a whole disk, the home directory, or a folder that holds the home directory: compared as folders on disk, not as spellings. */
function refuseWide(id: FolderId): void {
  if (id.path === parse(id.path).root || under(id, homedir()))
    throw new LinkError("Link a project folder or the folder that holds your projects, not a whole disk or home directory");
}

/** The same, with its identity: what a question to the person is asked about, and what is checked again before the grant is stored. */
export function linkTarget(folder: string): FolderId {
  const id = folderId(folder);
  if (!id) throw new LinkError(`"${resolve(folder)}" is not an existing folder`);
  refuseWide(id);
  return id;
}

const same = (a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * Link a folder (and everything under it). A link on the same folder is replaced; the most
 * specific link decides. Given the folder as the person saw it (`FolderId`), the grant is stored
 * on that path only if it still names that same directory: it is not resolved a second time.
 */
export function linkFolder(folder: string | FolderId, bring: BringMode = "ask", autoJoin = true): Link {
  return change((l) => {
    const id = typeof folder === "string" ? linkTarget(folder) : folder;
    refuseWide(id);
    if (!sameFolder(id)) throw new LinkError(`"${id.path}" changed while the question was open (moved, replaced or redirected). Nothing was granted.`);
    const link: Link = { path: id.path, dev: id.dev, ino: id.ino, autoJoin, bring, rev: randomBytes(8).toString("hex") };
    return { next: { ...l, folders: [...l.folders.filter((f) => f.path !== id.path && !same(f, id)), link].sort((a, b) => (a.path < b.path ? -1 : 1)) }, out: link };
  });
}

/** The stored link that `folder` names: by the directory it is now, or by the path it was linked under (a folder that is gone). */
const named = (l: Links, folder: string): Link | undefined => {
  const now = folderId(folder);
  const paths = [now?.path, resolve(folder)];
  return l.folders.find((f) => (now && same(f, now)) || paths.includes(f.path));
};

/** The link on exactly this folder (also one whose folder no longer exists), with the revision of the whole setting it was read from; or null. */
export function linkOn(folder: string): { link: Link; store: string } | null {
  const l = load();
  const link = named(l, folder);
  return link ? { link, store: l.rev } : null;
}

/**
 * Remove the link on exactly this folder. With `store`, only if the whole setting is still the
 * one that revision names (what a dialog showed, wider links included): otherwise "changed", and
 * nothing is removed. Returns the removed link, null when there is no such link, or "changed".
 */
export function unlinkFolder(folder: string, store?: string): Link | null | "changed" {
  return change<Link | null | "changed">((l) => {
    if (store !== undefined && l.rev !== store) return { out: "changed" };
    const hit = named(l, folder);
    return hit ? { next: { ...l, folders: l.folders.filter((f) => f !== hit) }, out: hit } : { out: null };
  });
}

/** How many brought agents may run at once for this user (the default when the setting cannot be read). */
export function maxAgents(): number {
  try {
    return load().max_agents ?? DEFAULT_MAX_AGENTS;
  } catch {
    return DEFAULT_MAX_AGENTS;
  }
}
export function setMaxAgents(n: number): void {
  if (!Number.isInteger(n) || n < 0 || n > 64) throw new LinkError("the number of brought agents is a whole number from 0 to 64");
  change((l) => ({ next: { ...l, max_agents: n }, out: undefined }));
}

/**
 * The link that decides for the folder `p`: each folder from `p` upwards, nearest first, is matched
 * against the linked folders by what it is on disk. `blocked`: a link that would decide is invalid
 * (its path no longer names the directory it was made for, or `p` lies under a path that was linked
 * as another directory, or a folder above `p` cannot be examined): nothing is granted there.
 */
function deciding(l: Links, p: FolderId): { link: Link | null; blocked?: string } {
  const up = chain(p.path);
  if (!up) return { link: null, blocked: p.path };
  for (const a of up)
    for (const f of l.folders) {
      if (same(f, a)) {
        const now = folderId(f.path);
        return now && same(now, f) ? { link: f } : { link: null, blocked: f.path };
      }
      // The path that was linked now names another directory.
      if (f.path === a.path) return { link: null, blocked: f.path };
    }
  return { link: null };
}

export interface Grant {
  link: Link | null;
  /** The grant's revision: the link's own, `UNLINKED`, or `UNREADABLE` when nothing can be authorized. */
  rev: string;
  /** Why nothing can be authorized (with `UNREADABLE`), in words for the person. */
  why?: string;
}

/**
 * What the person granted for `project`, read from the store now. A project that cannot be
 * resolved has no link. A setting that cannot be read, or a deciding link that is invalid, grants
 * nothing: no link, and a revision (`UNREADABLE`) that matches none.
 */
export function grantFor(project: string): Grant {
  const p = folderId(project);
  if (!p) return { link: null, rev: UNLINKED };
  try {
    const d = deciding(load(), p);
    if (d.blocked !== undefined)
      return { link: null, rev: UNREADABLE, why: `The linked folder "${d.blocked}" is no longer the folder that was linked (replaced, moved or out of reach). The person links it again, or removes the link (meshkore unlink "${d.blocked}").` };
    return { link: d.link, rev: d.link ? d.link.rev : UNLINKED };
  } catch (e) {
    return { link: null, rev: UNREADABLE, why: (e as Error).message };
  }
}

/** The link that covers `project`, read now; or null (also when nothing can be authorized). */
export function linkFor(project: string): Link | null {
  return grantFor(project).link;
}

/** The link that would decide for `folder` if `without` were removed (what an unlink leaves in force); null: none. Throws when that cannot be told. */
export function linkWithout(folder: string, without: Link): Link | null {
  const l = load();
  const rest = { ...l, folders: l.folders.filter((f) => f.path !== without.path) };
  const p = folderId(folder);
  // A folder that is gone: by the path it was linked under.
  if (!p) return rest.folders.filter((f) => isInside(f.path, resolve(folder))).sort((a, b) => b.path.length - a.path.length)[0] ?? null;
  const d = deciding(rest, p);
  if (d.blocked !== undefined) throw new LinkError(`The linked folder "${d.blocked}" is no longer the folder that was linked; what would apply afterwards cannot be told. The person links it again or removes that link first.`);
  return d.link;
}

/** "Not now": remembered, so the first-connection question is not repeated. */
export function declineLinks(): void {
  change((l) => ({ next: { ...l, declined_at: Date.now() }, out: undefined }));
}

/** The person has answered the first-connection question (linked something, or said not now). A setting that cannot be read asks nothing. */
export function linksDecided(): boolean {
  try {
    const l = load();
    return l.folders.length > 0 || l.declined_at !== undefined;
  } catch {
    return true;
  }
}

/** The folder that contains `project`, when it may be linked; else null. */
export function parentChoice(project: string): FolderId | null {
  try {
    return linkTarget(dirname(linkable(project)));
  } catch {
    return null;
  }
}
