/**
 * Logging to stderr and a size-capped file. stdout belongs to the MCP wire.
 * Every line passes through `redact`: join tokens, cluster secrets, invites
 * and key material never reach a log.
 */
import { appendFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./paths.js";
const secrets = new Set();
/** Register a value that must never appear in a log line. */
export function registerSecret(...values) {
    for (const v of values)
        if (v && v.length >= 8)
            secrets.add(v);
}
const PATTERNS = [
    [/mk1\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "mk1.$1.<redacted>"],
    [/\b(ck|ak)_[A-Za-z0-9]{6,}/g, "$1_<redacted>"],
    [/([?&](?:token|meta)=)[^&\s"']+/g, "$1<redacted>"],
    [/("(?:token|secret|admin_token|ed|x|cluster_secret|join_token)"\s*:\s*")[^"]+/g, "$1<redacted>"],
];
export function redact(text) {
    let out = text;
    for (const s of secrets)
        if (out.includes(s))
            out = out.split(s).join("<redacted>");
    for (const [re, to] of PATTERNS)
        out = out.replace(re, to);
    return out;
}
const MAX_BYTES = 2 * 1024 * 1024;
let file;
let quiet = false;
export function setQuiet(q) {
    quiet = q;
}
function logFile() {
    if (file !== undefined)
        return file;
    if (process.env.MESHKORE_LOG === "off")
        return (file = null);
    try {
        file = join(stateDir(), "runtime.log");
    }
    catch {
        file = null;
    }
    return file;
}
export function log(level, msg, fields) {
    if (level === "debug" && !process.env.MESHKORE_DEBUG)
        return;
    const line = redact(JSON.stringify({ t: new Date().toISOString(), pid: process.pid, level, msg, ...(fields ?? {}) }));
    if (!quiet && (level !== "info" || process.env.MESHKORE_DEBUG)) {
        try {
            process.stderr.write(`meshkore: ${line}\n`);
        }
        catch {
            /* stderr closed */
        }
    }
    const f = logFile();
    if (!f)
        return;
    try {
        try {
            if (statSync(f).size > MAX_BYTES)
                renameSync(f, f + ".1");
        }
        catch {
            /* first write */
        }
        appendFileSync(f, line + "\n", { mode: 0o600 });
    }
    catch {
        /* a log that cannot be written must not stop the runtime */
    }
}
