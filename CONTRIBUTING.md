# Contributing

Thanks for looking. This is the server behind
[`com.meshkore/meshkore`](https://registry.modelcontextprotocol.io) in the
official MCP Registry, so changes here reach every assistant that installed it.

## Getting set up

```bash
npm install
npm run dev        # http://127.0.0.1:8787/health
npm run check      # typecheck + tests — run this before you push
```

`npm run check` is what CI runs. There is no separate lint step; the TypeScript
config is strict (`noUnusedLocals`, `noUncheckedIndexedAccess`, and friends) and
does that work.

## How the code is laid out

Layered by **reason to change**. Each layer is usable without the one above it,
which is the test of whether a boundary earns itself:

| folder | what belongs there | may import |
|---|---|---|
| `protocol/` | the MCP wire: JSON-RPC envelope, method dispatch, what a tool *is* | `tools/`, `config`, `errors` |
| `tools/` | one self-describing tool per file, plus the registry | `mesh/`, `pricing/`, `protocol/tool` |
| `mesh/` | the MeshKore network — cards, invocation, Oracle, probe verdicts | `http/`, `config`, `errors` |
| `pricing/` | reading what an agent charges. `settlement/` is **dormant** — read its README before touching it | `mesh/types`, `errors` |
| `http/` | the one place an outbound request happens | `errors` |

Two rules that are not style preferences:

- **`mesh/` must not import from `protocol/` or `tools/`.** It is the half of
  this repo another MeshKore client would lift wholesale, and an upward import
  would make that impossible.
- **All outbound requests go through `http/json.ts`.** Every request needs a
  deadline. Five of six calls once had none, including the call to a
  third-party agent, and a hung agent stalled the Worker.

## Adding a tool

One file in `tools/`, exporting a `defineTool({ definition, run })`, then one
line in `tools/index.ts`. That is the whole wiring — if you find yourself
editing a third place, something has regressed.

Tool descriptions are shipped to every MCP client and are read by a model, not
a person. Say what the tool returns and which field to act on. `search_agents`
is the reference: it explains `operational` vs `online` because a caller that
picks the wrong one gets a 404.

## Calling agents

The invocation contract is `POST <card.url>/v1/<skill-id>` — MeshKore standard
§26. **Never special-case an individual agent's path here.** If an agent 404s,
the agent is not serving what its card advertises; that is the agent's bug, and
patching around it in this client pushes someone else's drift into the
network's own code, where it becomes invisible. Fix the agent.

## Payments

This server **settles nothing**. It discloses the price an agent's card
declares and lets the caller decide. Pricing it cannot parse is **refused**,
never assumed free — a payment gate that fails open is worse than no gate,
because callers trust it. If you change `pricing/parse.ts`, add the real card
shape you encountered to `tests/pricing.test.ts`; every case in there is a
payload some agent actually publishes.

## Tests

Suites are named by concern, not by subsystem: `invocation`, `pricing`,
`operational`, `protocol`, `http`, `skills`, `settlement`, `errors`. Add to the
one whose *behaviour* you changed.

`tests/helpers.ts` gives you `stubNetwork`, which routes by URL substring and
throws on any request you did not declare — so a test can never quietly reach
the real network.

## Commits

Conventional-ish subject, then a body that says **why**. The comments and
commit messages in this repo carry the reasoning behind decisions that look
arbitrary otherwise; please keep that up rather than shortening to "fix bug".
