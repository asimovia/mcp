/**
 * Codex wake without the launcher: `codex queue --thread <id> --message <text>`.
 *
 * A Codex session opened the normal way (desktop app, IDE, plain `codex`) runs
 * this server but no app-server of ours. Codex keeps a queue of messages per
 * thread in its home; a live session holding the thread starts a turn with a
 * queued message by itself, also when it is idle (measured on codex-cli 0.154).
 *
 * What is queued is one fixed line naming the peer's validated handle. The
 * peer's text never goes through it: it stays in the inbox and reaches the
 * model in the usual frame, which marks it as a teammate's untrusted text.
 *
 * A session hosted by the desktop application: the application runs the conversation in a server
 * of its own, and a conversation it has not loaded leaves a queued message waiting for ever. So
 * when the notice was queued and the session does not take it within a short wait, the
 * application is asked to load the conversation, through its own links, in the background:
 * first the one that loads it without showing it, then the one that opens it. Rules:
 * - Only for a session whose Codex binary is the desktop application's own (seen in this
 *   process's ancestors). Never for a Codex in a terminal.
 * - Only with a thread id the client itself attached to a tool call of this session
 *   (`_meta.threadId`), which is a UUID. Never one an agent passed, one inherited from the
 *   environment, or one stored earlier; never anything from a peer.
 * - At most one link of each kind per notice, and one notice at a time. Once the application has
 *   answered only to the second kind, later notices use that one alone. When it answers to
 *   neither, no link is opened for a growing time.
 * - macOS only for now: on other systems the notice is queued and no link is opened.
 *
 * The thread id comes from the client (`_meta.threadId` of each tool call,
 * measured on 0.154; `CODEX_THREAD_ID` in the environment if a client sets
 * it), else from the agent (`thread` in `cluster` create/join or `status`
 * set), else from what an earlier process of this membership stored.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import { under } from "../runtime/links.js";
import { CODEX_APP_BINARIES, canOpenLinks, hostApp, openInBackground, threadLink } from "./codex-app.js";
import { appThreadKey } from "../store/db.js";
import { canonicalDir } from "../runtime/links.js";
import { log } from "../log.js";
import { NAME, ancestors, type Runtime, type WakeBatch, type Waker } from "../runtime/runtime.js";

/** A Codex thread id is a UUID. Nothing else is ever passed to the binary as one. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function parseThreadId(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const id = v.toLowerCase();
  return THREAD_ID.test(id) ? id : null;
}

/** The thread id a Codex client attaches to a tool call (`_meta`), or null. */
export function threadFromMeta(meta: unknown): string | null {
  if (!meta || typeof meta !== "object") return null;
  const m = meta as Record<string, unknown>;
  const turn = m["x-codex-turn-metadata"];
  return parseThreadId(m.threadId) ?? (turn && typeof turn === "object" ? parseThreadId((turn as Record<string, unknown>).thread_id) : null);
}

/**
 * The one line queued for the session. Fixed text; the only variable parts are
 * peer handles (checked against the handle shape) and a count.
 */
export function queueNotice(peers: string[], count: number): string | null {
  const names = [...new Set(peers)].filter((p) => NAME.test(p));
  if (!names.length) return null;
  const who = names.slice(0, 3).join(", ") + (names.length > 3 ? ` and ${names.length - 3} more` : "");
  const label = count > 1
    ? `MeshKore: ${count} new messages from ${who}.`
    : `MeshKore: new message from ${who}.`;
  return label + " Check MeshKore inbox (action messages, unread_only true). Reply once per pending request with send (action reply). If already handled, do nothing.";
}

export { CODEX_APP_BINARIES };

const runnable = (p: string): boolean => {
  try {
    accessSync(p, constants.X_OK);
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

function onPath(name: string, env: NodeJS.ProcessEnv, skip?: (dir: string) => boolean): string | null {
  const names = process.platform === "win32" && !/\.exe$/i.test(name) ? [`${name}.exe`] : [name];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir || skip?.(dir)) continue;
    for (const n of names) if (runnable(join(dir, n))) return join(dir, n);
  }
  return null;
}

