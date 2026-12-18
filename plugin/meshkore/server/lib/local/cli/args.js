export class ArgError extends Error {
}
/** Taken by every command: where teams made from here live, and help. */
const COMMON = { bool: ["direct", "local", "help", "version", "invite"], value: ["relay"], words: 0 };
export const COMMANDS = {
    serve: { bool: ["channel"], words: 1 },
    codex: { bool: ["headless", "invite-stdin"], value: ["project", "codex-bin", "model", "tool-approval", "create", "name", "approval-policy", "sandbox"], words: 1 },
    "managed-codex": { value: ["generation", "project", "cluster", "transport", "team", "codex-bin", "model", "idle-ms", "check-ms", "stop-ms", "mcp-ready-ms", "folder-id"], words: 1 },
    connect: { bool: ["invite-stdin", "global-mcp"], value: ["project", "create", "name"], words: 2 },
    disconnect: { bool: ["leave"], value: ["project"], words: 2 },
    link: { bool: ["no-auto-join"], value: ["codex", "max-agents", "project"], words: 2 },
    unlink: { value: ["project"], words: 2 },
    status: { words: 1 },
    doctor: { words: 1 },
    trust: { value: ["project"], words: 4 },
    config: { words: 4 },
    context: { value: ["project", "kind"], words: 1 },
    version: { words: 1 },
    help: { words: 1 },
};
/**
 * Parse `argv` for the command it names (the first word; none: `serve`). Throws `ArgError` on
 * anything the command does not take. `hook` is the one exception: it is run by the client on
 * every event and must never fail on an argument, so it is parsed leniently and changes nothing.
 */
export function parseArgs(argv) {
    const first = argv.find((a) => !a.startsWith("--"));
    const lenient = first === "hook";
    const name = first ?? "serve";
    const spec = COMMANDS[name];
    const bool = new Set([...(COMMON.bool ?? []), ...(spec?.bool ?? [])]);
    const value = new Set([...(COMMON.value ?? []), ...(spec?.value ?? [])]);
    const out = { _: [], flags: {} };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith("--") || a === "--") {
            out._.push(a);
            continue;
        }
        const eq = a.indexOf("=");
        const key = a.slice(2, eq > 0 ? eq : undefined);
        if (lenient) {
            out.flags[key] = eq > 0 ? a.slice(eq + 1) : true;
            continue;
        }
        if (bool.has(key)) {
            if (eq > 0)
                throw new ArgError(`--${key} takes no value`);
            out.flags[key] = true;
        }
        else if (value.has(key)) {
            const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
            if (v === undefined || v === "" || (eq <= 0 && v.startsWith("--")))
                throw new ArgError(`--${key} needs a value`);
            out.flags[key] = v;
        }
        else
            throw new ArgError(spec ? `unknown option --${key} for "${name}"` : `unknown option --${key}`);
    }
    if (!lenient && spec && out._.length > spec.words)
        throw new ArgError(`"${name}" takes ${spec.words - 1 || "no"} argument${spec.words - 1 === 1 ? "" : "s"}; unexpected: ${out._.slice(spec.words).join(" ")}`);
    return out;
}
export const flag = (a, k) => (typeof a.flags[k] === "string" ? a.flags[k] : undefined);
