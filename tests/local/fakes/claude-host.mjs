// A fake Claude Code host: one process that starts the MCP server on stdio and
// runs hook commands as its own children, as Claude Code does, so the server
// and the hooks share this process as their nearest ancestor. Driven over its
// stdin/stdout with JSON lines:
//   in  {"op":"mcp","msg":{…}}                          → to the server's stdin
//   in  {"op":"hook","tag":"w1","sub":"wait","input":{…}} → spawn `<cmd> hook wait`
//   out {"src":"mcp","msg":{…}} | {"src":"hook","tag":…,"code":…,"stdout":…,"stderr":…}
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [cmd, ...args] = JSON.parse(process.env.FAKE_HOST_CMD);
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const server = spawn(cmd, process.env.TEST_OLD_MCP ? [process.env.TEST_OLD_MCP] : [...args.slice(0,-1), new URL("./desktop.ts", import.meta.url).pathname], { stdio: ["pipe", "pipe", "inherit"] });
createInterface({ input: server.stdout }).on("line", (l) => {
  try { emit({ src: "mcp", msg: JSON.parse(l) }); } catch { /* not JSON */ }
});
server.on("exit", (code) => emit({ src: "server-exit", code }));
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.op === "mcp") server.stdin.write(JSON.stringify(m.msg) + "\n");
  if (m.op === "hook") {
    const h = spawn(cmd, [...args, "hook", m.sub], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    h.stdout.on("data", (d) => (out += d));
    h.stderr.on("data", (d) => (err += d));
    h.on("exit", (code) => emit({ src: "hook", tag: m.tag, code, stdout: out, stderr: err }));
    emit({ src: "hook-pid", tag: m.tag, pid: h.pid });
    h.stdin.end(JSON.stringify(m.input));
  }
});
process.stdin.on("end", () => { server.stdin.end(); setTimeout(() => process.exit(0), 300); });
