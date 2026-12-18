/**
 * Bring Codex into a team (AC-49): a session asks for a managed Codex for its own project, joined
 * to the same team, and gets its handle once it can really answer.
 *
 * Rules that hold here:
 * - Bound to the caller: the project is the calling runtime's own (canonical, re-checked before the
 *   start), the team is one the caller is in. No path, executable, sandbox or launch argument comes
 *   from a tool call; a model id is the only choice, and the managed process checks it against the
 *   account's own list.
 * - One managed Codex per project and team, claimed in the store under its write lock: the first
 *   caller starts it, every other caller (any process) waits for the same one. A cap on how many
 *   run at once for this user, and a growing pause after a failed start.
 * - The team's secret never goes in an argument, a result or a log: an open team of this computer
 *   is joined by its name, any other team with the invite on the child's standard input.
 * - The child gets a short, named environment: nothing of this session's host, no provider keys.
 * - Success is the managed process's own report (team link, sign-in, model and thread confirmed),
 *   never the mere start of a process. A failure is a fixed code turned into plain words here.
 * - Using the one already there and starting one are different claims: a start always carries the
 *   person's grant and its revision, checked again under the lock; with no grant, an agent that is
 *   gone is reported as gone and nothing is started.
 * - A process is stopped through its own control socket, after its identity (runtime instance and
 *   process id together) is confirmed; a number read from an old row is never signalled.
 * - A stop is first written to the registration (`stopping`): the agent obeys it at its next check
 *   even if it could not be reached, and the registration stays until its processes are confirmed
 *   gone. Until then no second one is started. A stop that could not be confirmed is said so.
 * - Dismissing stops the process and keeps the membership: it is not leaving the team.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, openSync, renameSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { shortHash, subDir } from "../paths.js";
import { RuntimeError, type Runtime } from "../runtime/runtime.js";
import { call } from "../runtime/control.js";
import { pidAlive, sameProc, type ManagedRow, type Store } from "../store/db.js";
import { LinkError, canonicalDir, grantFor, lockedLinks, maxAgents, sameFolder, under, type FolderId, type Link } from "../runtime/links.js";
import { resolveCodexBin } from "./codex-queue.js";
import { MANAGED_KIND, groupAlive } from "./codex.js";

/** The clients a session can bring in by itself. */
export const BRINGABLE = ["codex"] as const;
const CLIENT = "codex";

/** What the brought Codex may do: read and advise, or also change files inside the project. */
export type BringProfile = "advise" | "edit";

/** The person's grant for one start: what the Codex may do, and the revision of the grant it was read from. */
export interface BringGrant {
  profile: BringProfile;
  rev: string;
  /** The project folder as it was when the grant was read or the person was asked: its path and its identity on disk. */
  folder: FolderId;
}

/** What a brought Codex may do, as the session is told: writing and network are confined; reading is not. */
const MAY = {
  advise: "advise: it cannot change any file and has no network access. It can read any file this computer user can read, not only this project.",
  edit: "advise and change files inside this project only, with no network access. It can read any file this computer user can read, not only this project.",
};

/** A model id as it may go in an argument. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

/** Timings. Changed only by tests. */
export const bringLimits = {
  /** How long a caller waits for the agent to be ready. */
  waitMs: 45_000,
  /** How long a start is taken as alive before its process has reported. */
  leaseMs: 60_000,
  /** The pause after the first, second, … failed start in a row. */
  backoffMs: [10_000, 30_000, 120_000, 300_000],
  /** Without a message for this long, a brought agent stops by itself. */
  idleMs: 30 * 60_000,
  /** How often a brought agent checks that its registration and the person's grant still stand. */
  checkMs: 10_000,
  /** How long a brought agent gives its Codex to end before forcing it. */
  stopMs: 3000,
  /** How long a brought agent waits for its MeshKore server to report that it runs. */
  mcpReadyMs: 30_000,
  /** How long a caller waits for a stop to be confirmed. */
  stopWaitMs: 12_000,
};
const LOG_MAX_BYTES = 1024 * 1024;

