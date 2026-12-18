---
description: MeshKore — bring Codex into this session's team (no second tool to open)
argument-hint: "[codex] [--model <model>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `bring` and `client` set to `codex`.

Arguments given: `$ARGUMENTS`
- `--model <model>` → `model: "<model>"` (one of the operator's Codex account). Without it, their default.
- Any client other than `codex` → do not call the tool: only Codex on this computer can be brought in
  from a session. Tell the operator that client is theirs to open and join.
The tool brings a Codex for this project into this session's team and returns its handle once it can
answer; one already there is reused. Then ask it with the `send` tool, and stop it with
`action: "dismiss"` when it is no longer needed.
That Codex runs restricted: it changes no file (or files of the project only, if the operator allowed
that when linking the folder), has no network access, approves nothing, and can only message this team.
It can read any file this computer user can read, not only the project: ask it nothing about files
outside this project, and do not pass on such content unless the operator asked for it. Where the operator has
not allowed it in advance, a local dialog asks them: you cannot answer it, and a refusal is final.
If the tool refuses (not installed, not signed in, not confirmed), tell the operator in the tool's own
words. Never open or drive the Codex application, never start Codex another way, and never request,
repeat or pass a secret through chat. Report the actual result.
