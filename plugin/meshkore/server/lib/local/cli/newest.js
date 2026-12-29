/**
 * A client keeps the path of the plugin version it started with: after an update, a session that
 * was already open goes on starting the old server. The plugin manager keeps each version in a
 * folder of its own (`…/<version>/server/meshkore-mcp.mjs`), so a server can see a newer one
 * beside itself. On start it hands over to the newest; while running it says that one exists.
 */
import { spawn } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SERVER_VERSION } from "../../config.js";
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const ENTRY = join("server", "meshkore-mcp.mjs");
function parts(v) {
    const m = VERSION.exec(v);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
export function isNewer(a, b) {
    const x = parts(a);
    const y = parts(b);
    if (!x || !y)
        return false;
    for (let i = 0; i < 3; i++)
        if (x[i] !== y[i])
            return x[i] > y[i];
    return false;
}
/** A real folder or file (never a link) that is this user's and that nobody else can write. */
function own(p, kind) {
    try {
        const s = lstatSync(p);
        if (s.isSymbolicLink() || (kind === "dir" ? !s.isDirectory() : !s.isFile()))
            return false;
        return s.uid === process.getuid?.() && (s.mode & 0o022) === 0;
    }
    catch {
        return false;
    }
}
/** Everything the server loads from its folder, checked the same way; bounded. */
function ownTree(dir, left = { n: 2000 }) {
    if (!own(dir, "dir"))
        return false;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (--left.n < 0)
            return false;
        const p = join(dir, e.name);
        if (e.isDirectory() ? !ownTree(p, left) : !own(p, "file"))
            return false;
    }
    return true;
}
/** What the plugin manager installed as version `name`: its manifest names this plugin and that version. */
function installed(root, name) {
    const dir = join(root, name);
    try {
        if (!own(dir, "dir") || !own(join(dir, ".claude-plugin"), "dir") || !own(join(dir, ".claude-plugin", "plugin.json"), "file"))
            return false;
        const manifest = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"));
        return manifest.name === "meshkore" && manifest.version === name && ownTree(join(dir, "server")) && own(join(dir, ENTRY), "file");
    }
    catch {
        return false;
    }
}
/**
 * The newest version installed beside the running one, when it is newer. Only inside a plugin
 * manager's cache (`…/plugins/cache/<marketplace>/<plugin>/<version>/server/`), where every
 * folder down to the versions is this user's alone; elsewhere (a checkout, a package manager's
 * folder, a system without owners and modes) there is none.
 */
export function newerInstalled(entry = process.argv[1], running = SERVER_VERSION) {
    try {
        if (!entry || process.platform === "win32" || process.getuid === undefined)
            return null;
        const real = realpathSync(entry);
        const versionDir = dirname(dirname(real));
        if (basename(dirname(real)) !== "server" || !parts(basename(versionDir)))
            return null;
        const root = dirname(versionDir);
        const market = dirname(root);
        const cacheDir = dirname(market);
        if (basename(cacheDir) !== "cache" || basename(dirname(cacheDir)) !== "plugins")
            return null;
        for (const d of [root, market, cacheDir])
            if (!own(d, "dir"))
                return null;
        // Every folder above, to the top: this user's or the system's, and writable by no one else.
        for (let d = dirname(cacheDir);; d = dirname(d)) {
            const st = lstatSync(d);
            if (!st.isDirectory() || (st.uid !== 0 && st.uid !== process.getuid()) || (st.mode & 0o022) !== 0)
                return null;
            if (dirname(d) === d)
                break;
        }
        let best = null;
        for (const name of readdirSync(root))
            if (isNewer(name, best ?? running) && installed(root, name))
                best = name;
        return best ? { version: best, entry: join(root, best, ENTRY) } : null;
    }
    catch {
        return null;
    }
}
/**
 * Run the newer server in place of this one: same arguments, same streams. Resolves with its exit
 * code, or null when there is none to hand over to. This process stays only to pass signals on
 * and to end the other one when the client that started it is gone.
 */
export function handOver(argv) {
    if (process.env.MESHKORE_HANDED_OVER === "1")
        return null;
    const next = newerInstalled();
    if (!next)
        return null;
    return new Promise((resolve) => {
        const client = process.ppid;
        const child = spawn(process.execPath, [next.entry, ...argv], { stdio: "inherit", env: { ...process.env, MESHKORE_HANDED_OVER: "1" } });
        let force = null;
        const end = (sig) => {
            child.kill(sig);
            force ??= setTimeout(() => child.kill("SIGKILL"), 5000);
            force.unref();
        };
        for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
            process.on(sig, () => end(sig));
        const watch = setInterval(() => {
            if (process.ppid !== client)
                end("SIGTERM");
        }, 2000);
        const done = (code) => {
            clearInterval(watch);
            if (force)
                clearTimeout(force);
            resolve(code);
        };
        child.on("error", () => done(1));
        child.on("exit", (code, signal) => done(code ?? (signal ? 1 : 0)));
    });
}
let seen = null;
/** Said with a tool result while a newer version is installed than the one this session runs. */
export function staleNotice() {
    const now = Date.now();
    if (seen && now - seen.at < 60_000)
        return "";
    const next = newerInstalled();
    const text = next
        ? `MeshKore: this session runs version ${SERVER_VERSION}; ${next.version} is installed. Tools described for ${next.version} are missing here. Tell the person once: close this session completely and open it again (reloading plugins does not restart this server).`
        : "";
    const repeated = seen?.text === text;
    seen = { at: now, text };
    if (repeated)
        return "";
    return text;
}
