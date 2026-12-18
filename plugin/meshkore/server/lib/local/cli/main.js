/**
 * `meshkore-mcp` — the local stdio mode of the MeshKore MCP server and its
 * companions. With no command it is the MCP server a client starts.
 */
import { log, redact } from "../log.js";
import { serveStdio } from "../mcp/server.js";
import { hookMain } from "../adapters/hook-cli.js";
import { launchCodex } from "./launch-codex.js";
import { configCmd, connect, disconnect, doctor, status, trust } from "./onboarding.js";
import { parseArgs } from "./args.js";
import { SERVER_VERSION } from "../../config.js";
import { instructions } from "../mcp/awareness.js";
import { Runtime } from "../runtime/runtime.js";
const HELP = `meshkore-mcp ${SERVER_VERSION} — MeshKore collaboration for coding agents

  meshkore-mcp                      MCP server over stdio (what a client starts)
  meshkore-mcp serve [--channel]    same; --channel declares the Claude Code channel (optional mode)
  meshkore-mcp codex [--project D] [--invite-stdin | --create N] [--name H] [--model M] [--headless]
                                    [--approval-policy P] [--sandbox S]   (passed to a new thread; default: your Codex config)
                                    Codex with wake: app-server + thread + your normal interface
  meshkore-mcp connect <claude|codex> (--invite-stdin | --create N) [--name H] [--project D] [--global-mcp]
  meshkore-mcp disconnect <claude|codex> [--project D] [--leave]
  meshkore-mcp status | doctor
  meshkore-mcp context [--project D] [--kind K]
  meshkore-mcp trust [<cluster> <peer|*> <observe|receive|communicate|collaborate|delegate|default>] [--project D]
                                    (no arguments: which source decides — the project's peers row or local settings)
  meshkore-mcp config [get | set relay <url> | unset relay]   (settings for clients started without a shell)
  meshkore-mcp hook <wait|context|prompt|end>   (run by the Claude Code plugin's hooks)

  Where clusters made from here live (serve, codex, connect):
    (default)   mode 1 · our relay, end-to-end encrypted        [--relay URL: another relay, e.g. a local test one]
    --local     mode 2 · this machine's MeshKore daemon          (MESHKORE_DAEMON overrides its address)
    --direct    mode 3 · this machine only, no network: the first MeshKore process serves the others
  Joining needs no flag: the invite says where its cluster lives.
`;
async function main(argv) {
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (maj < 22 || (maj === 22 && min < 13)) {
        process.stderr.write(`meshkore-mcp needs Node 22.13 or newer (found ${process.versions.node})\n`);
        return 1;
    }
    const a = parseArgs(argv);
    if (a.flags.invite)
        throw new Error("Unsupported option. Use --invite-stdin or the native setup dialog: an invite never goes in a command line.");
    if (a.flags.direct === true && a.flags.local === true)
        throw new Error("--direct and --local are two different modes: pick one");
    // Mode 3 (--direct) or mode 2 (--local) for clusters made from here; inherited by the processes this one starts.
    if (a.flags.direct === true)
        process.env.MESHKORE_TRANSPORT = "direct";
    if (a.flags.local === true)
        process.env.MESHKORE_TRANSPORT = "daemon";
    if (typeof a.flags.relay === "string")
        process.env.MESHKORE_RELAY = a.flags.relay;
    const cmd = a._[0] ?? (a.flags.help ? "help" : a.flags.version ? "version" : "serve");
    switch (cmd) {
        case "serve":
            await serveStdio({ channel: a.flags.channel === true || process.env.MESHKORE_CHANNEL === "1" });
            return -1;
        case "hook":
            // Whatever happens, a hook exits 0 and prints nothing to stderr (Claude Code shows it).
            return hookMain(a._[1] ?? "").catch((e) => {
                log("warn", "hook failed", { err: e.message });
                return 0;
            });
        case "codex":
            return launchCodex(a);
        case "connect":
            return connect(a);
        case "disconnect":
            return disconnect(a);
        case "status":
            return status();
        case "doctor":
            return doctor();
        case "trust":
            return trust(a);
        case "config":
            return configCmd(a);
        case "context": {
            const rt = new Runtime({ project: typeof a.flags.project === "string" ? a.flags.project : undefined, kind: typeof a.flags.kind === "string" ? a.flags.kind : undefined });
            rt.start();
            await rt.settle(4000);
            process.stdout.write(instructions(rt) + "\n");
            rt.stop();
            return 0;
        }
        case "version":
        case "--version":
            process.stdout.write(SERVER_VERSION + "\n");
            return 0;
        default:
            process.stdout.write(HELP);
            return cmd === "help" || cmd === "--help" ? 0 : 1;
    }
}
main(process.argv.slice(2)).then((code) => {
    if (code >= 0)
        process.exit(code);
}, (e) => {
    process.stderr.write(`meshkore-mcp: ${redact(e.message)}\n`);
    process.exit(1);
});
