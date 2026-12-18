---
description: MeshKore — link a folder once: every session under it works together with no join step
argument-hint: "[folder] | --remove [folder]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `link`.

Arguments given: `$ARGUMENTS`
- A folder → pass it as `folder` (a project, or a parent folder that covers every project under it).
- No folder → do not pass `folder`: a local dialog asks the operator which folder (this project or the
  folder that contains it).
- `--remove [folder]` → call with `action` set to `unlink` instead (`folder` when one is given). The
  operator confirms it in a local dialog too (removing a link can leave a wider one in force); with
  no dialog nothing changes. It also stops the agents brought in under the folder: if the result
  names one that did not confirm it stopped, tell the operator.
The grant is the operator's, made in a local dialog: the folder, then whether agents there may bring
Codex in (to advise with no file changes, to advise and edit files, or only after asking each time; in
every case it can read any file this computer user can read). You cannot
answer it and nothing you pass decides it. If no dialog can be shown, nothing is linked and the tool
names the terminal command: give it to the operator as it is.
Only call this when the operator runs this command or asks for it: never link a folder on your own.
A link changes no trust level and no tool approval. Report the actual result and the linked folders.