/** The Codex binary this server descends from, when it does: the same version and home as the session. */
export function ancestorCodex(): string | null {
  if (process.platform !== "darwin" && process.platform !== "linux") return null;
  for (const pid of ancestors(process.pid, 6)) {
    let exe = "";
    try {
      exe = process.platform === "linux" ? readlinkSync(`/proc/${pid}/exe`) : (spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
    } catch {
      continue;
    }
    if (isAbsolute(exe) && basename(exe) === "codex" && runnable(exe)) return exe;
  }
  return null;
}

export interface CodexBin {
  path: string | null;
  /** How it was found, or why it was not. */
  via: string;
}

/**
 * In order: `MESHKORE_CODEX_BIN` (it decides alone when set), the Codex binary
 * among this process's ancestors, `codex` on PATH, the desktop app's own copy.
 */
export function resolveCodexBin(env: NodeJS.ProcessEnv = process.env, o: { notUnder?: string } = {}): CodexBin {
  // `notUnder` (a process started with nobody watching): the binary is an absolute path that is not
  // inside that folder, and PATH entries that are relative or inside it are not searched. A project
  // cannot put its own `codex` in front.
  const real = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  // Neither the path as written nor what it resolves to, and by what the folders are on disk: another
  // spelling of the project's path (letter case, a link) is still the project.
  const inside = (p: string): boolean => !!o.notUnder && (under(o.notUnder, p) || under(o.notUnder, real(p)));
  const skip = o.notUnder ? (dir: string): boolean => !isAbsolute(dir) || inside(dir) : undefined;
  const ok = (p: string | null): string | null => (p && (!o.notUnder || (isAbsolute(p) && !inside(p))) ? p : null);
  const forced = env.MESHKORE_CODEX_BIN;
  if (forced) {
    const found = ok(forced.includes("/") || forced.includes(sep) ? (runnable(forced) ? forced : null) : onPath(forced, env, skip));
    return found ? { path: found, via: "MESHKORE_CODEX_BIN" } : { path: null, via: "MESHKORE_CODEX_BIN does not name an executable file" };
  }
  const parent = ok(ancestorCodex());
  if (parent) return { path: parent, via: "the Codex process that started this server" };
  const path = ok(onPath("codex", env, skip));
  if (path) return { path, via: "PATH" };
  for (const app of CODEX_APP_BINARIES[process.platform] ?? []) if (runnable(app) && ok(app)) return { path: app, via: "the Codex app" };
  return { path: null, via: "no codex binary found (looked at the process that started this server, PATH and the Codex app)" };
}

/** Run the binary with an argument array: no shell, no stdin, a deadline. */
function run(bin: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; why: string; out: string }> {
  return new Promise((resolve) => {
    let done = false;
    let err = "";
    let out = "";
    const end = (ok: boolean, why: string): void => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve({ ok, why, out: args.includes("--help") ? out : out.trim().split("\n")[0]?.slice(0, 200) ?? "" });
    };
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      end(false, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    child.stdout?.on("data", (d: Buffer) => {
      if (out.length < 2000) out += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      if (err.length < 2000) err += d.toString("utf8");
    });
    child.on("error", (e) => end(false, (e as NodeJS.ErrnoException).code ?? e.message));
    child.on("close", (code) => end(code === 0, code === 0 ? "" : `exit ${code ?? "by signal"}${err.trim() ? `: ${err.trim().split("\n")[0]?.slice(0, 160)}` : ""}`));
  });
}

type Source = "client" | "agent" | "stored";
const RANK: Record<Source, number> = { stored: 0, agent: 1, client: 2 };
const KNOWN: Record<Source, string> = {
  client: "given by the Codex client",
  agent: "passed by the agent",
  stored: "stored by an earlier process of this membership; confirmed at the first tool call",
};

/** Timings of the links to the application. Changed only by tests. */
export const appWake = {
  /**
   * How long the session is given to take a queued notice before the application is asked, and
   * between the two links. Measured on the desktop application: a loaded conversation starts
   * the turn within 1 to 3 s of the queue command and of the link, and one that is not loaded
   * starts none at all; the rest is the model's time to make its first tool call.
   */
  waitMs: 6000,
  /** The pause, after the first, second, … notice in a row that no link got taken. */
  backoffMs: [60_000, 300_000, 1_800_000],
};

export { appThreadKey };

/** A conversation in the application, bound to the membership that holds it: its identity and its project, as the system spells it. */
export interface AppThread {
  thread: string;
  did: string;
  project: string;
}

/** The binding stored for a handle, if it is whole. */
export function readAppThread(raw: string | undefined): AppThread | null {
  if (!raw) return null;
  try {
    const j = JSON.parse(raw) as Partial<AppThread>;
    const thread = parseThreadId(j.thread);
    return thread && typeof j.did === "string" && j.did && typeof j.project === "string" && isAbsolute(j.project) ? { thread, did: j.did, project: j.project } : null;
  } catch {
    return null;
  }
}

/** The executables of this process's ancestors, nearest first (macOS; elsewhere none). */
export function ancestorExes(): string[] {
  if (process.platform !== "darwin") return [];
  const out: string[] = [];
  for (const pid of ancestors(process.pid, 12)) {
    const exe = (spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).stdout || "").trim();
    if (exe) out.push(exe);
  }
  return out;
}

