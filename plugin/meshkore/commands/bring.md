---
description: MeshKore — bring Codex into this session's team, visible in its application
argument-hint: "[codex] [--model <model>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `bring` and `client` set to `codex`.

Arguments given: `$ARGUMENTS`
- `--model <model>` → `model: "<model>"` (a model id of the operator's Codex account).
- Any client other than `codex` → do not call the tool: only Codex on this computer can be brought in
  from a session. Tell the operator that client is theirs to open and join.
Codex works in its own application, where the operator sees the conversation. A Codex of this
project already in the team is returned and nothing is started. In a folder the operator linked for
this, the tool opens a new conversation there and it starts by itself. Elsewhere it opens one with
its first message written: tell the operator to press Enter once in Codex. Then wait for the peer in
the roster (the tool waits a little; "not in the team yet" is not a failure, and you do not call
bring again for two minutes) and ask it with the `send` tool.
No agent is ever started without a window: there is no background or headless option, and a run
with no window of its own (print mode, an SDK, a script) joins no team.
If the tool refuses (not installed, not signed in, not allowed), tell the operator in the tool's own
words. Never open or drive the Codex application, never start Codex another way, and never request,
repeat or pass a secret through chat. Report the actual result.
