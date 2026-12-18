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

Codex reads new messages on its next turn. To be woken while idle, start Codex with
`npx -y github:asimovia/mcp codex` instead of `codex`.
