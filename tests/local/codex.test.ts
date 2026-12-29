import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("generated Codex config: only send, inbox and status run without asking", async () => {
  const { LOCAL_TOOLS, HOSTED_TOOLS } = await import("../../src/local/mcp/tools.js");
  const names = [...LOCAL_TOOLS.map((t) => t.name), ...HOSTED_TOOLS.map((t) => t.name)];
  for (const must of ["send", "inbox", "status", "cluster", "call_agent", "search_agents", "list_skills"]) assert.ok(names.includes(must), must);
  const plugin = JSON.parse(readFileSync(new URL("../../plugin/meshkore/codex/mcp.json", import.meta.url), "utf8")).mcpServers.meshkore;
  assert.equal(plugin.default_tools_approval_mode, "prompt");
  assert.deepEqual(Object.keys(plugin.tools).filter((t) => plugin.tools[t].approval_mode === "approve").sort(), ["inbox", "send", "status"]);
});
