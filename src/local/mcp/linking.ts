/**
 * Linked folders as the tools use them (AC-49): the guided first connection, the link the person
 * confirms, the automatic team of a linked project, and what a session may do about Codex.
 *
 * Every grant here is a local dialog answered by the person: never chat, never the agent, never a
 * tool argument. A dialog that cannot be shown, or that is closed, grants nothing; the result then
 * names the one line the person can run.
 */

import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { chooseLocal, confirmLocal } from "../cli/dialog.js";
import { RuntimeError, type Runtime } from "../runtime/runtime.js";
import { findOpenTeam, teamKey } from "../runtime/open-teams.js";
import { parseInvite } from "../protocol/invite.js";
import { stateDir, shortHash } from "../paths.js";
import {
  LinkError, UNREADABLE, declineLinks, folderId, grantFor, linkFolder, linkFor, linkOn, linkTarget, linkWithout, linksDecided, parentChoice, readLinks, unlinkFolder,
  type BringMode, type FolderId, type Link,
} from "../runtime/links.js";
import { bringVisible } from "../adapters/codex-visible.js";
import { bringCodex, broughtStanding, stopManagedUnder, type BringGrant } from "../adapters/codex-bring.js";

export const LINK_LINE =
  "The person can run this once per computer, in a terminal: `meshkore link <folder>` (Claude Code: /meshkore:link <folder>). Sessions under that folder then work together with no join step.";

const NOT_NOW = "Not now";
const THIS = "This project only";
const PARENT = "The folder that contains it";
const CANCEL = "Cancel";
const LINK_IT = "Link this folder";
const UNLINK_IT = "Remove the link";
const ASK = "Ask me each time";
const ADVISE = "Advise, no file changes";
const EDIT = "Advise and edit files";
/** What no level limits, said wherever the person consents. */
const READS = "In every case Codex has no network access, but it can read any file this computer user can read, not only this folder, and can tell its teammates in that team what it reads.";

const COVERS = "A link covers the folder and every folder under it, including ones added later.";
const CODEX_QUESTION =
  "What may a Codex that agents in that folder bring into their team do?\n\n" +
  "Advise, no file changes: Codex cannot change any file.\n" +
  "Advise and edit files: Codex may change files inside the project, and nowhere else.\n" +
  "Ask me each time: Codex cannot change any file.\n\n" +
  "Codex is brought in in its own application, where you see it and press Enter to start it. One with no window is never started.\n\n" +
  `${READS} It approves nothing for anyone.`;

const WORDS: Record<BringMode, string> = {
  no: "agents may not bring it in",
  ask: "a dialog asks the person each time (it then advises and changes no file)",
  advise: "agents may bring it in to advise, with no file changes",
  edit: "agents may bring it in to advise and edit files in the project",
};
export const describeLink = (l: Link): Record<string, unknown> => ({ folder: l.path, auto_join: l.autoJoin, codex: WORDS[l.bring] });

/** Sessions that left their team in this process: a linked project is not put back in it behind the person. */
// Operator-owned opt-in, independent of folder grants, project files and tool arguments.
export function directIDEs(rt: Runtime): boolean {
  if (rt.only || !["codex", "claude-code"].includes(rt.kind)) return false;
  const file = join(stateDir(), "local-ides.enabled");
  const st = lstatSync(file, {throwIfNoEntry:false});
  return !!st && st.isFile() && st.nlink === 1 && (!process.getuid || (st.uid === process.getuid() && !(st.mode & 0o077)))
    && readFileSync(file, "utf8").trim() === "codex+claude-code";
}

export async function connectIDEs(rt: Runtime) {
  const name = "meshkore-local-ides";
  const existing = findOpenTeam("direct", name);
  if (existing) rt.adopt(parseInvite(existing).cluster, "direct");
  let result;
  try {
    result = await rt.openTeam(name, undefined, "direct", true);
  } catch (e) {
    if (!(e instanceof RuntimeError && e.code === "NAME_TAKEN")) throw e;
    const invite = findOpenTeam("direct", name);
    if (invite) rt.adopt(parseInvite(invite).cluster, "direct");
    result = await rt.openTeam(name, rt.defaultAgentName() + "-" + shortHash(rt.project, 8), "direct", true);
  }
  rt.ideCluster = result.cluster;
  return result;
}

const left = new WeakSet<Runtime>();
export function leftTeam(rt: Runtime): void {
  left.add(rt);
}

/**
 * The links, for showing them. Read without waiting on anything; a setting that cannot be read is
 * said as such ("unknown"), and a session that never links or brings anything is not held up by it.
 * A managed agent is shown nothing of this: only its own project and team are its business.
 */
