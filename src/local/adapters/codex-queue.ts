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
 * The thread id comes from the client (`_meta.threadId` of each tool call,
 * measured on 0.154; `CODEX_THREAD_ID` in the environment if a client sets
 * it), else from the agent (`thread` in `cluster` create/join or `status`
 * set), else from what an earlier process of this membership stored.
 */

import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join, sep } from "node:path";
import { under } from "../runtime/links.js";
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
  return count > 1
    ? `MeshKore: ${count} new messages from ${who}. Read them with the MeshKore inbox tool and answer with send (action reply).`
    : `MeshKore: new message from ${who}. Read it with the MeshKore inbox tool and answer with send (action reply).`;
}

/** Where the Codex desktop app keeps its own binary, per platform. Only locations that were observed. */
export const CODEX_APP_BINARIES: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"],
};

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
function ancestorCodex(): string | null {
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
      resolve({ ok, why, out: out.trim().split("\n")[0]?.slice(0, 200) ?? "" });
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
  /** What each membership has stored, so the row is written only when it changes. */
  private stored = new Map<string, string>();
  private timeoutMs: number;

  constructor(private rt: Runtime, o: { timeoutMs?: number } = {}) {
    this.timeoutMs = o.timeoutMs ?? 20_000;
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
  }

  /** The `_meta` of a tool call: a Codex client names its thread there. */
  observe(meta: unknown): void {
    const id = threadFromMeta(meta);
    if (id) this.setThread(id, "client");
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
    if (!id) return;
    for (const m of this.rt.members.values()) {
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
    return `queue (codex queue · thread ${this.thread.slice(0, 8)}, ${KNOWN[this.source ?? "stored"]} · binary from ${bin.via})${failed}`;
  }

  async deliver(batch: WakeBatch): Promise<boolean> {
    const thread = this.thread;
    const bin = this.binary().path;
    const notice = queueNotice(batch.items.map((i) => i.peer), batch.items.length);
    if (!thread || !bin || !notice) return false;
    this.persist();
    const r = await run(bin, ["queue", "--thread", thread, "--message", notice], this.timeoutMs);
    if (r.ok) {
      this.lastError = null;
      this.lastOutput = r.out;
      return true;
    }
    this.lastError = r.why;
    log("warn", "codex queue did not take the notice; the message waits for the next turn", { why: r.why });
    return false;
  }
}
