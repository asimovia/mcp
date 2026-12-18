---
description: MeshKore — name this session in its teams
argument-hint: "[name]"
allowed-tools: mcp__plugin_meshkore_meshkore__status
---
Call the MeshKore `status` tool with `action` set to `set` and `name` set to the name below.

Name given: `$ARGUMENTS`
- A name → pass it as `name` (one or two words; the tool turns it into a handle-safe form).
- No name → choose one yourself, in one or two words, for what this session is working on
  (for example `relay`, `docs-review`), and pass that. Do not ask the operator.
The session's handle becomes `<client>-<project>-<name>`; teammates see the same identity under the
new handle, and this same session keeps the name when it is resumed. If the tool answers that another
live session already has that name, pick a different one. Report the new handle.
