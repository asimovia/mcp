/**
 * The durable store: memberships, roster cache, inbox, outbox, threads,
 * session mappings, activations and notices, in one SQLite file under the
 * state directory. Several runtime processes open it at once (one per
 * session), so it runs in WAL mode with a busy timeout, and every row is
 * scoped by (cluster, agent).
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { chmodSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { log } from "../log.js";
import { join } from "node:path";
import { checkFile, stateDir } from "../paths.js";

/** Bumped whenever SCHEMA changes: a store already at this version skips the migration. */
const SCHEMA_VERSION = 5;
/** How long one statement waits for another process's lock before SQLITE_BUSY. */
const BUSY_MS = 15_000;

/** How long a session name, a named identity nobody takes and a released handle are remembered. */
export const NAME_RETENTION_MS = 30 * 86_400_000;

const busy = (e: unknown): boolean => /database is locked|SQLITE_BUSY|database table is locked/i.test((e as Error)?.message ?? "");
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Run `fn`, retrying while another process holds the lock past the busy timeout
 * (a migration, a checkpoint). Startup paths (MCP server, hooks, launcher) all
 * open the store at once; none of them may fail for contention.
 */
export function withBusyRetry<T>(what: string, fn: () => T, attempts = 8): T {
  for (let i = 1; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (!busy(e) || i >= attempts) throw e;
      log("info", "store busy; retrying", { what, attempt: i });
      sleepSync(50 * 2 ** Math.min(i, 6) * (0.5 + Math.random()));
    }
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS memberships(
  cluster TEXT NOT NULL, agent TEXT NOT NULL, base_agent TEXT NOT NULL, project TEXT NOT NULL,
  kind TEXT NOT NULL, relay TEXT NOT NULL, name TEXT, did TEXT NOT NULL, pk TEXT NOT NULL,
  created_at INTEGER NOT NULL, label TEXT, used_at INTEGER, PRIMARY KEY(cluster, agent));
CREATE TABLE IF NOT EXISTS peers(
  cluster TEXT NOT NULL, agent TEXT NOT NULL, peer TEXT NOT NULL, did TEXT, pk TEXT, kind TEXT,
  verified INTEGER NOT NULL DEFAULT 0, online INTEGER NOT NULL DEFAULT 0, state TEXT, seen_at INTEGER,
  PRIMARY KEY(cluster, agent, peer));
CREATE TABLE IF NOT EXISTS peer_keys(cluster TEXT NOT NULL, agent TEXT NOT NULL, peer TEXT NOT NULL,
  did TEXT NOT NULL, pk TEXT NOT NULL, PRIMARY KEY(cluster,agent,peer));
CREATE TABLE IF NOT EXISTS direct_clusters(cluster TEXT PRIMARY KEY, token_hash TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS trust(cluster TEXT NOT NULL, peer TEXT NOT NULL, level TEXT NOT NULL, PRIMARY KEY(cluster, peer));
CREATE TABLE IF NOT EXISTS outbox(
  id TEXT PRIMARY KEY, cluster TEXT NOT NULL, agent TEXT NOT NULL, peer TEXT NOT NULL, thread TEXT NOT NULL,
  type TEXT NOT NULL, k TEXT NOT NULL, envelope TEXT NOT NULL, state TEXT NOT NULL, reason TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER, expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS outbox_open ON outbox(cluster, agent, state);
CREATE TABLE IF NOT EXISTS inbox(
  cluster TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL, peer TEXT NOT NULL, thread TEXT NOT NULL,
  type TEXT NOT NULL, k TEXT NOT NULL, envelope TEXT NOT NULL, received_at INTEGER NOT NULL,
  wake INTEGER NOT NULL DEFAULT 0, delivered_at INTEGER, surfaced_at INTEGER, receipt TEXT, receipt_reason TEXT,
  PRIMARY KEY(cluster, agent, id));
CREATE INDEX IF NOT EXISTS inbox_pending ON inbox(cluster, agent, wake, received_at);
CREATE INDEX IF NOT EXISTS inbox_thread ON inbox(cluster, agent, thread);
CREATE TABLE IF NOT EXISTS local_channels(
  cluster TEXT NOT NULL, first_did TEXT NOT NULL, second_did TEXT NOT NULL,
  thread TEXT NOT NULL UNIQUE, PRIMARY KEY(cluster, first_did, second_did));
CREATE TABLE IF NOT EXISTS threads(
  cluster TEXT NOT NULL, agent TEXT NOT NULL, thread TEXT NOT NULL, peer TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
  hop INTEGER NOT NULL DEFAULT 1, subject TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(cluster, agent, thread));
CREATE TABLE IF NOT EXISTS runtimes(
  instance TEXT PRIMARY KEY, pid INTEGER NOT NULL, ancestors TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL,
  socket TEXT NOT NULL, session_id TEXT, role TEXT NOT NULL DEFAULT 'mcp', started_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS claims(cluster TEXT NOT NULL, agent TEXT NOT NULL, instance TEXT NOT NULL, pid INTEGER NOT NULL, PRIMARY KEY(cluster, agent));
CREATE TABLE IF NOT EXISTS sessions(
  kind TEXT NOT NULL, cluster TEXT NOT NULL, agent TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL,
  active_turn TEXT, instance TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY(kind, cluster, agent, project));
CREATE TABLE IF NOT EXISTS session_budget(project TEXT, kind TEXT, instance TEXT, session TEXT, ts INTEGER);
CREATE TABLE IF NOT EXISTS activations(cluster TEXT NOT NULL, agent TEXT NOT NULL, peer TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notices(
  id INTEGER PRIMARY KEY AUTOINCREMENT, cluster TEXT NOT NULL, agent TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, shown_at INTEGER);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS session_names(
  kind TEXT NOT NULL, project TEXT NOT NULL, session_id TEXT NOT NULL, name TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(kind, project, session_id));
CREATE TABLE IF NOT EXISTS managed(
  project TEXT NOT NULL, cluster TEXT NOT NULL, client TEXT NOT NULL, generation TEXT NOT NULL, state TEXT NOT NULL,
  pid INTEGER NOT NULL DEFAULT 0, instance TEXT, agent TEXT, profile TEXT NOT NULL, error TEXT, failures INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL, started_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, log TEXT,
  grant_rev TEXT NOT NULL DEFAULT '', child_pid INTEGER NOT NULL DEFAULT 0, pid_start TEXT NOT NULL DEFAULT '', child_start TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(project, cluster, client));
CREATE TABLE IF NOT EXISTS handle_moves(
  cluster TEXT NOT NULL, handle TEXT NOT NULL, did TEXT NOT NULL, moved_to TEXT NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY(cluster, handle, did));
`;

/** Where the conversation of a session hosted by the Codex application is kept, per membership. Removed with the membership and when its handle changes hands. */
export const appThreadKey = (cluster: string, agent: string): string => `codex-app-thread|${cluster}|${agent}`;

export interface MembershipRow {
  cluster: string;
  agent: string;
  base_agent: string;
  project: string;
  kind: string;
  relay: string;
  name: string | null;
  did: string;
  pk: string;
  created_at: number;
  /** The session name this handle carries (`<base>-<label>`); null for a provisional handle. */
  label?: string | null;
  /** Last time a session took this identity. */
  used_at?: number | null;
}

/** What a verified handle and identity mean against what this agent has pinned. */
export interface Identified {
  ok: boolean;
  /** The same identity was pinned under this other handle: it renamed itself. */
  renamedFrom?: string;
  /** Another identity held this handle before and released it by renaming. */
  reused?: boolean;
}

export interface OutboxRow {
  id: string;
  cluster: string;
  agent: string;
  peer: string;
  thread: string;
  type: string;
  k: string;
  envelope: string;
  state: string;
  reason: string | null;
  attempts: number;
  next_at: number | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

export interface InboxRow {
  cluster: string;
  agent: string;
  id: string;
  peer: string;
  thread: string;
  type: string;
  k: string;
  envelope: string;
  received_at: number;
  wake: number;
  delivered_at: number | null;
  surfaced_at: number | null;
  receipt: string | null;
  receipt_reason: string | null;
}

export interface RuntimeRow {
  instance: string;
  pid: number;
  ancestors: string;
  project: string;
  kind: string;
  socket: string;
  session_id: string | null;
  /** `mcp` (a client's own server), `launcher` (a host adapter that also serves tools to its client's server). */
  role: string;
  started_at: number;
}

/** One agent a session brought in: at most one per project, team and client. */
export interface ManagedRow {
  project: string;
  cluster: string;
  client: string;
  /** Names one start: a process changes only the row of its own generation. */
  generation: string;
  /**
   * starting → ready → stopping; or failed (kept for the backoff). `stopping` holds the registration
   * until the agent's processes are confirmed gone: only then is the row deleted.
   */
  state: "starting" | "ready" | "stopping" | "failed";
  pid: number;
  /** The runtime instance of the managed process, written by itself: with the pid, what proves its identity. */
  instance: string | null;
  agent: string | null;
  profile: string;
  /** A fixed code, never text from another program. */
  error: string | null;
  failures: number;
  /** While starting: until when the start is considered alive without further proof. */
  lease_until: number;
  started_at: number;
  updated_at: number;
  log: string | null;
  /** The revision of the person's grant this start was authorized under: the agent runs only while it is the current one. */
  grant_rev: string;
  /** The app-server the managed process owns (leader of its own process group), for checking that it is gone. Never signalled from a row. */
  child_pid: number;
  /** When each of the two processes started, as the system reports it: with the pid, what tells the recorded process from a later one given the same number. Empty where the system cannot say. */
  pid_start: string;
  child_start: string;
}

/** Delivery states in the order evidence accumulates (collaboration.md §6.1). */
export const STATE_RANK: Record<string, number> = {
  queued: 0,
  sent: 1,
  relay_acknowledged: 2,
  received_by_runtime: 3,
  accepted_by_session: 4,
  processing: 5,
  responded: 6,
  failed: 9,
  expired: 9,
};

/** When a process started, as the system reports it (one fixed form, whatever the locale or time zone); empty when it cannot be told. */
export function procStart(pid: number): string {
  if (!pid || process.platform === "win32") return "";
  for (const ps of ["/bin/ps", "/usr/bin/ps"]) {
    try {
      const r = spawnSync(ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 3000, env: { LC_ALL: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "ignore"] });
      if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
      if (r.error === undefined) return "";
    } catch {
      /* next */
    }
  }
  return "";
}

/**
 * Whether the process recorded as (`pid`, `start`) is still there. Dead is only said when it is
 * proven: no process has that number, or the one that has it started at another time. Where the
 * start time cannot be compared, a live process with that number counts as the recorded one.
 */
export function sameProc(pid: number, start: string): boolean {
  if (!pid || !pidAlive(pid)) return false;
  if (!start) return true;
  const now = procStart(pid);
  return !now || now === start;
}

export function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class Store {
  readonly db: DatabaseSync;

  constructor(file?: string) {
    const path = file ?? join(stateDir(), "collab.db");
    if (path !== ":memory:") for (const suffix of ["", "-wal", "-shm", "-journal"]) checkFile(path + suffix);
    // The busy timeout comes first (the constructor's option): every later statement,
    // including the switch to WAL, then waits for another process instead of failing.
    this.db = withBusyRetry("open", () => new DatabaseSync(path, { timeout: BUSY_MS }));
    try {
      withBusyRetry("pragmas", () => {
        this.db.exec(`PRAGMA busy_timeout=${BUSY_MS}`);
        // WAL is persistent in the file: only the first opener switches it.
        if (path !== ":memory:" && (this.db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode !== "wal")
          this.db.exec("PRAGMA journal_mode=WAL");
        this.db.exec("PRAGMA synchronous=NORMAL");
      });
      // One process migrates, under the database's own write lock (BEGIN IMMEDIATE);
      // the others wait for it, then see the version and skip.
      withBusyRetry("migrate", () => this.migrate());
    } catch (e) {
      this.close();
      throw e;
    }
    if (path !== ":memory:") {
      try {
        chmodSync(path, 0o600);
      } catch {
        /* Windows */
      }
    }
  }

  private migrate(): void {
    if ((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= SCHEMA_VERSION) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if ((this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version < SCHEMA_VERSION) {
        this.db.exec(SCHEMA);
        // Version 2: a membership carries its session name and when it was last taken.
        const cols = new Set((this.db.prepare("PRAGMA table_info(memberships)").all() as { name: string }[]).map((c) => c.name));
        if (!cols.has("label")) this.db.exec("ALTER TABLE memberships ADD COLUMN label TEXT");
        if (!cols.has("used_at")) this.db.exec("ALTER TABLE memberships ADD COLUMN used_at INTEGER");
        // Version 4: a managed agent carries the grant it was started under and the process it owns.
        const managed = new Set((this.db.prepare("PRAGMA table_info(managed)").all() as { name: string }[]).map((c) => c.name));
        if (!managed.has("grant_rev")) this.db.exec("ALTER TABLE managed ADD COLUMN grant_rev TEXT NOT NULL DEFAULT ''");
        if (!managed.has("child_pid")) this.db.exec("ALTER TABLE managed ADD COLUMN child_pid INTEGER NOT NULL DEFAULT 0");
        if (!managed.has("pid_start")) this.db.exec("ALTER TABLE managed ADD COLUMN pid_start TEXT NOT NULL DEFAULT ''");
        if (!managed.has("child_start")) this.db.exec("ALTER TABLE managed ADD COLUMN child_start TEXT NOT NULL DEFAULT ''");
        this.db.exec(`PRAGMA user_version=${SCHEMA_VERSION}`);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* nothing open */
      }
      throw e;
    }
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  run(sql: string, ...p: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...p).changes);
  }
  get<T>(sql: string, ...p: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...p) as T | undefined;
  }
  all<T>(sql: string, ...p: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...p) as T[];
  }

  // ── memberships and claims ──
  memberships(project?: string, kind?: string): MembershipRow[] {
    if (project && kind) return this.all("SELECT * FROM memberships WHERE project=? AND kind=? ORDER BY created_at, agent", project, kind);
    return this.all("SELECT * FROM memberships ORDER BY created_at, agent");
  }
  membership(cluster: string, agent: string): MembershipRow | undefined {
    return this.get("SELECT * FROM memberships WHERE cluster=? AND agent=?", cluster, agent);
  }
  putMembership(m: MembershipRow): void {
    this.run(
      "INSERT OR REPLACE INTO memberships(cluster,agent,base_agent,project,kind,relay,name,did,pk,created_at,label,used_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
      m.cluster, m.agent, m.base_agent, m.project, m.kind, m.relay, m.name, m.did, m.pk, m.created_at, m.label ?? null, m.used_at ?? null,
    );
  }
  touchMembership(cluster: string, agent: string): void {
    this.run("UPDATE memberships SET used_at=? WHERE cluster=? AND agent=?", Date.now(), cluster, agent);
  }
  /**
   * A session takes a new handle and keeps its identity: the membership and everything scoped to it
   * move to `to`, the claim follows, and the old handle is recorded as released by this identity.
   */
  moveMembership(row: MembershipRow, to: string, label: string | null, instance: string): MembershipRow {
    const next: MembershipRow = { ...row, agent: to, label, used_at: Date.now() };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const t of ["peers", "peer_keys", "outbox", "inbox", "threads", "activations", "notices", "sessions"]) {
        this.run(`DELETE FROM ${t} WHERE cluster=? AND agent=?`, row.cluster, to);
        this.run(`UPDATE ${t} SET agent=? WHERE cluster=? AND agent=?`, to, row.cluster, row.agent);
      }
      this.run("DELETE FROM memberships WHERE cluster=? AND agent=?", row.cluster, row.agent);
      // A handle that changes hands carries no conversation with it: the session that holds one records it again.
      for (const h of [row.agent, to]) this.run("DELETE FROM kv WHERE k=?", appThreadKey(row.cluster, h));
      this.run("DELETE FROM claims WHERE cluster=? AND agent=?", row.cluster, row.agent);
      this.putMembership(next);
      this.run("INSERT OR REPLACE INTO claims(cluster,agent,instance,pid) VALUES(?,?,?,?)", row.cluster, to, instance, process.pid);
      this.run("DELETE FROM handle_moves WHERE cluster=? AND handle=? AND did=?", row.cluster, to, row.did);
      this.run("INSERT OR REPLACE INTO handle_moves(cluster,handle,did,moved_to,at) VALUES(?,?,?,?,?)", row.cluster, row.agent, row.did, to, Date.now());
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return next;
  }
  deleteMembership(cluster: string, agent: string): void {
    for (const t of ["memberships", "peers", "peer_keys", "outbox", "inbox", "threads", "claims", "activations", "notices", "sessions"])
      this.run(`DELETE FROM ${t} WHERE cluster=? AND agent=?`, cluster, agent);
    this.run("DELETE FROM kv WHERE k=?", appThreadKey(cluster, agent));
  }

  /**
   * Pin on first authenticated contact, by handle and by identity. A handle never changes identity
   * unless the identity that held it was seen under another handle (it renamed itself and released
   * this one); an identity seen under a new handle is the same peer, renamed. A key never changes.
   */
  identify(cluster: string, agent: string, peer: string, did: string, pk: string): Identified {
    const at = this.get<{ did: string; pk: string }>("SELECT did, pk FROM peer_keys WHERE cluster=? AND agent=? AND peer=?", cluster, agent, peer);
    if (at && at.did === did) return { ok: at.pk === pk };
    const prev = this.get<{ peer: string; pk: string }>("SELECT peer, pk FROM peer_keys WHERE cluster=? AND agent=? AND did=? AND peer<>?", cluster, agent, did, peer);
    if (prev && prev.pk !== pk) return { ok: false };
    if (at) {
      // Another identity is pinned here: only a handle it released may be taken.
      if (!this.get("SELECT 1 FROM handle_moves WHERE cluster=? AND handle=? AND did=?", cluster, peer, at.did)) return { ok: false };
      this.run("DELETE FROM peer_keys WHERE cluster=? AND agent=? AND peer=?", cluster, agent, peer);
    }
    if (prev) {
      this.run("DELETE FROM peer_keys WHERE cluster=? AND agent=? AND peer=?", cluster, agent, prev.peer);
      this.run("INSERT OR REPLACE INTO handle_moves(cluster,handle,did,moved_to,at) VALUES(?,?,?,?,?)", cluster, prev.peer, did, peer, Date.now());
    }
    // Back on a handle it once left: that old release no longer holds.
    this.run("DELETE FROM handle_moves WHERE cluster=? AND handle=? AND did=?", cluster, peer, did);
    this.run("INSERT OR REPLACE INTO peer_keys VALUES(?,?,?,?,?)", cluster, agent, peer, did, pk);
    const reused = !!at || !!this.movedFrom(cluster, peer, did);
    return { ok: true, ...(prev ? { renamedFrom: prev.peer } : {}), ...(reused ? { reused } : {}) };
  }
  pin(cluster: string, agent: string, peer: string, did: string, pk: string): boolean {
    return this.identify(cluster, agent, peer, did, pk).ok;
  }
  /** The handle this agent has pinned for an identity. */
  pinnedHandle(cluster: string, agent: string, did: string): string | undefined {
    return this.get<{ peer: string }>("SELECT peer FROM peer_keys WHERE cluster=? AND agent=? AND did=?", cluster, agent, did)?.peer;
  }
  /** A peer was seen under a new handle: what this agent keeps about it follows. */
  renamePeer(cluster: string, agent: string, from: string, to: string): void {
    for (const t of ["outbox", "inbox", "threads", "activations"]) this.run(`UPDATE ${t} SET peer=? WHERE cluster=? AND agent=? AND peer=?`, to, cluster, agent, from);
    // Its trust level follows the identity; the released handle goes back to the default.
    this.run("UPDATE OR IGNORE trust SET peer=? WHERE cluster=? AND peer=?", to, cluster, from);
    this.run("DELETE FROM trust WHERE cluster=? AND peer=?", cluster, from);
    this.run("DELETE FROM peers WHERE cluster=? AND agent=? AND peer=?", cluster, agent, from);
  }
  /** Where the identity that last released `handle` went. `notDid`: only a release by another identity. */
  movedFrom(cluster: string, handle: string, notDid?: string): { did: string; moved_to: string; at: number } | undefined {
    return notDid
      ? this.get("SELECT did, moved_to, at FROM handle_moves WHERE cluster=? AND handle=? AND did<>? ORDER BY at DESC LIMIT 1", cluster, handle, notDid)
      : this.get("SELECT did, moved_to, at FROM handle_moves WHERE cluster=? AND handle=? ORDER BY at DESC LIMIT 1", cluster, handle);
  }
  /** The handle an identity had before `handle`, when it renamed itself after `since`. */
  movedTo(cluster: string, handle: string, did: string, since: number): string | undefined {
    return this.get<{ handle: string }>("SELECT handle FROM handle_moves WHERE cluster=? AND moved_to=? AND did=? AND at>=? ORDER BY at DESC LIMIT 1", cluster, handle, did, since)?.handle;
  }

  // ── session names ──
  sessionName(kind: string, project: string, session: string): string | undefined {
    return this.get<{ name: string }>("SELECT name FROM session_names WHERE kind=? AND project=? AND session_id=?", kind, project, session)?.name;
  }
  setSessionName(kind: string, project: string, session: string, name: string): void {
    this.run("INSERT OR REPLACE INTO session_names(kind,project,session_id,name,updated_at) VALUES(?,?,?,?,?)", kind, project, session, name, Date.now());
  }

  /** Take the (cluster, agent) identity for this process, unless a live process holds it. */
  claim(cluster: string, agent: string, instance: string): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const c = this.get<{ instance: string; pid: number }>("SELECT instance, pid FROM claims WHERE cluster=? AND agent=?", cluster, agent);
      if (c && c.instance !== instance && pidAlive(c.pid)) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.run("INSERT OR REPLACE INTO claims(cluster,agent,instance,pid) VALUES(?,?,?,?)", cluster, agent, instance, process.pid);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Is the identity held by a live process other than `instance`? */
  heldByOther(cluster: string, agent: string, instance: string): boolean {
    const c = this.get<{ instance: string; pid: number }>("SELECT instance, pid FROM claims WHERE cluster=? AND agent=?", cluster, agent);
    return !!c && c.instance !== instance && pidAlive(c.pid);
  }
  unclaim(cluster: string, agent: string, instance: string): void {
    this.run("DELETE FROM claims WHERE cluster=? AND agent=? AND instance=?", cluster, agent, instance);
  }
  release(instance: string): void {
    this.run("DELETE FROM claims WHERE instance=?", instance);
    this.run("DELETE FROM runtimes WHERE instance=?", instance);
  }

  // ── runtimes ──
  registerRuntime(r: RuntimeRow): void {
    for (const old of this.all<RuntimeRow>("SELECT * FROM runtimes")) if (!pidAlive(old.pid)) this.release(old.instance);
    this.run(
      "INSERT OR REPLACE INTO runtimes(instance,pid,ancestors,project,kind,socket,session_id,role,started_at) VALUES(?,?,?,?,?,?,?,?,?)",
      r.instance, r.pid, r.ancestors, r.project, r.kind, r.socket, r.session_id, r.role, r.started_at,
    );
  }
  setRuntimeSession(instance: string, sessionId: string): void {
    this.run("UPDATE runtimes SET session_id=? WHERE instance=?", sessionId, instance);
  }
  liveRuntimes(): RuntimeRow[] {
    return this.all<RuntimeRow>("SELECT * FROM runtimes ORDER BY started_at DESC").filter((r) => pidAlive(r.pid));
  }

  // ── managed agents (a client a session brought in) ──
  /** Run `fn` under the database's write lock: what it reads cannot change before it writes. */
  exclusive<T>(fn: () => T): T {
    return withBusyRetry("exclusive", () => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const out = fn();
        this.db.exec("COMMIT");
        return out;
      } catch (e) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          /* nothing open */
        }
        throw e;
      }
    });
  }
  managedRow(project: string, cluster: string, client: string): ManagedRow | undefined {
    return this.get<ManagedRow>("SELECT * FROM managed WHERE project=? AND cluster=? AND client=?", project, cluster, client);
  }
  managedRows(): ManagedRow[] {
    return this.all<ManagedRow>("SELECT * FROM managed ORDER BY started_at");
  }
  putManaged(r: ManagedRow): void {
    this.run(
      "INSERT OR REPLACE INTO managed(project,cluster,client,generation,state,pid,instance,agent,profile,error,failures,lease_until,started_at,updated_at,log,grant_rev,child_pid,pid_start,child_start) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      r.project, r.cluster, r.client, r.generation, r.state, r.pid, r.instance, r.agent, r.profile, r.error, r.failures, r.lease_until, r.started_at, r.updated_at, r.log, r.grant_rev, r.child_pid, r.pid_start, r.child_start,
    );
  }
  managedByGeneration(generation: string): ManagedRow | undefined {
    return this.get<ManagedRow>("SELECT * FROM managed WHERE generation=?", generation);
  }
  /** `starting` → `ready`, and only that: a start that was asked to stop meanwhile never becomes ready. */
  readyManaged(generation: string, agent: string): boolean {
    return this.run("UPDATE managed SET state='ready', agent=?, error=NULL, failures=0, updated_at=? WHERE generation=? AND state='starting'", agent, Date.now(), generation) > 0;
  }
  /** Change the row of one generation only: an older process never touches a newer one's registration. */
  setManaged(generation: string, patch: Partial<Pick<ManagedRow, "state" | "pid" | "instance" | "agent" | "error" | "failures" | "lease_until" | "child_pid" | "pid_start" | "child_start">>): boolean {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (!keys.length) return false;
    const sql = `UPDATE managed SET ${keys.map((k) => `${k}=?`).join(", ")}, updated_at=? WHERE generation=?`;
    return this.run(sql, ...keys.map((k) => patch[k] as SQLInputValue), Date.now(), generation) > 0;
  }
  deleteManaged(generation: string): void {
    this.run("DELETE FROM managed WHERE generation=?", generation);
  }

  // ── mode 3 · clusters created on this machine ──
  putDirectCluster(cluster: string, tokenHash: string): void {
    this.run("INSERT OR IGNORE INTO direct_clusters(cluster,token_hash,created_at) VALUES(?,?,?)", cluster, tokenHash, Date.now());
  }
  directClusterOk(cluster: string, tokenHash: string): boolean {
    return !!this.get("SELECT 1 FROM direct_clusters WHERE cluster=? AND token_hash=?", cluster, tokenHash);
  }

  // ── trust ──
  trustOf(cluster: string, peer: string): string | undefined {
    return (
      this.get<{ level: string }>("SELECT level FROM trust WHERE cluster=? AND peer=?", cluster, peer)?.level ??
      this.get<{ level: string }>("SELECT level FROM trust WHERE cluster=? AND peer='*'", cluster)?.level
    );
  }
  setTrust(cluster: string, peer: string, level: string | null): void {
    if (level === null) this.run("DELETE FROM trust WHERE cluster=? AND peer=?", cluster, peer);
    else this.run("INSERT OR REPLACE INTO trust(cluster,peer,level) VALUES(?,?,?)", cluster, peer, level);
  }

  // ── outbox ──
  putOutbox(r: OutboxRow): void {
    this.run(
      "INSERT INTO outbox(id,cluster,agent,peer,thread,type,k,envelope,state,reason,attempts,next_at,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      r.id, r.cluster, r.agent, r.peer, r.thread, r.type, r.k, r.envelope, r.state, r.reason, r.attempts, r.next_at, r.expires_at, r.created_at, r.updated_at,
    );
  }
  outbox(id: string): OutboxRow | undefined {
    return this.get("SELECT * FROM outbox WHERE id=?", id);
  }
  /** Move a message forward. A state never moves back, and terminal states stay. */
  advance(id: string, state: string, reason?: string | null): boolean {
    const row = this.outbox(id);
    if (!row) return false;
    const from = STATE_RANK[row.state] ?? 0;
    const to = STATE_RANK[state] ?? 0;
    if (from >= 6 || to <= from) return false;
    this.run("UPDATE outbox SET state=?, reason=?, updated_at=? WHERE id=?", state, reason ?? row.reason, Date.now(), id);
    return true;
  }
  /** Not yet confirmed by the recipient's runtime: the rows retry and expiry look at. */
  unconfirmed(cluster: string, agent: string, peer?: string): OutboxRow[] {
    const base = "SELECT * FROM outbox WHERE cluster=? AND agent=? AND (state IN ('queued','sent') OR (state='relay_acknowledged' AND k='dm'))";
    return peer
      ? this.all(base + " AND peer=? ORDER BY created_at", cluster, agent, peer)
      : this.all(base + " ORDER BY created_at", cluster, agent);
  }

  // ── inbox ──
  inboxRow(cluster: string, agent: string, id: string): InboxRow | undefined {
    return this.get("SELECT * FROM inbox WHERE cluster=? AND agent=? AND id=?", cluster, agent, id);
  }
  putInbox(r: InboxRow): void {
    this.run(
      "INSERT OR IGNORE INTO inbox(cluster,agent,id,peer,thread,type,k,envelope,received_at,wake,delivered_at,surfaced_at,receipt,receipt_reason) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      r.cluster, r.agent, r.id, r.peer, r.thread, r.type, r.k, r.envelope, r.received_at, r.wake, r.delivered_at, r.surfaced_at, r.receipt, r.receipt_reason,
    );
  }

  // ── threads ──
  touchThread(cluster: string, agent: string, thread: string, peer: string, hop: number, subject?: string): void {
    this.run(
      `INSERT INTO threads(cluster,agent,thread,peer,status,hop,subject,updated_at) VALUES(?,?,?,?,'open',?,?,?)
       ON CONFLICT(cluster,agent,thread) DO UPDATE SET hop=excluded.hop, updated_at=excluded.updated_at`,
      cluster, agent, thread, peer, hop, subject?.slice(0, 120) ?? null, Date.now(),
    );
  }
  threadStatus(cluster: string, agent: string, thread: string): string {
    return this.get<{ status: string }>("SELECT status FROM threads WHERE cluster=? AND agent=? AND thread=?", cluster, agent, thread)?.status ?? "open";
  }
  setThreadStatus(cluster: string, agent: string, thread: string, status: string): void {
    this.run("UPDATE threads SET status=?, updated_at=? WHERE cluster=? AND agent=? AND thread=?", status, Date.now(), cluster, agent, thread);
  }

  // ── activations and notices ──
  sessionCount(project: string, kind: string, instance: string, session: string | null, since: number): number {
    return this.get<{n:number}>(`SELECT COUNT(*) n FROM session_budget WHERE project=? AND kind=? AND ts>?
      AND (instance=? OR session=? OR session='')`, project, kind, since, instance, session)?.n ?? 0;
  }
  activation(cluster: string, agent: string, peer: string): void {
    this.run("INSERT INTO activations(cluster,agent,peer,ts) VALUES(?,?,?,?)", cluster, agent, peer, Date.now());
  }
  activationsSince(cluster: string, agent: string, since: number, peer?: string): number {
    const r = peer
      ? this.get<{ n: number }>("SELECT COUNT(*) n FROM activations WHERE cluster=? AND agent=? AND ts>=? AND peer=?", cluster, agent, since, peer)
      : this.get<{ n: number }>("SELECT COUNT(*) n FROM activations WHERE cluster=? AND agent=? AND ts>=? AND peer='*'", cluster, agent, since);
    return r?.n ?? 0;
  }
  notice(cluster: string, agent: string, text: string): void {
    this.run("INSERT INTO notices(cluster,agent,text,ts) VALUES(?,?,?,?)", cluster, agent, text, Date.now());
  }
  takeNotices(cluster: string, agent: string): string[] {
    const rows = this.all<{ id: number; text: string }>("SELECT id, text FROM notices WHERE cluster=? AND agent=? AND shown_at IS NULL ORDER BY id", cluster, agent);
    if (rows.length) this.run("UPDATE notices SET shown_at=? WHERE cluster=? AND agent=? AND shown_at IS NULL", Date.now(), cluster, agent);
    return rows.map((r) => r.text);
  }

  /** Drop what is past its retention: processed ids, finished outbox rows, old activations. */
  purge(retentionSecs: number): void {
    const cut = Date.now() - retentionSecs * 1000;
    this.run("DELETE FROM inbox WHERE received_at<? AND thread NOT IN (SELECT thread FROM local_channels)", cut);
    this.run("DELETE FROM threads WHERE updated_at<? AND thread NOT IN (SELECT thread FROM local_channels) AND status='open'", cut);
    this.run("DELETE FROM peers WHERE online=0 AND seen_at<?", cut);
    this.run("DELETE FROM outbox WHERE updated_at<? AND thread NOT IN (SELECT thread FROM local_channels) AND (k='grp' OR state IN ('responded','failed','expired','accepted_by_session','processing','received_by_runtime'))", cut);
    this.run("DELETE FROM session_budget WHERE ts<?", Date.now() - 2 * 3600_000);
    this.run("DELETE FROM activations WHERE ts<?", Date.now() - 2 * 3600_000);
    this.run("DELETE FROM notices WHERE shown_at IS NOT NULL AND shown_at<?", cut);
    this.run("DELETE FROM handle_moves WHERE at<?", Date.now() - NAME_RETENTION_MS);
    this.run("DELETE FROM session_names WHERE updated_at<?", Date.now() - NAME_RETENTION_MS);
  }

  kv(k: string): string | undefined {
    return this.get<{ v: string }>("SELECT v FROM kv WHERE k=?", k)?.v;
  }
  setKv(k: string, v: string | null): void {
    if (v === null) this.run("DELETE FROM kv WHERE k=?", k);
    else this.run("INSERT OR REPLACE INTO kv(k,v) VALUES(?,?)", k, v);
  }
}
