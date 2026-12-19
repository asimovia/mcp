/**
 * The Codex desktop application, reached through its own links (AC-50).
 *
 * The application runs its conversations in a server of its own that nothing else can connect to.
 * What it offers from outside is links of its `codex:` scheme. Three are used here:
 *
 *   codex://threads/wake/<thread>   load the conversation if a message is queued for it; no navigation
 *   codex://threads/<thread>        open the conversation (it is then loaded)
 *   codex://threads/new?path=…&prompt=…   a new conversation in a folder, its first message
 *                                         written and not sent: the person presses Enter
 *
 * Rules that hold here:
 * - A link is built by this file from validated parts only: a thread id that is a UUID, an
 *   absolute folder path, a fixed text. Nothing a peer wrote is ever part of one, and no invite or
 *   other secret is.
 * - A link is opened in the background: the application is not brought to the front, and nothing
 *   in it is clicked or typed. On macOS only, with the system's own `open` from its fixed place;
 *   on other systems no link is opened yet.
 * - A link goes to the application that hosts the session, or to the installed one; never to
 *   whatever claims the scheme. "Hosts" needs the application's main executable among the
 *   session's ancestors: using the application's bundled Codex binary is not enough.
 */

import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute } from "node:path";

/** Where the Codex desktop app keeps its own binary, per platform. Only locations that were observed. */
export const CODEX_APP_BINARIES: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex", "/Applications/Codex.app/Contents/Resources/codex"],
};

const THREAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPEN = "/usr/bin/open";

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/** The application bundle a Codex binary belongs to (`/Applications/<name>.app`), when it is the desktop app's own; else null. */
export function appOf(binary: string | null, platform: NodeJS.Platform = process.platform): string | null {
  if (!binary || !isAbsolute(binary)) return null;
  const at = real(binary);
  for (const known of CODEX_APP_BINARIES[platform] ?? []) {
    if (real(known) !== at) continue;
    const m = /^(\/Applications\/[^/]+\.app)\//.exec(known);
    return m ? (m[1] as string) : null;
  }
  return null;
}

let installed: string | null | undefined;
/** Test hook: the application taken as installed (null: none; undefined: look). */
export function setInstalledApp(app: string | null | undefined): void {
  installed = app;
}

/**
 * The application that hosts a process, from the executables of its ancestors (nearest first), or
 * null. Positive evidence only: the chain holds the application's own Codex binary AND, above it,
 * the application's main executable (directly in its bundle's `Contents/MacOS`, as the system
 * resolves it). The bundled binary run from a terminal, or through a link to it, has no such
 * ancestor: that session is not hosted by the application.
 */
export function hostApp(chain: readonly string[], platform: NodeJS.Platform = process.platform): string | null {
  for (let i = 0; i < chain.length; i++) {
    const app = appOf(chain[i] as string, platform);
    if (!app) continue;
    // The main executable itself (`Contents/MacOS/<bundle name>`), not just any program kept beside it.
    const main = `${real(app)}/Contents/MacOS/${basename(real(app)).replace(/\.app$/, "")}`;
    return chain.slice(i + 1).some((exe) => isAbsolute(exe) && real(exe) === main) ? app : null;
  }
  return null;
}

/** The installed desktop application, or null. */
export function installedApp(platform: NodeJS.Platform = process.platform): string | null {
  if (installed !== undefined) return installed;
  for (const known of CODEX_APP_BINARIES[platform] ?? []) {
    try {
      accessSync(known, constants.X_OK);
      if (statSync(known).isFile()) return appOf(known, platform);
    } catch {
      /* not this one */
    }
  }
  return null;
}

/** Load the conversation if something is queued for it (`wake`), or open it (`thread`). Null unless the id is a UUID. */
export function threadLink(kind: "wake" | "thread", thread: string): string | null {
  const id = typeof thread === "string" ? thread.toLowerCase() : "";
  if (!THREAD.test(id)) return null;
  return kind === "wake" ? `codex://threads/wake/${id}` : `codex://threads/${id}`;
}

/** A new conversation in `folder` with `prompt` written and not sent. Null unless the folder is an absolute path and the text is plain. */
export function newThreadLink(folder: string, prompt: string): string | null {
  if (!isAbsolute(folder) || /[\0\r\n]/.test(folder) || !prompt || prompt.length > 400 || /[\0-\x1f]/.test(prompt)) return null;
  return `codex://threads/new?path=${encodeURIComponent(folder)}&prompt=${encodeURIComponent(prompt)}`;
}

/** Only what this file builds is ever opened. */
const OURS = /^codex:\/\/threads\/(?:wake\/[0-9a-f-]{36}|[0-9a-f-]{36}|new\?path=[A-Za-z0-9%._~!*'()-]+&prompt=[A-Za-z0-9%._~!*'()-]+)$/;

export type LinkOpener = (url: string, app: string) => Promise<boolean>;
let hook: LinkOpener | null = null;
/** Test hook: stands for the system's `open`. */
export function setLinkOpener(h: LinkOpener | null): void {
  hook = h;
}

/** Whether a link can be opened on this system at all. */
export function canOpenLinks(platform: NodeJS.Platform = process.platform): boolean {
  return !!hook || (platform === "darwin" && !off());
}

/** `MESHKORE_APP_LINKS=off`: this process hands the application nothing (the person's switch; every test run). */
const off = (): boolean => process.env.MESHKORE_APP_LINKS === "off";

/**
 * Hand `url` to the application `app`, in the background. True when the system took it; that the
 * application acted on it is seen only in what happens next (the session reads, the peer appears).
 */
export function openInBackground(url: string, app: string): Promise<boolean> {
  if (!OURS.test(url) || !/^\/Applications\/[^/]+\.app$/.test(app)) return Promise.resolve(false);
  if (hook) return hook(url, app).catch(() => false);
  if (process.platform !== "darwin" || off()) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const end = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(t);
      resolve(ok);
    };
    // -g: not brought to the front. -a: this application, not whichever one claims the scheme.
    const child = spawn(OPEN, ["-g", "-a", app, url], { stdio: "ignore", windowsHide: true });
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      end(false);
    }, 5000);
    child.on("error", () => end(false));
    child.on("close", (code) => end(code === 0));
  });
}
