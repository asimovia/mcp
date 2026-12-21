/**
 * A run with no window joins no team (AC-54): print-mode and SDK-driven Claude Code, non-interactive
 * Codex, and a server an agent started from its own shell are recognised from the environment and
 * the process's ancestors; a session in an application or a terminal is not.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { hiddenHost } = await import("../../src/local/runtime/host-window.js");
const { toolDefinitions } = await import("../../src/local/mcp/tools.js");

const node = { exe: "/usr/local/bin/node", args: "node server.mjs" };
const plugin = { MESHKORE_KIND: "claude-code" };

test("a session in its application or a terminal has a window", () => {
  const desktop = { exe: "/Applications/X/claude.app/Contents/MacOS/claude", args: "/Applications/X/claude --output-format stream-json --input-format stream-json --permission-prompt-tool=stdio" };
  assert.equal(hiddenHost({ ...plugin, CLAUDE_CODE_ENTRYPOINT: "claude-desktop" }, [desktop]), null);
  assert.equal(hiddenHost({ ...plugin, CLAUDE_CODE_ENTRYPOINT: "cli" }, [{ exe: "claude", args: "claude --resume abc" }, { exe: "-zsh", args: "-zsh" }]), null);
  const app = { exe: "/Applications/Y.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex", args: "codex -c a=b app-server --analytics-default-enabled" };
  assert.equal(hiddenHost({ MESHKORE_KIND: "codex" }, [node, { exe: "npm exec meshkore", args: "npm exec meshkore" }, app]), null);
  // The same Codex with no kind configured, started by the client itself through npx: still its own server.
  assert.equal(hiddenHost({}, [node, { exe: "npm exec meshkore", args: "npm exec meshkore" }, app]), null);
  assert.equal(hiddenHost({}, []), null, "an unknown host is taken as visible");
});

test("print mode, the SDK and non-interactive Codex have none", () => {
  assert.match(hiddenHost(plugin, [{ exe: "/home/u/.local/bin/claude", args: "claude -p --output-format stream-json --model m" }]) ?? "", /print mode/);
  assert.match(hiddenHost(plugin, [{ exe: "claude", args: "claude --print hello" }]) ?? "", /print mode/);
  assert.match(hiddenHost({ ...plugin, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, []) ?? "", /SDK/);
  assert.match(hiddenHost({ ...plugin, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }, [{ exe: "claude", args: "claude --output-format stream-json" }]) ?? "", /SDK/);
  assert.match(hiddenHost({ MESHKORE_KIND: "codex" }, [node, { exe: "codex", args: "codex exec --json do-it" }]) ?? "", /non-interactive/);
  // A word of the prompt is not an option of an interactive session's command line.
  assert.equal(hiddenHost(plugin, [{ exe: "claude", args: "claude --resume print-exec" }]), null);
});

test("a server an agent starts from its own shell has none", () => {
  const app = { exe: "/Applications/Y.app/Contents/MacOS/codex", args: "codex app-server" };
  const py = { exe: "/opt/python/Python", args: "Python -u -c import subprocess" };
  assert.match(hiddenHost({}, [py, app]) ?? "", /agent's shell/);
  assert.match(hiddenHost({}, [{ exe: "/bin/zsh", args: "zsh -c node server.mjs" }, { exe: "claude", args: "claude --resume abc" }]) ?? "", /agent's shell/);
});

test("the tools: no windowless Codex, and a run with no window gets no team over the wire", async () => {
  assert.ok(!JSON.stringify(toolDefinitions()).includes("headless"), "the option is not offered");

  const home = mkdtempSync(join(tmpdir(), "mk-nowin-"));
  const p = spawn(process.execPath, ["--import", "tsx", join(process.cwd(), "src/local/cli/main.ts")], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { ...process.env, MESHKORE_HOME: home, MESHKORE_LOG: "off", MESHKORE_KIND: "claude-code", MESHKORE_PROJECT: home, CLAUDE_CODE_ENTRYPOINT: "sdk-cli" },
  });
  const lines: any[] = [];
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) lines.push(JSON.parse(buf.slice(0, i)));
  });
  const ask = async (id: number, method: string, params: object): Promise<any> => {
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (let n = 0; n < 200; n++) {
      const hit = lines.find((l) => l.id === id);
      if (hit) return hit.result;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("no answer to " + method);
  };
  try {
    const init = await ask(1, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "x", version: "1" } });
    assert.match(init.instructions, /no window the person can see.*Nothing was joined/s);
    for (const [name, args] of [["cluster", { action: "create", name: "t", transport: "direct" }], ["send", { action: "direct", to: "x", text: "hi" }], ["inbox", {}], ["status", { action: "get" }]] as const) {
      const res = await ask(10 + name.length, "tools/call", { name, arguments: args });
      assert.equal(res.isError, true, name);
      assert.equal(JSON.parse(res.content[0].text).error.code, "NO_WINDOW", name);
    }
  } finally {
    p.kill();
  }
});