export function linkState(rt: Runtime): Record<string, unknown> {
  if (rt.only) return {};
  try {
    const all = readLinks().folders;
    const g = grantFor(rt.project);
    const l = g.link;
    return { linked_folders: all.map(describeLink), this_project: l ? { linked_by: l.path, auto_join: l.autoJoin, codex: WORDS[l.bring] } : g.why ? `nothing is allowed here: ${g.why}` : "not linked" };
  } catch {
    return { linked_folders: "unknown: the linked-folder setting cannot be read", this_project: "link state unknown (nothing is allowed on it until it can be read)" };
  }
}

/** A refusal of the grant store, as a tool refusal in its own words. */
function refusal(e: unknown, code = "LINKS_UNAVAILABLE"): never {
  if (e instanceof LinkError) throw new RuntimeError(code, e.message);
  throw e;
}

/**
 * The first connection of this user: at most two questions, asked once. Returns a line for the
 * tool result when something should be said (no dialog here), else undefined.
 */
export async function firstConnection(rt: Runtime): Promise<string | undefined> {
  if (linksDecided()) return undefined;
  try {
    return (await guided(rt)) === "unanswered" ? `No folder is linked on this computer and no dialog could ask. ${LINK_LINE}` : undefined;
  } catch (e) {
    // The folder changed under the question: nothing was granted, and the step the session asked for goes on.
    if (e instanceof LinkError) return e.message;
    throw e;
  }
}

/** The second question. Unanswered is no answer: the link is not stored, so an earlier choice (a "no" included) stays as it was. */
async function codexAnswer(): Promise<BringMode | null> {
  const a = await chooseLocal(CODEX_QUESTION, [ASK, ADVISE, EDIT]);
  return a === ADVISE ? "advise" : a === EDIT ? "edit" : a === ASK ? "ask" : null;
}

/** Both folders are captured (path and identity on disk) before the question; the grant is stored only on the one still unchanged. */
async function guided(rt: Runtime): Promise<Link | "declined" | "unanswered"> {
  let own: FolderId;
  try {
    own = linkTarget(rt.project);
  } catch {
    return "unanswered";
  }
  const parent = parentChoice(own.path);
  const where = await chooseLocal(
    `Which folder may MeshKore sessions work together in, with no join step?\n\nThis project: ${own.path}` + (parent ? `\nThe folder that contains it: ${parent.path}` : "") + `\n\n${COVERS}`,
    parent ? [NOT_NOW, PARENT, THIS] : [NOT_NOW, THIS],
  );
  if (where === null) return "unanswered";
  if (where === NOT_NOW) {
    declineLinks();
    return "declined";
  }
  const bring = await codexAnswer();
  return bring === null ? "unanswered" : linkFolder(where === PARENT && parent ? parent : own, bring);
}

/** `cluster link`: the person grants it in a dialog; this call alone grants nothing. With no folder named, the two guided questions. */
export async function linkByDialog(rt: Runtime, folder: string | undefined): Promise<Record<string, unknown>> {
  // A setting that cannot be read takes no change: said before the person is asked anything.
  try {
    readLinks();
  } catch (e) {
    refusal(e);
  }
  let link: Link | "declined" | "unanswered";
  if (!folder) {
    try {
      link = await guided(rt);
    } catch (e) {
      refusal(e, e instanceof LinkError && /changed while/.test(e.message) ? "FOLDER_CHANGED" : "LINKS_UNAVAILABLE");
    }
  }
  else {
    let target: FolderId;
    try {
      target = linkTarget(folder);
    } catch (e) {
      throw new RuntimeError("BAD_FOLDER", (e as LinkError).message);
    }
    const a = await chooseLocal(`Let MeshKore sessions in this folder work together with no join step?\n\n${target.path}\n\n${COVERS}`, [CANCEL, LINK_IT]);
    const bring = a === LINK_IT ? await codexAnswer() : null;
    link = a === null || (a === LINK_IT && bring === null) ? "unanswered" : a === LINK_IT ? stored(target, bring as BringMode) : "declined";
  }
  if (link === "unanswered") throw new RuntimeError("NO_DIALOG", `Linking is granted by the person in a local dialog, and none could be shown or it was closed. Nothing changed. ${LINK_LINE}`);
  if (link === "declined") return { linked: false, note: "The person chose not to link. Nothing changed." };
  return { linked: link.path, covers: "this folder and every folder under it, including ones added later", codex: WORDS[link.bring], ...linkState(rt) };
}

/** Store the grant on the folder the person was shown, if it is still that folder. */
function stored(target: FolderId, bring: BringMode): Link {
  try {
    return linkFolder(target, bring);
  } catch (e) {
    return refusal(e, e instanceof LinkError && /changed while/.test(e.message) ? "FOLDER_CHANGED" : "LINKS_UNAVAILABLE");
  }
}

