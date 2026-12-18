/**
 * Where the runtime keeps its state: one directory per user, outside any
 * repository. `MESHKORE_HOME` overrides it (tests, throwaway installs).
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, platform } from "node:os";
import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
export function stateDir() {
    // The plugin's "home" option (Claude Code sets it for the MCP server and the hooks) counts when the environment has none.
    const env = process.env.MESHKORE_HOME || pluginOption("HOME");
    let dir;
    if (env && env.trim())
        dir = env.trim();
    else if (platform() === "darwin")
        dir = join(homedir(), "Library", "Application Support", "MeshKore", "collab");
    else if (platform() === "win32")
        dir = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "MeshKore", "collab");
    else
        dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "meshkore", "collab");
    if (!isAbsolute(dir))
        throw new Error("State directory must be absolute");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    checkDirectory(dir);
    return realpathSync(dir);
}
function checkDirectory(dir) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))
        throw new Error("State directory must be private and owned by this user");
}
export function checkFile(file) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())))
        throw new Error("Refusing unsafe file or link");
}
export function subDir(name) {
    const d = join(stateDir(), name);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    checkDirectory(d);
    return d;
}
export const shortHash = (s, n = 10) => createHash("sha256").update(s).digest("hex").slice(0, n);
/** A local socket address: a unix socket path, or a named pipe on Windows. */
export function socketPath(group, name) {
    if (platform() === "win32")
        return `\\\\.\\pipe\\meshkore-${shortHash(stateDir(), 8)}-${group}-${name}`;
    const p = join(subDir(group), `${name}.sock`);
    if (Buffer.byteLength(p) <= SUN_MAX)
        return p;
    // A unix socket path is limited (104 bytes on macOS, 108 on Linux): fall back
    // to a private directory under /tmp, named after the state directory.
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const dir = join(realpathSync("/tmp"), `meshkore-${uid}-${shortHash(stateDir(), 8)}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o077) !== 0)
        throw new Error(`unsafe socket directory ${dir}`);
    return join(dir, `${group}-${name}.sock`);
}
/** Longest unix socket path accepted everywhere (macOS: 104 including the terminator). */
const SUN_MAX = 100;
/** The project a runtime is bound to: the host's project directory. */
export function projectDir(explicit) {
    const p = explicit || process.env.MESHKORE_PROJECT || process.env.CLAUDE_PROJECT_DIR || process.cwd();
    try {
        return realpathSync(p);
    }
    catch {
        return p;
    }
}
/**
 * A plugin option from the client (CLAUDE_PLUGIN_OPTION_<NAME>). Empty means unset, and so does a
 * placeholder the client left unexpanded (`${user_config.x}`, e.g. a client that does not support
 * plugin options): it must never become a path or a URL.
 */
export function pluginOption(name) {
    const v = process.env[`CLAUDE_PLUGIN_OPTION_${name}`]?.trim();
    return v && !v.includes("${") ? v : undefined;
}
