/**
 * Bring Codex into a team where the person sees it: in the Codex desktop application (AC-50).
 *
 * Rules that hold here:
 * - Nothing is started behind the person. A Codex conversation of this project that is already
 *   in the team is used as it is. Otherwise the application is handed a link that opens a new
 *   conversation in this project with its first message written and NOT sent: the person presses
 *   Enter there, once. That is their consent, given where the work will be seen.
 * - The written message is one fixed sentence: no team name, no path, nothing a session chose.
 *   Which team is meant is kept in this user's own store: bring records a pending join for the
 *   project (the team's id and where it lives, for a quarter of an hour), and a Codex session in
 *   that same project that asks to join with no name and no invite joins that team. An open team
 *   of this computer is entered directly; a cloud or protected team still goes through the
 *   invite dialog, which the person answers. No invite or other secret is in a link or a record.
 * - The Codex that is "already here" is established on this computer, never from what a peer
 *   says: a peer whose identity is the one this user's store holds for a Codex membership in
 *   exactly this project folder. A project with the same name elsewhere is another project.
 * - A conversation is opened again only under its binding: the same identity, the same folder.
 * - The link is opened in the background; nothing in the application is clicked or typed.
 * - A folder the person linked with "agents may not bring Codex in" opens nothing, and neither
 *   does a setting that cannot be read.
 * - The application is not asked again and again: a link is reserved in the store, in one
 *   transaction, before it is opened. One per project in a while, whatever the team, and a small
 *   number of new conversations an hour for this user; a call in between only waits.
 * - The model is the person's choice in Codex: the link carries none.
 */

import { RuntimeError, type Runtime } from "../runtime/runtime.js";
import { UNREADABLE, canonicalDir, grantFor } from "../runtime/links.js";
import { canOpenLinks, installedApp, newThreadLink, openInBackground, threadLink } from "./codex-app.js";
import { appThreadKey, readAppThread } from "./codex-queue.js";
import { findOpenTeam } from "../runtime/open-teams.js";
import { parseInvite, type Transport } from "../protocol/invite.js";
import type { Store } from "../store/db.js";
import { createConversation } from "./codex-create.js";
import { peerTitle } from "../runtime/policy.js";