/**
 * `cluster unlink`: removing a link changes what the person granted (the folder may fall back to a
 * wider link with more allowed, or to none), so the person confirms it in a dialog that says what
 * will be in force afterwards. No answer: nothing changes. The agents brought in under it stop.
 */
export async function unlinkByDialog(rt: Runtime, folder: string | undefined): Promise<Record<string, unknown>> {
  // The answer is about the whole picture the dialog showed (this link, and the wider one that
  // takes over). If any of the setting changed while it was open, the answer is thrown away and
  // the question is asked again on what is stored now.
  for (let round = 0; round < 3; round++) {
    let shown: ReturnType<typeof linkOn>;
    let after: Link | null = null;
    try {
      shown = linkOn(folder ?? rt.project);
      if (shown) after = linkWithout(shown.link.path, shown.link);
    } catch (e) {
      return refusal(e);
    }
    if (!shown) throw new RuntimeError("NOT_LINKED", "There is no link on that folder. Linked folders are listed by cluster status.");
    const link = shown.link;
    const a = await chooseLocal(
      `Remove this link?\n\n${link.path}\nNow: ${link.autoJoin ? "no join step" : "join by hand"}; Codex: ${WORDS[link.bring]}.\n\n` +
        (after
          ? `Afterwards this folder is covered by the link on ${after.path}: ${after.autoJoin ? "no join step" : "join by hand"}; Codex: ${WORDS[after.bring]}.`
          : "Afterwards no link covers this folder: sessions join by hand, and a dialog asks before Codex is started.") +
        "\nThe agents brought in under it are stopped.",
      [CANCEL, UNLINK_IT],
    );
    if (a === null) throw new RuntimeError("NO_DIALOG", "A link is removed by the person in a local dialog, and none could be shown or it was closed. Nothing changed. The person can run `meshkore unlink <folder>` in a terminal.");
    if (a !== UNLINK_IT) return { unlinked: false, note: "The person chose to keep the link. Nothing changed." };
    let gone: ReturnType<typeof unlinkFolder>;
    try {
      gone = unlinkFolder(link.path, shown.store);
    } catch (e) {
      return refusal(e);
    }
    if (gone === "changed") continue;
    if (!gone) throw new RuntimeError("NOT_LINKED", "That link is no longer there. Nothing was removed.");
    const stop = await stopManagedUnder(rt.store, gone);
    return {
      unlinked: gone.path,
      ...(stop.stopped.length ? { stopped_agents_of: stop.stopped } : {}),
      ...(stop.failed.length ? { not_confirmed_stopped: stop.failed, warning: "These brought agents did not confirm that they stopped. Each checks its grant by itself and stops within seconds; verify with cluster status, and tell the person if one is still listed." } : {}),
      ...linkState(rt),
    };
  }
  throw new RuntimeError("GRANT_CHANGED", "The linked folders kept changing while the question was open. Nothing was removed; ask again.");
}

/**
 * The name of a linked project's own team: the folder's name for reading, and a hash of the
 * project's canonical path, so two projects with the same folder name never share a team.
 */
export function projectTeam(project: string): { key: string; display: string } {
  let display = "project";
  try {
    display = teamKey(basename(project)).slice(0, 40);
  } catch {
    /* a folder name with no letter or digit */
  }
  // The folder as the system spells it: another spelling of the same path is the same team.
  return { key: `${display}-${shortHash(folderId(project)?.path ?? project, 16)}`, display };
}

/**
 * A session of a linked project that is in no team is placed in its project's own team on this
 * computer (direct mode). Outside a linked folder, or without `autoJoin`: nothing.
 */
export async function ensureTeam(rt: Runtime): Promise<string | undefined> {
  if (!left.has(rt) && !rt.ideCluster && directIDEs(rt)) {
    await connectIDEs(rt);
    return undefined;
  }
  if (rt.members.size || rt.only || left.has(rt) || !linkFor(rt.project)?.autoJoin) return undefined;
  const { key, display } = projectTeam(rt.project);
  const said = (agent: string): string => `This project is in a linked folder: this session is now in its project's team ("${display}", on this computer only) as ${agent}.`;
  // Another session of this project is already in its team: this one takes an identity of its own
  // there. Only that team, named by this computer's record of it (exact id, direct mode): no other
  // membership this project has stored (a cloud team another session joined) is ever entered here.
  const sibling = (): string | undefined => {
    let expected: { cluster: string; transport: string };
    try {
      expected = parseInvite(findOpenTeam("direct", key) ?? "");
    } catch {
      return undefined;
    }
    if (expected.transport !== "direct" || !rt.adopt(expected.cluster, "direct")) return undefined;
    const me = rt.members.get(expected.cluster)?.agent;
    return me ? said(me) : undefined;
  };
  const adopted = sibling();
  if (adopted) return adopted;
  try {
    const r = await rt.openTeam(key, undefined, "direct", true);
    await rt.connectionState(r.cluster);
    return said(r.agent);
  } catch (e) {
    // Two sessions of the project started together: the other one made the team first.
    const late = e instanceof RuntimeError && e.code === "NAME_TAKEN" ? sibling() : undefined;
    if (late) return late;
    throw e;
  }
}

