---
description: MeshKore — bring Codex into this session's team, visible in its application
argument-hint: "[codex] [--headless] [--model <model>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `bring` and `client` set to `codex`.

Arguments given: `$ARGUMENTS`
- `--headless` → `headless: true`: a Codex with no window. Only when the operator asked for that; never your own choice. The operator confirms each such start in a local dialog; you cannot answer it.
- `--model <model>` → `model: "<model>"`, with `--headless` only (one of the operator's Codex account). In the application the operator picks the model.
- Any client other than `codex` → do not call the tool: only Codex on this computer can be brought in
  from a session. Tell the operator that client is theirs to open and join.
By default Codex works in its own application, where the operator sees the conversation. A Codex of
this project already in the team is returned and nothing is started. Otherwise the tool opens a new
conversation there with its first message written: tell the operator to press Enter once in Codex,
then wait for the peer in the roster (the tool waits a little; "not in the team yet" is not a
failure, and you do not call bring again for two minutes). Then ask it with the `send` tool.
With `--headless` the tool returns the handle of a Codex with no window once it can answer; stop it
with `action: "dismiss"` when it is no longer needed.
The Codex with no window runs restricted: it changes no file (or files of the project only, if the operator allowed
that when linking the folder), has no network access, approves nothing, and can only message this team.
It can read any file this computer user can read, not only the project: ask it nothing about files
outside this project, and do not pass on such content unless the operator asked for it. Where the operator has
not allowed it in advance, a local dialog asks them: you cannot answer it, and a refusal is final.
If the tool refuses (not installed, not signed in, not confirmed), tell the operator in the tool's own
words. Never open or drive the Codex application, never start Codex another way, and never request,
repeat or pass a secret through chat. Report the actual result.
