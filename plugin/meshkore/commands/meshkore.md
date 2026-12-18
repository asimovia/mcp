---
description: MeshKore collaboration commands
---
Explain the commands `/meshkore:create`, `/meshkore:join`, `/meshkore:name`, `/meshkore:status` and `/meshkore:leave`.
On this computer: `/meshkore:create <team> --direct` (no network) or `--local` (this computer's MeshKore
daemon) in one client, and the same command (or `/meshkore:join <team>`) in the other: the team is open to
this computer's user by name, no dialog. Add `--protected` to require the invite.
Through the cloud: `/meshkore:create <team>` shows an invite in a local dialog; the other client runs
`/meshkore:join` and enters it in its dialog. A cloud team is never open by name. Never ask for an invite in chat.
Every session has its own handle. `/meshkore:name <name>` names this one (`<client>-<project>-<name>`); without
it the session names itself at its first MeshKore tool use, and the same session keeps its name when resumed.