export class CodexQueueWaker implements Waker {
  name = "codex queue";
  announces = true;
  thread: string | null = null;
  source: Source | null = null;
  /** Why the last queue command failed, until one succeeds. */
  lastError: string | null = null;
  /** First line the binary printed for the last notice it took. */
  lastOutput = "";
  private bin: CodexBin | null = null;
  private binAt = 0;
  private resumeSupported?: boolean;
  /** What each membership has stored, so the row is written only when it changes. */
  private stored = new Map<string, string>();
  private timeoutMs: number;
  /** The thread id the client attached to a tool call of this session, and when it last did. */
  private metaThread: string | null = null;
  private metaAt = 0;
  /** Another thread this process heard from (see `observe`). */
  private other: string | null = null;
  /** The application that hosts this session (its bundle), or null: looked up once. */
  private host: string | null | undefined;
  private hostOf: () => string | null;
  /** The follow-up of the notice in hand; a new notice or a stop ends it. */
  private follow: { timer: NodeJS.Timeout | null } | null = null;
  /** Which link the application answered to last; notices in a row no link got taken; no link before this time. */
  private prefer: "wake" | "thread" = "wake";
  private misses = 0;
  private quietUntil = 0;
  /** Every link opened, for `status` and tests. */
  links: { kind: "wake" | "thread"; at: number }[] = [];

  constructor(private rt: Runtime, o: { timeoutMs?: number; host?: () => string | null } = {}) {
    this.timeoutMs = o.timeoutMs ?? 20_000;
    this.hostOf = o.host ?? ((): string | null => hostApp(ancestorExes()));
  }

  /** The desktop application that hosts this session, or null (a terminal Codex, another system). */
  app(): string | null {
    if (this.host === undefined) this.host = this.hostOf();
    return this.host;
  }

  /** At start: the client's environment if it carries the id, else what this membership stored. */
  load(): void {
    const env = parseThreadId(process.env.CODEX_THREAD_ID);
    // The environment may be inherited from another Codex process: enough to wake, not to take a session's name.
    if (env) return this.setThread(env, "client", false);
    let latest: { session_id: string; updated_at: number } | undefined;
    for (const m of this.rt.members.values()) {
      const row = this.rt.store.get<{ session_id: string; updated_at: number }>(
        "SELECT session_id, updated_at FROM sessions WHERE kind='codex-queue' AND cluster=? AND agent=? AND project=?",
        m.cluster, m.agent, this.rt.project,
      );
      if (row && (!latest || row.updated_at > latest.updated_at)) latest = row;
    }
    const id = parseThreadId(latest?.session_id);
    if (id) this.setThread(id, "stored");
    else this.persist();
  }

