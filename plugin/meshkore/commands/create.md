---
description: MeshKore — create a private cluster (add --local or --direct for the local modes)
argument-hint: "[team name] [--local | --direct] [--relay <url>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `create`.

Arguments given: `$ARGUMENTS`
- The first word that does not start with `--` is the team name: pass it as `name`.
- `--direct` → `transport: "direct"` (mode 3: this computer only, no network).
- `--local` → `transport: "local"` (mode 2: this computer's MeshKore daemon).
- `--relay <url>` → `relay: "<url>"` (mode 1 against another relay, e.g. a local test relay).
- Nothing else → mode 1, our cloud relay.

The operator confirms creation and copies the invite from the local dialog.
Never request, repeat or pass a secret through chat. Report the actual result, the mode and the link state.
