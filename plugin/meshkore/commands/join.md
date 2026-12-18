---
description: MeshKore — join a cluster (the invite says where it lives)
argument-hint: "[--local] [--relay <url>]"
allowed-tools: mcp__plugin_meshkore_meshkore__cluster
---
Call the MeshKore `cluster` tool with `action` set to `join`. Do not accept an invite as a command argument:
the operator enters it in the local dialog. The invite itself says whether the cluster is on the cloud
relay, on this computer's daemon (`--local`) or local direct; `--local` needs nothing more.

Arguments given: `$ARGUMENTS` — `--relay <url>` → pass `relay: "<url>"` (a relay other than the default).
Never request, repeat or pass a secret through chat. Report the actual result and link state.
