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
/**
 * Another program's diagnostics on their way to a log: whole lines only, each redacted as a whole
 * and cut to a fixed length; a line that never ends is dropped, not written in parts; and a total
 * size after which nothing more is written. A secret split across two reads is one line here, so
 * it is seen whole by `redact` (or dropped whole), never written as two halves.
 */
export class LineLog {
    write;
    o;
    buf = "";
    dropping = false;
    written = 0;
    full = false;
    constructor(write, o = {}) {
        this.write = write;
        this.o = o;
    }
    feed(chunk) {
        if (this.full)
            return;
        const maxPending = this.o.maxPending ?? 16 * 1024;
        this.buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        for (let i = this.buf.indexOf("\n"); i >= 0; i = this.buf.indexOf("\n")) {
            const line = this.buf.slice(0, i);
            this.buf = this.buf.slice(i + 1);
            if (this.dropping)
                this.dropping = false; // the end of a record that was too long
            else
                this.emit(line);
        }
        if (this.buf.length > maxPending) {
            // Too long to be a record: none of it is written.
            this.buf = "";
            if (!this.dropping)
                this.emit("[a record longer than the limit was dropped]");
            this.dropping = true;
        }
    }
    /** The last line, when the program ended without a line break. */
    end() {
        const rest = this.buf;
        this.buf = "";
        if (rest && !this.dropping)
            this.emit(rest);
    }
    emit(raw) {
        if (this.full)
            return;
        const maxLine = this.o.maxLine ?? 2000;
        // Redacted whole, then cut: a cut never leaves part of a value that would have been removed.
        const clean = redact(raw.replace(/[\r\u0000-\u0008\u000b-\u001f]/g, " ")).trimEnd();
        if (!clean)
            return;
        const line = (this.o.prefix ?? "") + (clean.length > maxLine ? clean.slice(0, maxLine) + " […]" : clean);
        this.written += line.length + 1;
        if (this.written > (this.o.maxTotal ?? 512 * 1024)) {
            this.full = true;
            this.write((this.o.prefix ?? "") + "[output limit reached: nothing more is recorded]");
            return;
        }
        this.write(line);
    }
}