export interface BringOptions {
  cluster?: string;
  model?: string;
  /** Present: this call may start an agent, under this grant. Absent: it may only use the one already there. */
  grant?: BringGrant;
}

/** The command that runs this program: the same node and entry file as this process. */
let command: string[] | null = null;
/** Test hook: the command that stands for `meshkore`. */
export function setBringCommand(c: string[] | null): void {
  command = c;
}
const self = (): string[] => command ?? [process.execPath, process.argv[1] as string];

/** The variables a managed process is started with. Everything else of this process's environment stays here. */
const PASSED = [
  "MESHKORE_TURN_MAX_MIN",
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP",
  "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
  "SystemRoot", "SystemDrive", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "ComSpec",
  "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
  "CODEX_HOME", "MESHKORE_HOME", "MESHKORE_SECRETS", "MESHKORE_LOG", "MESHKORE_DAEMON", "MESHKORE_DEBUG",
] as const;

export function managedEnv(relay?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASSED) if (process.env[k] !== undefined) env[k] = process.env[k];
  if (relay) env.MESHKORE_RELAY = relay;
  // Nobody is at its screen: it never opens a dialog.
  env.MESHKORE_DIALOGS = "off";
  return env;
}

/** Proof that the row's process is the managed agent it names: its own runtime row, same instance and process id. */
function liveRuntime(store: Store, row: ManagedRow): { socket: string } | undefined {
  if (!row.instance || !row.pid || !pidAlive(row.pid)) return undefined;
  return store.liveRuntimes().find((r) => r.instance === row.instance && r.pid === row.pid && r.kind === MANAGED_KIND && r.role === "launcher" && r.project === row.project);
}

/** A row that still stands for a running or starting agent. */
function standing(store: Store, row: ManagedRow): boolean {
  if (row.state === "ready") return !!liveRuntime(store, row);
  if (row.state === "starting") return row.pid ? pidAlive(row.pid) && Date.now() < row.lease_until + bringLimits.waitMs : Date.now() < row.lease_until;
  return false;
}

/**
 * Whether any process recorded under a registration is still there: the managed process (its pid
 * and start time), or the Codex it owns (the leader by pid and start time; or, the leader gone,
 * any process left in its group, whose number cannot be given to another while they live). May
 * ask the system about a process: never called inside a store transaction. Age decides nothing.
 */
function processesLeft(row: ManagedRow): boolean {
  if (sameProc(row.pid, row.pid_start)) return true;
  if (!groupAlive(row.child_pid)) return false;
  return !pidAlive(row.child_pid) || sameProc(row.child_pid, row.child_start);
}

/** A failure code in plain words for the agent to pass on: what happened, and what the person does once. */
function explain(code: string | null, log: string | null): string {
  const what: Record<string, string> = {
    LOGIN_REQUIRED: "Codex is not signed in on this computer. Ask the person to run `codex login` once, then bring it in again.",
    AUTH_UNKNOWN: "Codex could not confirm that it is signed in (its account service did not answer). Ask the person to check `codex login status`, then try again.",
    MODEL_UNAVAILABLE: "That model is not one this Codex account offers. Bring it in without `model` to use the account's default.",
    POLICY_UNSUPPORTED: "This Codex did not confirm the restricted profile a brought agent must run under (sandbox, no approvals, no other MCP servers), so it was not started. Ask the person to update Codex.",
    FEATURES_UNKNOWN: "This Codex could not say which of its features are on, or did not confirm that the ones a brought agent runs without are off, so it was not started. Ask the person to update Codex.",
    TEAM_MISMATCH: "The team this session is in could not be entered by the new process as the same team, so it was not started.",
    TEAM_UNAVAILABLE: "The new process could not connect to this team.",
    APP_SERVER_FAILED: "Codex did not start. Ask the person whether Codex is installed and up to date.",
    THREAD_FAILED: "Codex started but could not open a conversation.",
    PROJECT_GONE: "This project's folder could not be resolved, or is no longer the folder it was when this was allowed (moved, replaced or redirected), so nothing was started.",
    GRANT_CHANGED: "What the person allows for this folder changed before Codex was ready, so it was not started. Bring it in again: the current setting then applies.",
    STARTUP_TIMEOUT: "Codex did not become ready in time and was stopped.",
    LAUNCH_DIED: "The process that starts Codex stopped before Codex was ready.",
  };
  return `${what[code ?? ""] ?? "Codex could not be brought in."}${log ? ` Details are in this computer's MeshKore state directory: ${log}.` : ""} Do not open or drive the Codex application yourself.`;
}

