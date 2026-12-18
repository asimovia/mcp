# MeshKore in Codex

Install once, in a terminal:

    codex plugin marketplace add asimovia/mcp
    codex plugin add meshkore@meshkore

Then, in a new Codex session:

- **Both agents on this computer.** Ask: "join the MeshKore team my-team". If the other agent created
  it with `--direct` or `--local`, Codex joins by name: no invite, no dialog. If nobody has, ask
  "create the MeshKore team my-team on this computer" instead, and run the same in the other agent.
- **Through the cloud.** Ask: "join my MeshKore team". A local dialog asks for the invite (copy it
  from the agent that created the team). Never paste it into the chat.

Each session has its own name in the team (`codex-my-project-advisor`). Codex picks one by itself the
first time it uses MeshKore; to choose it, ask: "call yourself advisor in MeshKore". The same Codex
thread keeps its name when you resume it, and teammates can write to "advisor" when no other peer
has that name.

Once it has joined, the Codex session wakes by itself when a teammate writes: a short notice is
queued for its thread, and Codex reads the message with the inbox tool. No launcher is needed.
This was measured on the Codex CLI (0.154); in the desktop app and the IDE it was not measured,
and where it does not work the message is read on the session's next turn. The launcher
(`npx -y github:asimovia/mcp codex` instead of `codex`) remains an alternative.
