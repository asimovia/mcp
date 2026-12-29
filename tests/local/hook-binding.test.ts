import { test } from "node:test";
import assert from "node:assert/strict";
import { runtimeForHook } from "../../src/local/mcp/server.js";
import type { Store } from "../../src/local/store/db.js";
import { join } from "node:path";

test("Stop follows a unique bound session into a subdirectory only", () => {
  const project = process.cwd();
  const row = { project, session_id: "bound", kind: "claude-code", socket: "test", ancestors: "[]" };
  const rows = [row];
  const store = { liveRuntimes: () => rows } as unknown as Store;
  const child = join(project, "src");
  assert.equal(runtimeForHook(store, "bound", child), row);
  assert.equal(runtimeForHook(store, "bound", project + "-other"), undefined);
  assert.equal(runtimeForHook(store, "unknown", child), undefined);
  rows.push({ ...row });
  assert.equal(runtimeForHook(store, "bound", child), undefined);
});

test("duplicate status notices collapse without dropping peer messages", async () => {
  const { updatesBlock } = await import("../../src/local/mcp/awareness.js");
  const rt = { drain: () => ({ notices: ["same", "same"], messages: ["reply", "reply"], roster: [], more: 0 }) };
  const block = updatesBlock(rt as unknown as Parameters<typeof updatesBlock>[0]);
  assert.equal(block.match(/same/g)?.length, 1);
  assert.equal(block.match(/reply/g)?.length, 2);
});