interface Claim {
  row: ManagedRow;
  /** This caller registered the start and spawns the process; otherwise it waits for another caller's. */
  owner: boolean;
  bin?: string;
}

const STILL_STOPPING = "The Codex this project brought in is still stopping. A new one is started only once it is gone: try again in a few seconds.";

/**
 * Decide who starts the one agent of this project and team. Without a grant the claim is to use
 * the one already there: if there is none, AGENT_GONE and nothing else.
 *
 * Everything that asks something outside the store (the system about a process, the executable on
 * disk, the limit, the log folder) is resolved first. Then, for a start: the grants lock, the grant
 * and the folder read again under it, and inside it one short store transaction that only reads
 * and writes rows. Always in that order.
 */
function claim(rt: Runtime, project: string, cluster: string, grant: BringGrant | undefined): Claim {
  const store = rt.store;
  for (let round = 0; round < 8; round++) {
    // A picture of every registration, and what the system says of their processes, taken before
    // the transaction; inside it, only rows are read, and a picture that no longer matches is retaken.
    const snap = store.managedRows();
    const key = (r: ManagedRow): string => [r.project, r.cluster, r.client, r.generation, r.state, r.pid, r.instance ?? ""].join("\n");
    const stands = new Map(snap.map((r) => [key(r), standing(store, r)]));
    const seen = snap.find((r) => r.project === project && r.cluster === cluster && r.client === CLIENT);
    // A registration that no longer stands (stopping, or its process gone) whose processes are not all proven gone: its place is held.
    const held = !!seen && seen.state !== "failed" && !stands.get(key(seen)) && processesLeft(seen);
    const bin = grant ? resolveCodexBin(process.env, { notUnder: project }) : null;
    const cap = maxAgents();
    const log = grant ? join(subDir("logs"), `codex-${shortHash(project + "\n" + cluster, 16)}.log`) : null;
    const rows = (): Claim | "again" | "held" =>
      store.exclusive(() => {
        const now = Date.now();
        const all = store.managedRows();
        // Not the rows that were looked at: look again, outside the transaction.
        if (all.length !== snap.length || all.some((r) => !stands.has(key(r)))) return "again";
        const old = all.find((r) => r.project === project && r.cluster === cluster && r.client === CLIENT);
        if (old && stands.get(key(old))) return { row: old, owner: false };
        if (old && held) {
          if (old.state !== "stopping") store.setManaged(old.generation, { state: "stopping" });
          return "held";
        }
        if (!grant || !bin || !log) throw new RuntimeError("AGENT_GONE", "The Codex this project brought in is no longer running.");
        if (old?.state === "failed") {
          const pause = bringLimits.backoffMs[Math.min(old.failures, bringLimits.backoffMs.length) - 1] ?? 0;
          const left = old.updated_at + pause - now;
          if (left > 0)
            throw new RuntimeError("BRING_BACKOFF", `The last attempt to bring Codex in failed, and the next one waits ${Math.ceil(left / 1000)} s. ${explain(old.error, old.log)}`);
        }
        // Starting and ready agents count; one that is stopping does not.
        const running = all.filter((r) => !(r.project === project && r.cluster === cluster) && stands.get(key(r))).length;
        if (running >= cap)
          throw new RuntimeError(
            "BRING_LIMIT",
            `${running} brought agents are already running on this computer, and the limit is ${cap}. Dismiss one that is no longer needed (cluster action dismiss, from its own project), or the person can raise the limit: meshkore link --max-agents <n>.`,
          );
        if (!bin.path)
          throw new RuntimeError(
            "NO_CODEX",
            `Codex is not installed on this computer, or was not found (${bin.via}). Ask the person to install Codex and sign in to it (codex login), then try again. Do not open or drive any application to work around this.`,
          );
        const row: ManagedRow = {
          project, cluster, client: CLIENT, generation: randomBytes(8).toString("hex"), state: "starting", pid: 0, instance: null, agent: null, profile: grant.profile,
          error: null, failures: old?.state === "failed" ? old.failures : 0, lease_until: now + bringLimits.leaseMs, started_at: now, updated_at: now,
          log, grant_rev: grant.rev, child_pid: 0, pid_start: "", child_start: "",
        };
        store.putManaged(row);
        return { row, owner: true, bin: bin.path };
      });
    const out = !grant
      ? rows()
      : lockedLinks(() => {
          // The grant and the folder as they are now, under the lock that serializes every change of a grant: those this start was authorized on, or nothing starts.
          const current = grantFor(project);
          if (current.rev !== grant.rev || current.link?.bring === "no" || (grant.profile === "edit" && current.link?.bring !== "edit"))
            throw new RuntimeError("GRANT_CHANGED", explain("GRANT_CHANGED", null));
          if (grant.folder.path !== project || !sameFolder(grant.folder)) throw new RuntimeError("PROJECT_GONE", explain("PROJECT_GONE", null));
          return rows();
        });
    if (out === "held") throw new RuntimeError("STILL_STOPPING", STILL_STOPPING);
    if (out !== "again") return out;
  }
  throw new RuntimeError("BRING_BUSY", "Brought agents on this computer are starting and stopping right now. Nothing was started; try again in a few seconds.");
}