  /** The `_meta` of a tool call: a Codex client names its thread there. */
  observe(meta: unknown): void {
    const id = threadFromMeta(meta);
    if (!id) return;
    // One process serves one conversation and the sub-agents it spawns, and each names its own thread. The
    // conversation is the thread that called first: a later, different id is a sub-agent's, which cannot be
    // woken from outside. It is kept aside, and used only if the first one turns out not to take a notice.
    if (this.metaThread && this.metaThread !== id) {
      this.other = id;
      return;
    }
    this.metaAt = Date.now();
    this.metaThread = id;
    this.setThread(id, "client");
    this.persist();
  }

  /** A different id replaces the current one, unless it comes from a weaker source than the current. */
  setThread(id: string, source: Source, names = source !== "stored"): void {
    const valid = parseThreadId(id);
    if (!valid) return;
    if (this.thread && this.source && RANK[source] < RANK[this.source]) return;
    // Named by the client's call or by the agent: this thread's own name, if it has one, is taken back.
    if (names) this.rt.bindSession(valid);
    const changed = valid !== this.thread;
    this.thread = valid;
    this.source = source;
    if (changed) {
      this.rt.sessionId = valid;
      this.rt.store.setRuntimeSession(this.rt.instance, valid);
      this.lastError = null;
    }
    this.persist();
    if (changed) void this.rt.pumpWake();
  }

  /** Keep the id with each membership of this session, so the next process of the same thread has it. */
  persist(): void {
    const id = this.thread;
    const hosted = !!this.app();
    const project = canonicalDir(this.rt.project);
    for (const m of this.rt.members.values()) {
      // Hosted by the application, and named by the client itself: the conversation can be opened there again,
      // by this identity in this project only. A session that is not hosted by the application and holds the
      // handle removes what was recorded for it. (Hosted, and the client has not named the thread yet: left as it is.)
      const shown = !hosted ? "" : id && this.metaThread === id && project ? JSON.stringify({ thread: id, did: m.row.did, project } satisfies AppThread) : null;
      const mark = `app|${m.cluster}|${m.agent}`;
      if (shown !== null && this.stored.get(mark) !== shown) {
        const k = appThreadKey(m.cluster, m.agent);
        if (shown || this.rt.store.kv(k) !== undefined) this.rt.store.setKv(k, shown || null);
        this.stored.set(mark, shown);
      }
      if (!id) continue;
      const key = `${m.cluster}|${m.agent}`;
      if (this.stored.get(key) === id) continue;
      this.rt.store.run(
        "INSERT OR REPLACE INTO sessions(kind,cluster,agent,project,session_id,active_turn,instance,updated_at) VALUES('codex-queue',?,?,?,?,NULL,?,?)",
        m.cluster, m.agent, this.rt.project, id, this.rt.instance, Date.now(),
      );
      this.stored.set(key, id);
    }
  }

  /** Resolved once; when nothing was found, looked for again at most once a minute. */
  binary(): CodexBin {
    if (!this.bin || (!this.bin.path && Date.now() - this.binAt > 60_000)) {
      this.bin = resolveCodexBin();
      this.binAt = Date.now();
    }
    return this.bin;
  }

  ready(): boolean {
    return !!this.thread && !!this.binary().path;
  }

  describe(): string {
    const failed = this.lastError ? ` · the last queue command failed (${this.lastError}); that message waits for the next turn` : "";
    if (!this.thread) return "next turn (no Codex thread id yet: pass thread, the value of $CODEX_THREAD_ID, to cluster create/join or status set)";
    const bin = this.binary();
    if (!bin.path) return `next turn (${bin.via})`;
    const app = this.linkable(this.thread) ? " · in the Codex application: it is asked to load this conversation when a notice is not taken" : "";
    return `queue (codex queue · thread ${this.thread.slice(0, 8)}, ${KNOWN[this.source ?? "stored"]} · binary from ${bin.via})${app}${failed}`;
  }

