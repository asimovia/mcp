---
description: MeshKore — create a team (--direct or --local: on this computer, open by name)
argument-hint: "[team name] [--direct | --local] [--protected] [--relay <url>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `create`.

Arguments given: `$ARGUMENTS`
- The first word that does not start with `--` is the team name: pass it as `name`.
- `--direct` → `transport: "direct"` (mode 3: this computer only, no network).
- `--local` → `transport: "local"` (mode 2: this computer's MeshKore daemon).
- `--protected` → `protected: true` (only with `--direct` or `--local`: the other client then needs the invite).
- `--relay <url>` → `relay: "<url>"` (mode 1 against another relay).
- Nothing else → mode 1, the MeshKore cloud relay.

On this computer (`--direct` or `--local`) the team is open to this computer's user by its name: if it
already exists, this joins it, so the same command works in every client. No dialog, nothing to copy.
A cloud team or a `--protected` one shows its invite in a local dialog for the operator to copy.
Never request, repeat or pass a secret through chat. Report the actual result, the mode and the link state.
