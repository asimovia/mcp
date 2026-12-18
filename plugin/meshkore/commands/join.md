---
description: MeshKore — join a team (by name on this computer, or with an invite)
argument-hint: "[team name] [--direct | --local] [--relay <url>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `join`.

Arguments given: `$ARGUMENTS`
- A team name (the first word that does not start with `--`) → pass it as `name`: this joins an open team
  of this computer by its name, with no dialog. Add `--direct` → `transport: "direct"` or `--local` →
  `transport: "local"` only if the tool says the name exists in both.
- No name → do not pass `name`: the operator enters the invite in the local dialog (cloud teams and
  protected teams). The invite says where the team lives. `--relay <url>` → `relay: "<url>"`.
Never accept an invite as a command argument, and never request, repeat or pass a secret through chat.
Report the actual result and link state.