/** Start the managed process for a registered start. The invite, when one is needed, goes on its standard input only. */
function start(rt: Runtime, row: ManagedRow, bin: string, model: string | undefined, folder: FolderId): ChildProcess {
  const adm = rt.admission(row.cluster);
  const cmd = self();
  const args = [
    ...cmd.slice(1), "managed-codex", "--generation", row.generation, "--project", row.project, "--cluster", adm.cluster, "--transport", adm.transport,
    "--codex-bin", bin, "--idle-ms", String(bringLimits.idleMs), "--check-ms", String(bringLimits.checkMs), "--stop-ms", String(bringLimits.stopMs),
    "--mcp-ready-ms", String(bringLimits.mcpReadyMs), "--folder-id", `${folder.dev}:${folder.ino}`,
  ];
  if (adm.team) args.push("--team", adm.team);
  if (model) args.push("--model", model);
  // One earlier log is kept: the file does not grow without bound.
  try {
    if (statSync(row.log as string).size > LOG_MAX_BYTES) renameSync(row.log as string, row.log + ".1");
  } catch {
    /* first start */
  }
  const fd = openSync(row.log as string, "a", 0o600);
  try {
    const child = spawn(cmd[0] as string, args, { cwd: row.project, env: managedEnv(adm.relay), detached: true, windowsHide: true, stdio: [adm.invite ? "pipe" : "ignore", fd, fd] });
    child.on("error", () => undefined);
    if (adm.invite) {
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(adm.invite + "\n");
    }
    child.unref();
    return child;
  } finally {
    closeSync(fd);
  }
}

/**
 * Bring Codex into this session's team: wait for the one already there or starting, else start it,
 * and return once it reports ready and is in the roster. Refusals are plain words for the agent.
 */