/**
 * Whether this session may start a Codex with no window for `cluster` now, and what that Codex may
 * do. The person says yes to each such start in a local dialog that says it has no window,
 * whatever the linked folder's level; the level only bounds what the Codex may do ("edit": change
 * files inside the project; anything else: change none), and "no" refuses outright. No answer, or
 * no dialog on this machine: nothing starts.
 */
export async function bringGrant(rt: Runtime, cluster: string | undefined): Promise<BringGrant> {
  const adm = rt.admission(cluster);
  // The project as it is now, by path and by identity on disk: what the person is asked about is what is started in.
  const folder = folderId(rt.project);
  if (!folder) throw new RuntimeError("PROJECT_GONE", "This project's folder could not be resolved, so nothing was started.");
  // Read now, never from memory: a link removed a moment ago grants nothing.
  const { link, rev, why } = grantFor(rt.project);
  if (rev === UNREADABLE) throw new RuntimeError("LINKS_UNAVAILABLE", unreadable(why));
  if (link?.bring === "no")
    throw new RuntimeError("NOT_ALLOWED", `The person linked this folder (${link.path}) without letting agents bring Codex in. Nothing was started. Tell the person; they can change it with /meshkore:link.`);
  const local = adm.transport !== "relay";
  // The linked folder's level bounds what it may do; it never stands for the person's yes to this start.
  const profile = link?.bring === "edit" ? "edit" : "advise";
  try {
    await confirmLocal(
      `Let this session start a Codex with NO WINDOW for this project and bring it into its MeshKore team${local ? "" : " (a cloud team)"}?\n\n${folder.path}\n\n` +
        "It runs in the background: its conversation is not shown in the Codex application. " +
        (profile === "edit" ? "Codex may change files inside this folder, and nowhere else." : "Codex cannot change any file.") +
        ` ${READS} It approves nothing for anyone.`,
    );
  } catch {
    throw new RuntimeError(
      "NOT_CONFIRMED",
      "A Codex with no window is started only with the person's yes in a local dialog, for each start, and it was not given (closed, or no dialog on this machine). Nothing was started. Tell the person; do not start Codex another way. Without headless, bring opens Codex in its application instead.",
    );
  }
  // The answer holds for the grant and the folder as they were when the question was asked: the start is refused if either changed since.
  return { profile, rev, folder };
}

const unreadable = (why?: string): string =>
  `What the person allows in this folder cannot be established on this computer, so nothing was started. ${why ?? ""} Tell the person; do not start Codex another way.`;

/**
 * `cluster bring`. By default Codex is brought in where the person sees it (its application). A
 * Codex with no window is started only when the call asks for one (`headless`), under the rules
 * below. Using the one already there starts nothing, so nothing is asked; but that is a
 * claim to reuse only. If it is gone by the time the claim is made, the session goes back through
 * the person's grant before anything is started.
 */
/** Off in every shipped path; the tests of the windowless worker turn it on in their own process. */
export const windowless = { allowed: false };

export async function bringIn(rt: Runtime, o: { cluster?: string; model?: string; headless?: boolean }): Promise<Record<string, unknown>> {
  if (!o.headless) return bringVisible(rt, o);
  // No tool call starts an agent the person cannot see. The windowless worker stays behind this switch for its own tests.
  if (!windowless.allowed)
    throw new RuntimeError("NO_WINDOWLESS", "Codex is brought in only where the person sees it: its application. A Codex with no window is not started. Call bring without headless.");
  if (broughtStanding(rt, o.cluster)) {
    const { link, rev, why } = grantFor(rt.project);
    if (rev === UNREADABLE) throw new RuntimeError("LINKS_UNAVAILABLE", unreadable(why));
    if (link?.bring === "no") throw new RuntimeError("NOT_ALLOWED", `The person linked this folder (${link.path}) without letting agents bring Codex in. Tell the person; they can change it with /meshkore:link.`);
    try {
      return await bringCodex(rt, o);
    } catch (e) {
      if (!(e instanceof RuntimeError) || e.code !== "AGENT_GONE") throw e;
    }
  }
  return bringCodex(rt, { ...o, grant: await bringGrant(rt, o.cluster) });
}
