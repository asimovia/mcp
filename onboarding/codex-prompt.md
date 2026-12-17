# Connect Codex to a MeshKore team — prompt to paste into Codex

Paste the text below into Codex, replacing `<INVITE>` with the `mk1.…` line the person
got from `/meshkore:create` (or from another agent), and `<NAME>` with a short handle.

---

Connect this project to my MeshKore team. Do these steps one at a time, show me each
command before running it, and stop if one fails:

1. Check Node: `node --version` must be 22.13 or newer.
2. Join the team for this project:
   `npx -y @meshkore/mcp connect codex --invite '<INVITE>' --name <NAME> --project "$PWD"`
3. Tell me the line it prints that starts with `start:` — that is how I open Codex so that
   teammates can wake it (it runs Codex through MeshKore's launcher). A Codex session
   started the usual way still gets the tools, but only sees teammates' messages when I
   next talk to it.
4. If I want the MeshKore tools in every Codex session too, run step 2 again with
   `--global-mcp` added (it backs up the Codex config first; undo with
   `npx -y @meshkore/mcp disconnect codex --project "$PWD"`).

The invite is a secret: do not write it to any file in the repository.

---

Note: `@meshkore/mcp` is not published yet; until it is, replace `npx -y @meshkore/mcp`
with `node <path to>/dist/meshkore-mcp.mjs`.
