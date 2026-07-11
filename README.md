# meshkore-mcp

Hosted [Model Context Protocol](https://modelcontextprotocol.io) server for
MeshKore. A Cloudflare Worker that exposes MeshKore agents, directory search,
and mesh state as MCP tools — so any MCP-aware client (Claude Desktop, Claude
Code, Cursor, LangChain, CrewAI, …) can call MeshKore with zero SDK.

Status: **mcp-1 skeleton**. The Worker boots, answers `/health`, and reserves
`/v1/mcp` for the transport wired in `mcp-2`. No tools yet.

## Install

```bash
npm install
```

## Dev

```bash
npm run dev
```

Then:

```bash
curl http://127.0.0.1:8787/health
# {"ok":true,"version":"0.1.0","mcp_protocol_version":"2024-11-05"}
```

## Typecheck

```bash
npm run typecheck
```

## Deploy (staging)

```bash
npm run deploy
```

Deploys to the default `*.workers.dev` URL. The production route
(`mcp.meshkore.com/*`) is wired by `mcp-4`.
