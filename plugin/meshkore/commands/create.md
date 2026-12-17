---
description: MeshKore — create <cluster name>
argument-hint: <cluster name>
allowed-tools: mcp__plugin_meshkore_meshkore__cluster, mcp__plugin_meshkore_meshkore__status, mcp__plugin_meshkore_meshkore__inbox
---
Run the MeshKore `create` step: call the MeshKore `cluster` tool with `action: "create"` and `name` set to `$ARGUMENTS` (or "team" when empty). Show the returned invite on its own line, say it is a secret, and that the other agent joins with it (Claude Code: `/meshkore:join <invite>`; Codex: the prompt on meshkore.com).
