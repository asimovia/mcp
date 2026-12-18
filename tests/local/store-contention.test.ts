// Regression: "database is locked" at session start. The MCP server and the plugin's hooks
// open the local store at the same moment; the switch to WAL and the schema migration ran
// before any busy timeout, so a concurrent opener failed at once. Real processes, many rounds.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const MAIN = join(ROOT, "src/local/cli/main.ts");
const OPEN = join(ROOT, "tests/local/fakes/open-store.ts");

function run(args: string[], env: Record<string, string>, input = ""): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ["--import", "tsx", ...args], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("exit", (code) => resolve({ code, out, err }));
    p.stdin.end(input);
  });
}

test("12 processes open a fresh store at the same instant, 6 rounds: none fails", { timeout: 180_000 }, async () => {
  for (let round = 0; round < 6; round++) {
    const home = mkdtempSync(join(tmpdir(), "mk-race-"));
    const go = String(Date.now() + 2500);
    const res = await Promise.all(Array.from({ length: 12 }, () => run([OPEN, go], { MESHKORE_HOME: home, MESHKORE_LOG: "off" })));
    const bad = res.filter((r) => r.out.trim() !== "ok");
    assert.deepEqual(bad.map((r) => r.out + r.err), [], `round ${round}`);
  }
});

test("session start: MCP server + hook context + hook wait, two sessions at once: hooks exit 0, silent; servers answer", { timeout: 240_000 }, async () => {
  // The fake host starts the server and runs hooks as its children, as Claude Code does.
  const HOST = join(ROOT, "tests/local/fakes/claude-host.mjs");
  for (let round = 0; round < 5; round++) {
    const home = mkdtempSync(join(tmpdir(), "mk-start-"));
    const sessions = ["a", "b"].map((name) => {
      const project = join(home, name);
      mkdirSync(project);
      const out: Record<string, any>[] = [];
      const h = spawn(process.execPath, [HOST], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env, MESHKORE_HOME: home, MESHKORE_LOG: "off", MESHKORE_KIND: "claude-code", MESHKORE_PROJECT: project,
          MESHKORE_RELAY: "http://127.0.0.1:9", MESHKORE_WAIT_MAX_SECS: "3",
          FAKE_HOST_CMD: JSON.stringify([process.execPath, "--import", "tsx", MAIN]),
        },
      });
      let err = "";
      h.stderr.on("data", (d) => (err += d));
      let buf = "";
      h.stdout.on("data", (d) => {
        buf += d;
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
          out.push(JSON.parse(buf.slice(0, i)));
          buf = buf.slice(i + 1);
        }
      });
      const send = (o: unknown) => h.stdin.write(JSON.stringify(o) + "\n");
      const input = { session_id: "s-" + name, cwd: project, hook_event_name: "SessionStart" };
      // All at once: the server's start, the context hook and the waiter.
      send({ op: "mcp", msg: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } } });
      send({ op: "hook", tag: "ctx", sub: "context", input });
      send({ op: "hook", tag: "wait", sub: "wait", input });
      return { h, out, err: () => err };
    });
    const done = (s: (typeof sessions)[number]) =>
      s.out.some((o) => o.src === "mcp" && o.msg.id === 1) && ["ctx", "wait"].every((t) => s.out.some((o) => o.src === "hook" && o.tag === t));
    const end = Date.now() + 40_000;
    while (!sessions.every(done) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    for (const [i, s] of sessions.entries()) {
      assert.ok(done(s), `session ${i} round ${round}: ${JSON.stringify(s.out.map((o) => o.src + ":" + (o.tag ?? o.code ?? "")))}`);
      assert.ok(s.out.find((o) => o.src === "mcp" && o.msg.id === 1)!.msg.result, "initialize answered");
      for (const tag of ["ctx", "wait"]) {
        const r = s.out.find((o) => o.src === "hook" && o.tag === tag)!;
        assert.equal(r.code, 0, `${tag} exit, round ${round}`);
        assert.equal(r.stderr, "", `${tag} stderr, round ${round}`);
      }
      assert.doesNotMatch(s.err(), /database is locked/);
      s.h.stdin.end();
      s.h.kill();
    }
  }
});