  async deliver(batch: WakeBatch): Promise<boolean> {
    const thread = this.thread;
    const bin = this.binary().path;
    const notice = queueNotice(batch.items.map((i) => i.peer), batch.items.length);
    if (!thread || !bin || !notice) return false;
    this.persist();
    // Only the thread identified by this client may be resumed. Never steer or
    // submit twice: queue can succeed even when its resume attempt fails.
    const args = ["queue", "--thread", thread, "--message", notice];
    if (thread === this.metaThread) {
      if (this.resumeSupported === undefined) {
        const help = await run(bin, ["queue", "--help"], Math.min(2000, this.timeoutMs));
        this.resumeSupported = help.ok && /^\s*--resume(?:\s|$)/m.test(help.out);
      }
      if (this.thread !== thread || !batch.items.some(i => this.rt.store.inboxRow(i.cluster, i.agent, i.id)?.surfaced_at === null)) return false;
      if (this.resumeSupported) args.push("--resume");
    }
    const r = await run(bin, args, this.timeoutMs);
    if (r.ok) {
      this.lastError = null;
      this.lastOutput = r.out;
      this.followUp(thread, batch.items);
      return true;
    }
    // The thread taken for the conversation is one that can never take a notice (a sub-agent's, or archived),
    // and this process heard from another: that one is the conversation. Tried once.
    if (/sub-agent|is archived/i.test(r.why) && this.other && this.other !== thread) {
      const next = this.other;
      this.other = null;
      this.metaThread = next;
      this.setThread(next, "client");
      this.persist();
      log("info", "the recorded Codex thread cannot take notices; using the other thread of this process");
      return this.deliver(batch);
    }
    this.lastError = r.why;
    log("warn", "codex queue did not take the notice; the message waits for the next turn", { why: r.why });
    return false;
  }

  /** Whether the application may be asked to load `thread`: it hosts this session, and the client itself named that thread. */
  private linkable(thread: string): boolean {
    return canOpenLinks() && this.metaThread === thread && !!this.app();
  }

  /** The session took the notice: it made a tool call since, or one of the announced messages was read (or is gone). */
  private taken(since: number, items: WakeBatch["items"]): boolean {
    if (this.metaAt > since) return true;
    try {
      return items.some((i) => {
        const r = this.rt.store.inboxRow(i.cluster, i.agent, i.id);
        return !r || r.surfaced_at !== null;
      });
    } catch {
      return true; // the store is closed: this process is ending
    }
  }

  /** After a queued notice: wait, and ask the application to load the conversation if the session has not taken it. */
  private followUp(thread: string, items: WakeBatch["items"]): void {
    this.endFollowUp();
    const app = this.app();
    if (!app || !this.linkable(thread)) return;
    const since = Date.now();
    if (since < this.quietUntil) return;
    const kinds: ("wake" | "thread")[] = this.prefer === "thread" ? ["thread"] : ["wake", "thread"];
    const mine: { timer: NodeJS.Timeout | null } = { timer: null };
    this.follow = mine;
    let opened: "wake" | "thread" | null = null;
    const step = (): void => {
      mine.timer = setTimeout(() => {
        mine.timer = null;
        if (this.follow !== mine || this.thread !== thread) return;
        if (this.taken(since, items)) {
          // Taken after a link: that link is the one this application answers to.
          if (opened) this.prefer = opened;
          this.misses = 0;
          this.follow = null;
          return;
        }
        const kind = kinds.shift();
        const url = kind ? threadLink(kind, thread) : null;
        if (!kind || !url) {
          // Neither link got the notice taken: the application is left alone for a while.
          this.quietUntil = Date.now() + (appWake.backoffMs[Math.min(this.misses, appWake.backoffMs.length - 1)] as number);
          this.misses++;
          this.follow = null;
          log("warn", "the Codex application did not load the conversation; the notice stays queued", { links: opened ? "opened" : "none" });
          return;
        }
        opened = kind;
        this.links.push({ kind, at: Date.now() });
        void openInBackground(url, app).then(() => {
          if (this.follow === mine) step();
        });
      }, appWake.waitMs);
      mine.timer.unref?.();
    };
    step();
  }

  /** Nothing more is opened for the notice in hand. */
  endFollowUp(): void {
    if (this.follow?.timer) clearTimeout(this.follow.timer);
    this.follow = null;
  }
}
