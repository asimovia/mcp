/**
 * `meshkore-mcp codex` — the Codex launcher. Starts (or reuses) this
 * project's app-server, holds the runtime for the Codex identity, maps the
 * thread, and attaches the person's normal interface with `codex --remote`.
 * `--headless` keeps it running without the interface (automation, tests).
 */

import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { ControlServer } from "../runtime/control.js";
import { Runtime, controlSocketFor } from "../runtime/runtime.js";
import { attachControl } from "../mcp/server.js";
import { appServerSocket, ensureAppServer, mcpOverrides, stopAppServer, CodexWaker, type AppServerClient } from "../adapters/codex.js";
import { projectDir } from "../paths.js";
import { log, redact } from "../log.js";
import { flag, type Args } from "./args.js";

const say = (s: string): void => void process.stderr.write(`meshkore: ${redact(s)}\n`);

export async function launchCodex(a: Args): Promise<number> {
  const project = projectDir(flag(a, "project"));
  const codexBin = flag(a, "codex-bin") ?? process.env.MESHKORE_CODEX_BIN ?? "codex";
  const model = flag(a, "model") ?? process.env.MESHKORE_CODEX_MODEL;
  const headless = a.flags.headless === true;
  if (a.flags["tool-approval"]) throw new Error("Configure tool approvals in the host");
  const rt = new Runtime({ project, kind: "codex" });
  const ctlPath = controlSocketFor(rt.instance);
  const ctl = new ControlServer(ctlPath);
  attachControl(rt, ctl);
  await ctl.listen();
  rt.start(ctlPath, "launcher");
  try {
    const invite = a.flags["invite-stdin"] === true ? readFileSync(0, "utf8").trim() : undefined;
    const create = flag(a, "create");
    if (invite && !rt.members.size) {
      const result = rt.join(invite, flag(a, "name"));
      await rt.connectionState(result.cluster);
    }
    if (create && !process.stderr.isTTY) throw new Error("Use a private terminal for creation");
    if (create && !rt.members.size) process.stderr.write(`Private invite: ${(await rt.createCluster(create, flag(a, "name"))).invite}\n`);
  } catch (e) {
    say((e as Error).message);
  }
  await rt.settle(6000);
  const m = [...rt.members.values()][0];
  if (!m) {
    say("this project's Codex identity is not in any cluster: pass --invite-stdin (or --create <name>), or run `meshkore-mcp connect codex` first");
    rt.stop();
    ctl.close();
    return 1;
  }
  const sock = appServerSocket(project + ":" + rt.instance);
  const self = process.argv[1] as string;
  let server: Awaited<ReturnType<typeof ensureAppServer>>;
  try {
    server = await ensureAppServer(sock, { codexBin, config: mcpOverrides(process.execPath, [self], project, rt.instance) });
  } catch (e) {
    say(`could not start codex app-server: ${(e as Error).message}`);
    rt.stop();
    ctl.close();
    return 1;
  }
  let stopping = false;
  const wire = async (client: AppServerClient): Promise<CodexWaker> => {
    const w = new CodexWaker(rt, client, {
      model, cwd: project, cluster: m.cluster, agent: m.agent,
      approvalPolicy: flag(a, "approval-policy"), sandbox: flag(a, "sandbox"),
    });
    await w.open();
    rt.waker = w;
    client.on("close", () => {
      if (stopping) return;
      rt.waker = null;
      say("lost the app-server; reconnecting");
      const retry = async (): Promise<void> => {
        try {
          server = await ensureAppServer(sock, { codexBin, config: mcpOverrides(process.execPath, [self], project, rt.instance) });
          await wire(server.client);
        } catch (e) {
          log("warn", "app-server reconnect failed", { err: (e as Error).message });
          setTimeout(() => void retry(), 5000);
        }
      };
      void retry();
    });
    void rt.pumpWake();
    return w;
  };
  const waker = await wire(server.client);
  say(`Codex is in cluster ${m.row.name ?? m.cluster} as "${m.agent}" · thread ${waker.threadId} · auth ${waker.auth} · app-server unix://${sock}`);
  if (waker.auth === "required") say("Codex needs a login: run `codex login` (a person must do this)");

  const stop = (code: number): never => {
    stopping = true;
    try {
      server.client.close();
    } catch {
      /* closed */
    }
    stopAppServer(server.child);
    rt.stop();
    ctl.close();
    process.exit(code);
  };
  process.on("SIGINT", () => stop(0));
  process.on("SIGTERM", () => stop(0));

  if (headless) {
    say(`headless; attach an interface with: codex resume ${waker.threadId} --remote unix://${sock}`);
    return new Promise<number>(() => undefined);
  }
  const tui = spawn(codexBin, ["resume", waker.threadId as string, "--remote", `unix://${sock}`, "-C", project], { stdio: "inherit" });
  return new Promise<number>((resolve) => {
    tui.on("exit", (code) => {
      stop(code ?? 0);
      resolve(code ?? 0);
    });
  });
}
