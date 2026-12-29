/** Read and retire registrations from earlier releases. No worker can be started. */
import { RuntimeError, type Runtime } from "../runtime/runtime.js";
import { call } from "../runtime/control.js";
import { pidAlive, sameProc, type ManagedRow, type Store } from "../store/db.js";
import { canonicalDir, under, type Link } from "../runtime/links.js";
import { MANAGED_KIND, groupAlive } from "./codex.js";

export const BRINGABLE = ["codex"] as const;
const CLIENT = "codex";
const bringLimits = { waitMs: 45000, stopWaitMs: 12000 };
const STILL_STOPPING = "The previous Codex worker is stopping.";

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
