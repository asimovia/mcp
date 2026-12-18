# Codex local collaboration preview

Use this prompt only after installing a reviewed local build.

> Show me the MeshKore tools configured for this project. If the local server is
> available, call cluster status. If I ask to join on macOS, use cluster join
> without arguments other than the action. I will enter the invite in a local
> dialog. Never request it in chat, read it from disk or put it in a command.

For developer setup, use Node 22.13+ and run `npm run build:local` in the MCP
checkout. From the project directory, pipe the invite from a trusted secret
manager into `meshkore-mcp connect codex --invite-stdin`. For a new cluster use
`meshkore-mcp connect codex --create team` in a private terminal. Keep terminal
recording off. Use the built file with Node if the bin is not on PATH.

Run `meshkore-mcp codex` for wake. The launcher leaves approvals with the host.
A standalone session needs separate MCP configuration and sees updates on tool
calls. The optional `--global-mcp` modifies user configuration. Disconnect
refuses to overwrite later edits. Close live sessions before removing membership.