/** Timings. Changed only by tests. */
export const visibleLimits = {
  /** How long a caller waits for the new conversation to appear in the team. */
  waitMs: 45_000,
  /** How long a caller waits for a conversation that was in the team to come back once it is opened again. */
  reopenWaitMs: 15_000,
  /** No second link for the same project within this time. */
  againMs: 120_000,
  /** New conversations this user's sessions may open in an hour, all projects together. */
  perHour: 6,
  /** How long a caller waits for a conversation made here (nobody has to press anything) to join the team. */
  startedWaitMs: 60_000,
  /** How long a pending join stands. */
  pendingMs: 15 * 60_000,
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The first message of the new conversation. Fixed: nothing in it comes from a session, a team or a path. */
export const JOIN_PROMPT = "Join this project's MeshKore team and wait for requests from your teammates.";

const pendingKey = (project: string): string => `codex-pending-join|${project}`;
const ASKED = "codex-app-links";

/** The team a Codex session of a project was asked into: recorded by bring, read once by that session's join. */
export interface PendingJoin {
  cluster: string;
  transport: Transport;
  /** The name of the open team of this computer, when it is one. */
  team?: string;
  /**
   * The team's invite, for a team that is not an open team of this computer. Written only where the person linked the
   * folder and let agents bring Codex in; kept in this user's own store (which already holds it), never in a link or a message.
   */
  invite?: string;
  relay?: string;
  expires: number;
}

/**
 * The pending join for `project` (as the system spells it), removed as it is read; null when
 * there is none, it has expired, or it is not whole. One transaction: two sessions cannot both take it.
 */
export function takePendingJoin(store: Store, project: string): PendingJoin | null {
  const dir = canonicalDir(project);
  if (!dir) return null;
  return store.exclusive(() => {
    const raw = store.kv(pendingKey(dir));
    if (raw === undefined) return null;
    store.setKv(pendingKey(dir), null);
    try {
      const j = JSON.parse(raw) as Partial<PendingJoin>;
      const ok = typeof j.cluster === "string" && (j.transport === "direct" || j.transport === "daemon" || j.transport === "relay") && typeof j.expires === "number" && j.expires > Date.now() && (j.team === undefined || typeof j.team === "string") && (j.invite === undefined || typeof j.invite === "string") && (j.relay === undefined || typeof j.relay === "string");
      return ok ? (j as PendingJoin) : null;
    } catch {
      return null;
    }
  });
}

/** The open team of this computer a pending join names, if it still is that team; else null. */
export function pendingOpenTeam(p: PendingJoin): { team: string; mode: "direct" | "daemon" } | null {
  if (!p.team || p.transport === "relay") return null;
  try {
    const open = findOpenTeam(p.transport, p.team);
    return open && parseInvite(open).cluster === p.cluster ? { team: p.team, mode: p.transport } : null;
  } catch {
    return null;
  }
}

/**
 * Take the right to hand the application one link for `project`, or refuse. Decided and written
 * in one transaction, before anything is opened: calls that arrive together get one link between
 * them, whatever team each names. `fresh` (a new conversation) also counts against this user's hour.
 */
function reserve(store: Store, project: string, fresh: boolean): boolean {
  return store.exclusive(() => {
    const now = Date.now();
    let all: Record<string, number> = {};
    let hour: number[] = [];
    try {
      const j = JSON.parse(store.kv(ASKED) ?? "{}") as { last?: Record<string, number>; fresh?: number[] };
      for (const [k, v] of Object.entries(j.last ?? {})) if (typeof v === "number" && now - v < visibleLimits.againMs) all[k] = v;
      hour = (j.fresh ?? []).filter((t) => typeof t === "number" && now - t < 3_600_000);
    } catch {
      all = {};
      hour = [];
    }
    if (all[project] !== undefined || (fresh && hour.length >= visibleLimits.perHour)) return false;
    all[project] = now;
    if (fresh) hour.push(now);
    store.setKv(ASKED, JSON.stringify({ last: all, fresh: hour }));
    return true;
  });
}

interface Seen {
  agent: string;
  /** Hosted by the desktop application, as far as this computer knows. */
  inApp: boolean;
}

/**
 * Codex sessions of exactly this project folder that are in the team now and are not brought
 * (windowless) agents. Established from this user's store: the peer's identity is the one stored
 * for a Codex membership whose project is this folder. What the peer says of itself decides nothing.
 */
function present(rt: Runtime, cluster: string, project: string): Seen[] {
  const out: Seen[] = [];
  for (const p of rt.peersOf(cluster) as { agent: string; kind: string; did: string | null; secure: boolean }[]) {
    if (p.kind !== "codex" || !p.secure || !p.did) continue;
    const row = rt.store.membership(cluster, p.agent);
    if (!row || row.kind !== "codex" || row.did !== p.did || canonicalDir(row.project) !== project) continue;
    const bound = readAppThread(rt.store.kv(appThreadKey(cluster, p.agent)));
    out.push({ agent: p.agent, inApp: !!bound && bound.did === row.did && bound.project === project });
  }
  return out;
}

async function awaited(rt: Runtime, cluster: string, project: string, ms: number, want?: string): Promise<Seen | null> {
  const end = Date.now() + ms;
  for (;;) {
    const now = present(rt, cluster, project);
    const hit = want ? now.find((p) => p.agent === want) : now[0];
    if (hit) return hit;
    if (Date.now() >= end) return null;
    await sleep(Math.min(250, Math.max(10, ms / 20)));
  }
}

const found = (p: Seen, how: string, model?: string): Record<string, unknown> => ({
  peer: p.agent,
  started: false,
  visible: true,
  note:
    `${how} ${p.inApp ? "It is the conversation in the Codex application: the person sees it there and can write in it." : "It is the person's own Codex session for this project."} ` +
    `Ask it with send.${model ? " The model is the one chosen in that conversation." : ""}`,
});

/** `cluster bring` (client codex), where the person sees it. */
export async function bringVisible(rt: Runtime, o: { cluster?: string; model?: string } = {}): Promise<Record<string, unknown>> {
  // Refuses with NO_CLUSTER / AMBIGUOUS_CLUSTER before anything is opened.
  const adm = rt.admission(o.cluster);
  const cluster = adm.cluster;
  const project = canonicalDir(rt.project);
  if (!project) throw new RuntimeError("PROJECT_GONE", "This project's folder could not be resolved, so nothing was opened.");
  const here = present(rt, cluster, project)[0];
  if (here) return found(here, "Codex is already in this team for this project: nothing was started.", o.model);

  const { link, rev, why } = grantFor(rt.project);
  if (rev === UNREADABLE)
    throw new RuntimeError("LINKS_UNAVAILABLE", `What the person allows in this folder cannot be established on this computer, so nothing was opened. ${why ?? ""} Tell the person.`);
  if (link?.bring === "no")
    throw new RuntimeError("NOT_ALLOWED", `The person linked this folder (${link.path}) without letting agents bring Codex in. Nothing was opened. Tell the person; they can change it with /meshkore:link.`);

  const say = adm.team ? `"join the MeshKore team ${adm.team}"` : "to join this project's MeshKore team (the invite is entered in the dialog that opens)";
  const app = canOpenLinks() ? installedApp() : null;
  if (!app)
    throw new RuntimeError(
      "NO_CODEX_APP",
      `The Codex application was not found on this computer (it is opened from here on macOS only, for now), so nothing was opened. Ask the person to open Codex in this project and tell it ${say}. ` +
        "A Codex with no window is never started. Do not open or drive any application.",
    );

  // The team is named in this user's store, not in the link: the Codex session of this project that asks to join gets it.
  // It is recorded only by the call that opens the conversation: a call that opens nothing changes no team already waiting.
  const pending: PendingJoin = { cluster, transport: adm.transport, ...(adm.team ? { team: adm.team } : {}), expires: Date.now() + visibleLimits.pendingMs };

  // A conversation of this project that was in the team from the application, and is not there now: the application
  // opens it again. Only under its binding: a Codex membership of this folder, held by the identity that recorded it.
  const past = rt.store
    .memberships()
    .filter((m) => m.cluster === cluster && m.kind === "codex" && canonicalDir(m.project) === project)
    .map((m) => ({ row: m, bound: readAppThread(rt.store.kv(appThreadKey(cluster, m.agent))) }))
    .filter((m) => m.bound && m.bound.did === m.row.did && m.bound.project === project)
    .sort((a, b) => (b.row.used_at ?? b.row.created_at) - (a.row.used_at ?? a.row.created_at))[0];
  let asked = false;
  if (past?.bound && reserve(rt.store, project, false)) {
    asked = true;
    const url = threadLink("thread", past.bound.thread);
    if (url && (await openInBackground(url, app))) {
      const back = await awaited(rt, cluster, project, visibleLimits.reopenWaitMs, past.row.agent);
      if (back) return found({ ...back, inApp: true }, "The Codex application opened this project's conversation again and it is back in the team: nothing new was started.", o.model);
    }
    // It did not come back: it is not asked for again. The next request opens a new conversation.
    rt.store.setKv(appThreadKey(cluster, past.row.agent), null);
  }

  const waiting = (opened: boolean): Record<string, unknown> => ({
    opened,
    visible: true,
    waiting_for_person: true,
    note:
      (opened
        ? "A new conversation was opened in the Codex application for this project, with its first message written and not sent. The person presses Enter there once; Codex then joins this team by itself"
        : asked
          ? "The Codex application was asked to open this project's earlier conversation again, and it is not back in the team yet; no new conversation is opened right now"
          : "The Codex application was asked for this project a moment ago (or this user's sessions have opened as many conversations as they may in an hour): nothing more is opened now. If a conversation is waiting there, the person presses Enter in it once") +
      (adm.team ? "" : " (for this team the person also enters the invite in the dialog that opens)") +
      ". Codex is not in the team yet: this is not a failure. Tell the person, go on with what you can, and look at cluster members later (roster changes are attached to tool results); " +
      `do not call bring again before ${Math.round(visibleLimits.againMs / 60_000) || 1} minutes have passed, and do not open or drive the application.` +
      (o.model ? " The model cannot be set from here: the person picks it in Codex." : ""),
  });
  let opened = false;
  // The person linked this folder and let agents bring Codex in: the conversation is made for them, named, with the
  // model asked for, and starts by itself. Nothing to press and nothing to answer; they see it in the application.
  const standing = link?.bring === "advise" || link?.bring === "edit";
  if (!asked && standing && reserve(rt.store, project, true)) {
    const mine = rt.members.get(cluster);
    const state = rt.getState();
    const name = "[Claude] " + peerTitle({ handle: mine?.agent ?? "", name: rt.sessionName ?? undefined, role: state.role, type: "x" }).replace(/^\[Remote\] /, "").replace(/ — [a-z_]+$/, "");
    rt.store.setKv(pendingKey(project), JSON.stringify({ ...pending, ...(adm.invite ? { invite: adm.invite, ...(adm.relay ? { relay: adm.relay } : {}) } : {}) }));
    const made = await createConversation(app, { cwd: project, model: o.model, name, context: "A teammate's session of this project opened this conversation through MeshKore, so the person can see the work here. Join the team with the MeshKore cluster tool (action join, no name and no invite), then wait for requests.", first: JOIN_PROMPT });
    const url = made ? threadLink("thread", made.thread) : null;
    if (made && url && (await openInBackground(url, app))) {
      if (made.activate && !(await made.activate())) return { opened: true, visible: true, waiting_for_person: true, note: "The conversation opened but could not be notified. Ask the person to join the team in that Codex conversation." };
      const came = await awaited(rt, cluster, project, visibleLimits.startedWaitMs);
      const model = made.model ? ` It runs ${made.model}${o.model && made.model !== o.model ? ` (the model asked for, ${o.model}, is not one this Codex has: its default was used)` : ""}.` : "";
      if (came)
        return { peer: came.agent, started: true, visible: true, conversation: name, ...(made.model ? { model: made.model } : {}), note: `A conversation named "${name}" was opened in the Codex application and Codex joined this team from it: the person sees it there and can write in it.${model} Ask it with send.` };
      return { opened: true, visible: true, conversation: name, ...(made.model ? { model: made.model } : {}), note: `A conversation named "${name}" was opened in the Codex application and started by itself; Codex has not joined the team yet.${model} This is not a failure: nobody has to press anything. Look at cluster members in a moment (roster changes are attached to tool results) and then ask it with send; do not call bring again before ${Math.round(visibleLimits.againMs / 60_000) || 1} minutes have passed.` };
    }
    // It could not be made: the conversation the person confirms with Enter is opened instead (the turn is already taken).
    rt.store.setKv(pendingKey(project), JSON.stringify(pending));
    const fallback = newThreadLink(project, JOIN_PROMPT);
    if (!fallback || !(await openInBackground(fallback, app)))
      throw new RuntimeError("APP_NOT_REACHED", `The Codex application did not take the request, so nothing was opened. Ask the person to open Codex in this project and tell it ${say}. Do not open or drive any application.`);
    opened = true;
  } else if (!asked && reserve(rt.store, project, true)) {
    rt.store.setKv(pendingKey(project), JSON.stringify(pending));
    const url = newThreadLink(project, JOIN_PROMPT);
    if (!url || !(await openInBackground(url, app)))
      throw new RuntimeError("APP_NOT_REACHED", `The Codex application did not take the request, so nothing was opened. Ask the person to open Codex in this project and tell it ${say}. Do not open or drive any application.`);
    opened = true;
  }
  const came = await awaited(rt, cluster, project, asked ? 0 : visibleLimits.waitMs);
  if (!came) return waiting(opened);
  return {
    peer: came.agent,
    started: true,
    visible: true,
    note: `Codex joined this team from its application, where the person sees the conversation and can write in it. Ask it with send.${o.model ? " The model cannot be set from here: the person picks it in Codex." : ""}`,
  };
}
