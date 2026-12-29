/**
 * A Codex conversation made for a team, in the Codex application (AC-51).
 *
 * Measured against the application: a conversation created by another server of the same Codex
 * (its own program, over stdio) with a model and a name, given one queued message, starts its
 * first turn about three seconds after the application is asked to open it, with nobody typing.
 * The person sees it in the application's list under the name it was given, and can write in it.
 *
 * Used only where the person linked the folder and let agents bring Codex in: the link is the
 * person's standing yes. The first message is one fixed sentence.
 */
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { AppServerClient } from "./codex.js";
import { CODEX_APP_BINARIES, appOf } from "./codex-app.js";

export interface NewConversation {
  cwd: string;
  /** A model id as Codex spells it; left out, the person's default. */
  model?: string;
  name: string;
  /** What the conversation is told before its first message (a developer note). */
  context: string;
  first: string;
}
export interface Created {
  activate?: () => Promise<boolean>;
  thread: string;
  model?: string;
}
export type Creator = (app: string, o: NewConversation) => Promise<Created | null>;

let hook: Creator | null = null;
/** Tests only. */
export function setCreator(h: Creator | null): void {
  hook = h;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A model id that may be passed on; anything else is dropped (the person's default is used). */
export const modelId = (m: string | undefined): string | undefined => (m && MODEL.test(m) ? m : undefined);

/** The Codex program inside `app`: the application's own, never one found on PATH. */
function programOf(app: string): string | null {
  for (const known of CODEX_APP_BINARIES[process.platform] ?? []) {
    if (appOf(known) !== app) continue;
    try {
      accessSync(known, constants.X_OK);
      return known;
    } catch {
      /* not this one */
    }
  }
  return null;
}

const within = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<never>((_r, reject) => setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms).unref())]);

function queue(bin: string, thread: string, text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(bin, ["queue", "--thread", thread, "--message", text], { stdio: "ignore", windowsHide: true });
    const t = setTimeout(() => (child.kill("SIGKILL"), resolve(false)), 15_000);
    child.on("error", () => (clearTimeout(t), resolve(false)));
    child.on("close", (code) => (clearTimeout(t), resolve(code === 0)));
  });
}

/**
 * Prepare the conversation. The caller activates it after opening the desktop link. Null when it could not be made (the caller
 * falls back to the link the person confirms with Enter). Nothing is opened here.
 */
export async function createConversation(app: string, o: NewConversation): Promise<Created | null> {
  if (hook) return hook(app, o);
  if (process.env.MESHKORE_APP_LINKS === "off") return null;
  const bin = programOf(app);
  if (!bin) return null;
  const server = spawn(bin, ["app-server", "--listen", "stdio://"], { cwd: o.cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  server.on("error", () => undefined);
  try {
    const client = await within(AppServerClient.overStdio(server), 15_000);
    const start = (model?: string): Promise<Record<string, unknown>> => within(client.request("thread/start", { cwd: o.cwd, ...(model ? { model } : {}) }), 20_000);
    const model = modelId(o.model);
    // A model this Codex does not know is not a reason to open nothing: the person's default is used, and said.
    const r = await start(model).catch((e) => (model ? start() : Promise.reject(e)));
    const thread = String((r.thread as { id?: unknown } | undefined)?.id ?? "");
    if (!THREAD.test(thread)) return null;
    await within(client.request("thread/inject_items", { threadId: thread, items: [{ type: "message", role: "developer", content: [{ type: "input_text", text: o.context }] }] }), 15_000);
    await within(client.request("thread/name/set", { threadId: thread, name: o.name.slice(0, 120) }), 10_000).catch(() => undefined);
    server.stdin?.end();
    server.kill();
    // Queue only after the desktop has opened the conversation.
    return { thread, activate: () => queue(bin, thread, o.first), ...(typeof r.model === "string" ? { model: r.model } : {}) };
  } catch {
    return null;
  } finally {
    if (server.exitCode === null) server.kill("SIGKILL");
  }
}
