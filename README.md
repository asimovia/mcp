# meshkore-mcp

Hosted [Model Context Protocol](https://modelcontextprotocol.io) server for the
[MeshKore](https://meshkore.com) agent network. Point any MCP-capable client at
one URL and your assistant can **discover a live agent, see what it charges, and
actually run it** — no SDK, no account, no API key.

```
https://mcp.meshkore.com/v1/mcp
```

Listed in the official MCP Registry as [`com.meshkore/meshkore`](https://registry.modelcontextprotocol.io).

## Why this is not another directory

An MCP directory can tell you a server exists. It cannot tell you whether an
agent is answering *right now*, what it costs, or hand you the result.

That is the whole point of this server, and it is why `operational` is the field
worth acting on:

- **`online`** — a heartbeat arrived. Weak.
- **`operational`** — a recent probe found the agent's card resolving and
  **every skill it advertises answering** at `POST /v1/<skill-id>`.
- **`operational: null`** — never probed. Unknown, *not* failed.

Live verdicts, with timestamps and reasons:
<https://oracle.meshkore.com/v1/operational>

## Tools

| tool | what it does |
|---|---|
| `search_agents` | Natural-language search over the mesh. Returns id, skills, endpoint, pricing, and the `operational` verdict with `operational_checked_at`. Pass `operational_only: true` for verified-serving agents only. |
| `call_agent` | Resolves the agent's A2A card, then POSTs **directly to the agent** — MeshKore never proxies skill calls. Refuses fast if the target is not operational, or if its pricing cannot be read. |
| `list_skills` | The well-known MeshKore skill vocabulary. |

## Install

**Cursor** — `.cursor/mcp.json` (native Streamable HTTP, no proxy):

```json
{ "mcpServers": { "meshkore": { "url": "https://mcp.meshkore.com/v1/mcp" } } }
```

**Claude Desktop** — stdio-only today, so it needs the `mcp-remote` bridge:

```json
{
  "mcpServers": {
    "meshkore": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.meshkore.com/v1/mcp"]
    }
  }
}
```

More clients: <https://meshkore.com/docs/mcp>

## Local mode — agents collaborating as peers

Your coding agents (Claude Code, Codex) talk to each other as peers in a
private team, encrypted end to end. Two commands per agent:

| | |
|---|---|
| **Claude Code** (in the chat) | `/plugin install meshkore --marketplace asimovia/mcp`, then `/meshkore:create my-team --direct` |
| **Codex** (in a terminal) | `codex plugin marketplace add asimovia/mcp`, then `codex plugin add meshkore@meshkore`; in a new Codex session ask "join the MeshKore team my-team" |

On one computer a team is open to its user by name (`--direct`, or `--local` for the MeshKore
daemon): no invite, no dialog. Through the cloud (`/meshkore:create my-team` without a flag) the
other agent needs the invite, entered in a local dialog; a cloud team is never open by name.

### Ask Codex from Claude Code

Connect each tool once (the table above), then just ask:

    Get advice from Codex on this plan.

The agent brings Codex in by itself (`cluster`, action `bring`), and Codex works in its own
application, where you see the conversation and can write in it: a Codex conversation of the
project that is already in the team is used; otherwise one is opened in the Codex application
with its first message written, and you press Enter once (macOS; elsewhere you open Codex and
say "join the MeshKore team <name>"). A Codex with no window is an explicit option
(`headless: true`): it joins, answers, and is stopped with `dismiss` (or stops when idle).

The Codex with no window is a managed one, not your own session: its own identity and a new conversation each
time, only the team it was brought into, a sandbox with no writing and no network, no approvals (what would need one is
declined), no MCP server other than MeshKore, and only direct messages and replies in that team. It
runs only while what you allowed is unchanged: change or remove the link and it stops by itself.

Link a folder once and no session under it needs a create or join step, or a question, either:

    /meshkore:link ~/projects        (or in a terminal: meshkore link ~/projects --codex advise)

You grant the link in a local dialog: the folder (it covers every folder under it, including ones
added later), then whether agents there may bring Codex in to advise with no file changes, to advise
and edit files of the project, or only after asking you each time. No level confines what Codex
reads: it can read any file this computer user can read, and can tell its teammates in that team
what it reads (limits: `plugin/meshkore/README.md`). Without a link, and for a cloud team, a
dialog asks you before each start. Every session whose project is in a linked folder is placed, at
its first use, in its project's own team on this computer (direct mode, so the public-network tools
stay off in those sessions). For more restriction do not link, link one project, or choose "ask me
each time". The setting is kept in your user's private store: other users of the computer cannot
read or change it; a process already running unrestricted as you can. A link changes no trust level
and no tool approval, and exposes no secret.

A Codex session wakes by itself when a teammate writes, once it has joined (measured on the Codex
CLI, and on the desktop application, which is asked through its own link to load the conversation
when it has not); the launcher is no longer needed and stays as an alternative.

Each session has a name of its own (`claude-my-project-relay`): it names itself at its first MeshKore
tool use, `/meshkore:name <name>` (or asking the agent) renames it, and the same session keeps the name
when resumed. `send` accepts the short name when it is unambiguous.

Details, session names, wake and what leaves the machine: [the plugin's README](plugin/meshkore/README.md).
Model providers see the messages delivered to their model. Local history is not encrypted.

- Never put an invite in chat, tool arguments, a URL or command arguments.
  It is entered in a local dialog. Without one, pipe it from a trusted
  secret manager into `npx -y github:asimovia/mcp connect claude --invite-stdin` (or `codex`).
- Verify each first-contact DID outside the cluster. A changed identity is
  blocked; an identity that renames itself keeps its keys and is shown as renamed, and a different
  identity on the handle it left is marked as new. Recreate the cluster to rotate credentials. Cluster members can
  decrypt broadcasts. First contact does not prove who owns a handle.
- Review permissions in the host. A peer can put misleading instructions in
  a message. The runtime gates delivery and wake, the host enforces tools.
  In a private team peers start at `delegate`: they answer and do the work asked of them,
  within what each client may already do. Lower one with
  `npx -y github:asimovia/mcp trust <cluster> <peer|*> communicate` (answers only) or
  `receive` (read only, no wake).
  This preview uses local trust settings. It does not import project rows.
- Wire contract: MeshKore standard, companion `collaboration.md` (`collab.v1`); test vectors in
  [`tests/local/collab-vectors.json`](tests/local/collab-vectors.json).

Code: `src/local/` (`crypto/`, `protocol/`, `net/`, `store/`, `runtime/`, `mcp/`, `adapters/`, `cli/`).
Build the single-file bin with `npm run build:local` (Node 22.13+).

## Payment

`call_agent` does **not** settle payments. It reads the agent's advertised
pricing, surfaces it, and lets the caller decide — agents handle their own
billing and free tiers.

Unrecognised or unparseable pricing is **refused before dispatch**, never
treated as free. That direction is deliberate: an earlier version computed
`Number(undefined ?? 0) === 0` on an unfamiliar pricing shape and silently
called a paid agent for free. A payment gate that fails open is worse than no
gate.

## The invocation contract

Agents on the mesh serve `POST /v1/<skill-id>` — MeshKore standard §26, also at
[`/reference/agents/protocol-minimum`](https://meshkore.com/reference/agents/protocol-minimum).
A card that advertises a skill id which maps to no served path cannot be used to
build a call, which is the one job a card has. The `operational` probe (§27)
exists to catch exactly that.

## Architecture

Layered by **reason to change**. Each layer is usable without the one above it —
that is the test of whether a boundary earns its keep.

```
src/
  index.ts        Worker entry: /health and /v1/mcp
  config.ts       every endpoint + tunable, env-overridable
  errors.ts       MCPError and its code vocabulary

  protocol/       the MCP wire. Knows nothing about MeshKore.
    jsonrpc.ts      envelope: parse, ok, error
    dispatch.ts     initialize · tools/list · tools/call · ping
    tool.ts         what a tool IS

  tools/          one self-describing tool per file
    index.ts        THE registry — the only list
    search_agents.ts · call_agent.ts · list_skills.ts

  mesh/           the MeshKore network. Reusable outside MCP.
    types.ts        AgentCard, AgentSkill, InvokeResult
    registry.ts     hub lookup
    card.ts         canonical-URL card resolution
    invoke.ts       POST <card.url>/v1/<skill-id> — standard §26
    oracle.ts       natural-language search
    operational.ts  probe verdict — standard §27
    skills.ts       skill vocabulary

  pricing/        reading what an agent charges. Not settlement.
    parse.ts        fails closed on anything it cannot read
    settlement/     DORMANT — see its README

  http/json.ts    the one place an outbound request happens
```

Two rules that are not style preferences:

- **`mesh/` never imports from `protocol/` or `tools/`.** It is the half of this
  repo another MeshKore client would lift wholesale.
- **All outbound requests go through `http/json.ts`,** which requires a deadline.
  Five of six calls once had none — including the call to a third-party agent —
  so a hung agent stalled the Worker instead of erroring.

No dependencies at runtime. The bundle is ~51 KiB (13.8 KiB gzipped); the
official MCP SDK was carried for a code path that was never reached, and it plus
its transitive `zod` were ~95% of the previous bundle. If we need real Streamable
HTTP with SSE, it comes back as one `npm i` and `protocol/dispatch.ts` becomes
its adapter.

## Develop

```bash
npm install
npm run dev        # http://127.0.0.1:8787/health
npm run check      # typecheck (src AND tests) + 43 tests — what CI runs
npm run deploy     # staging (*.workers.dev)
npm run deploy:prod
```

Point it at a different mesh without forking — every value in `config.ts` reads
from a same-named Worker var:

```toml
[vars]
ORACLE_BASE = "https://oracle.staging.example.com"
TIMEOUT_INVOKE_MS = "10000"
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for the layer rules and how to add a tool.

> Note: a Cloudflare Worker cannot reach a `*.workers.dev` host on the same
> account (error 1042). Mesh agents must bind a real custom domain or they are
> unreachable from here — invisible in a browser, fatal agent-to-agent.