export async function bringCodex(rt: Runtime, o: BringOptions = {}): Promise<Record<string, unknown>> {
  if (o.model !== undefined && !MODEL.test(o.model)) throw new RuntimeError("BAD_MODEL", "model is a Codex model id (letters, digits, '.', '-', '_', ':', '/')");
  // Refuses with NO_CLUSTER / AMBIGUOUS_CLUSTER before anything starts.
  const cluster = rt.admission(o.cluster).cluster;
  // The caller's own project, as it is now: a folder that moved or became a link elsewhere starts nothing.
  // (As the system spells it: a session opened through another spelling of the path is the same project.)
  const project = canonicalDir(rt.project);
  if (!project) throw new RuntimeError("PROJECT_GONE", explain("PROJECT_GONE", null));
  const store = rt.store;
  let c: Claim;
  try {
    c = claim(rt, project, cluster, o.grant);
  } catch (e) {
    // The grants lock is held by a change in progress: nothing is decided beside it.
    if (e instanceof LinkError) throw new RuntimeError("LINKS_BUSY", `${e.message} Nothing was started.`);
    throw e;
  }
  let child: ChildProcess | null = null;
  if (c.owner) {
    try {
      child = start(rt, c.row, c.bin as string, o.model, (o.grant as BringGrant).folder);
      if (!child.pid) throw new Error("no process");
      store.setManaged(c.row.generation, { pid: child.pid });
    } catch {
      store.setManaged(c.row.generation, { state: "failed", error: "LAUNCH_DIED", failures: c.row.failures + 1 });
      throw new RuntimeError("BRING_FAILED", explain("LAUNCH_DIED", c.row.log));
    }
  }
  const generation = c.row.generation;
  const end = Date.now() + bringLimits.waitMs;
  for (;;) {
    const row = store.managedRow(project, cluster, CLIENT);
    if (!row || row.generation !== generation) throw new RuntimeError("BRING_FAILED", "Codex was stopped while it was starting (dismissed, or its folder was unlinked). Nothing is running. Bring it in again if it is still wanted.");
    if (row.state === "stopping") throw new RuntimeError("BRING_FAILED", "Codex was stopped while this session waited for it (dismissed, or its folder was unlinked). Bring it in again if it is still wanted.");
    if (row.state === "failed") throw new RuntimeError("BRING_FAILED", explain(row.error, row.log));
    if (row.state === "ready" && row.agent && liveRuntime(store, row) && rt.peersOf(cluster).some((p) => p.agent === row.agent)) {
      return {
        peer: row.agent,
        client: "codex",
        cluster,
        project,
        may: row.profile === "edit" ? MAY.edit : MAY.advise,
        ...(c.owner ? { started: true } : { reused: true, note: "Codex was already in this team for this project: the same peer is used, no second one was started." }),
        next: `Ask it with the send tool (action direct, to "${row.agent}"); its answer arrives with a later tool result or in the inbox. It approves nothing and declines what would need an approval. Stop it with cluster action dismiss when it is no longer needed; it also stops by itself when idle.`,
      };
    }
    const died = row.state === "starting" && row.pid > 0 && !pidAlive(row.pid);
    if (died || Date.now() > end) {
      const code = died ? "LAUNCH_DIED" : "STARTUP_TIMEOUT";
      if (row.state !== "starting") throw new RuntimeError("BRING_FAILED", `Codex reports ready but is not visible in this session's roster yet. Check cluster members in a moment.`);
      // A caller that only waited for another caller's start changes nothing: the one that started it ends it.
      if (!c.owner && !died) throw new RuntimeError("BRING_FAILED", explain(code, row.log));
      // The start is over: marked first (it can no longer become ready), then ended through this
      // caller's own handle on it, and only when its processes are proven gone is it written as failed.
      store.setManaged(generation, { state: "stopping" });
      if (!died && child) child.kill("SIGTERM");
      const until = Date.now() + bringLimits.stopWaitMs;
      let last = row;
      for (;;) {
        last = store.managedByGeneration(generation) ?? last;
        if (!processesLeft(last)) break;
        if (Date.now() > until)
          throw new RuntimeError("BRING_FAILED", `${explain(code, row.log)} Its processes could not be confirmed stopped: until they are, no new one is started. Check cluster status in a moment, and tell the person if it is still listed.`);
        await new Promise((r) => setTimeout(r, 100));
      }
      store.exclusive(() => {
        const now = store.managedRow(project, cluster, CLIENT);
        if (!now || now.generation === generation) store.putManaged({ ...last, state: "failed", error: code, failures: row.failures + 1, updated_at: Date.now() });
      });
      throw new RuntimeError("BRING_FAILED", explain(code, row.log));
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Whether this project already has a brought Codex, running or starting, in the team: asking again starts nothing. */
export function broughtStanding(rt: Runtime, cluster?: string): boolean {
  const row = rt.store.managedRow(canonicalDir(rt.project) ?? rt.project, rt.admission(cluster).cluster, CLIENT);
  return !!row && standing(rt.store, row);
}

type Stop = "stopped" | "gone" | "unconfirmed";

/**
 * Stop a managed agent. The stop is written to its registration first, so it holds even if the
 * agent cannot be reached (it reads it at its next check); then it is asked on its control socket;
 * then this waits until its processes are proven gone. `gone`: nothing was running.
 */
async function stopRow(store: Store, row: ManagedRow): Promise<Stop> {
  const live = liveRuntime(store, row);
  if (!live && !processesLeft(row)) {
    // Nothing of this registration is running: it goes, and no process is touched.
    store.deleteManaged(row.generation);
    return "gone";
  }
  store.setManaged(row.generation, { state: "stopping" });
  if (live?.socket) {
    try {
      await call(live.socket, "/stop", {}, 5000);
    } catch {
      /* it reads the registration at its next check */
    }
  }
  const end = Date.now() + bringLimits.stopWaitMs;
  for (let last = row; ; ) {
    const now = store.managedByGeneration(row.generation);
    if (!now) return "stopped";
    last = now;
    if (!processesLeft(last)) {
      store.deleteManaged(row.generation);
      return "stopped";
    }
    if (Date.now() > end) return "unconfirmed";
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Stop the Codex this project brought into a team. Its membership stays: dismissing is not leaving. */
export async function dismissCodex(rt: Runtime, o: { cluster?: string; handle?: string } = {}): Promise<Record<string, unknown>> {
  const cluster = rt.admission(o.cluster).cluster;
  const row = rt.store.managedRow(canonicalDir(rt.project) ?? rt.project, cluster, CLIENT);
  if (row && row.state === "stopping" && processesLeft(row)) throw new RuntimeError("STILL_STOPPING", STILL_STOPPING);
  if (!row || !standing(rt.store, row))
    throw new RuntimeError("NOT_BROUGHT", "No Codex brought in by this project is running in this team. A peer the person opened is theirs to close.");
  if (o.handle && row.agent && o.handle.toLowerCase() !== row.agent)
    throw new RuntimeError("NOT_BROUGHT", `"${o.handle.slice(0, 63)}" was not brought in by this project; the one that was is ${row.agent}. Only that one can be dismissed from here.`);
  if (row.state === "starting") throw new RuntimeError("STILL_STARTING", "Codex is still starting. Dismiss it once it is ready, in a few seconds.");
  if ((await stopRow(rt.store, row)) === "unconfirmed")
    throw new RuntimeError(
      "STOP_UNCONFIRMED",
      `${row.agent ?? "The brought Codex"} was told to stop but did not confirm that it has. It is marked to stop and obeys that at its next check; until it is gone, no new one is started. Check cluster status in a moment, and tell the person if it is still listed.`,
    );
  return { dismissed: row.agent ?? "codex", cluster, note: "It has stopped and left the roster. It stays a member of the team: bringing it in again is the same peer." };
}

/**
 * Stop every brought agent whose project is inside `folder` (the folder was unlinked). Returns the
 * projects whose agent stopped, and those whose agent did not confirm it.
 */
export async function stopManagedUnder(store: Store, folder: Link): Promise<{ stopped: string[]; failed: string[] }> {
  const out = { stopped: [] as string[], failed: [] as string[] };
  for (const row of store.managedRows()) {
    // By what the folders are on disk, and by the path that was linked (a folder that is gone).
    if (!under(folder, row.project)) continue;
    const r = await stopRow(store, row);
    if (r === "stopped") out.stopped.push(row.project);
    else if (r === "unconfirmed") out.failed.push(row.project);
  }
  return out;
}

/** The brought agents registered on this computer (status). */
export function managedList(store: Store): Record<string, unknown>[] {
  return store.managedRows().filter((r) => standing(store, r) || r.state === "stopping").map((r) => ({ client: r.client, project: r.project, cluster: r.cluster, state: r.state, ...(r.agent ? { peer: r.agent } : {}), may: r.profile === "edit" ? "advise and edit files in its project" : "advise, no file changes" }));
}
