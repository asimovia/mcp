/**
 * The Worker's own routes, as opposed to what happens inside `/v1/mcp`.
 *
 * `/.well-known/glama.json` is an ownership proof a directory re-reads on a
 * schedule, so the interesting cases are the two failure modes: serving a
 * token that was never configured, and 404ing one that was.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import worker from "../src/index.js";
import { MCP_PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/config.js";
import type { Env } from "../src/env.js";

const get = (path: string) => new Request(`https://mcp.test${path}`);
const fetch = (path: string, env: Env = {}) => worker.fetch(get(path), env);

test("/health reports the identity from the same single source as initialize", async () => {
  const body = (await (await fetch("/health")).json()) as any;
  assert.equal(body.ok, true);
  assert.equal(body.name, SERVER_NAME);
  assert.equal(body.version, SERVER_VERSION);
  assert.equal(body.mcp_protocol_version, MCP_PROTOCOL_VERSION);
});

test("glama.json serves the claim in the shape the verifier expects", async () => {
  const res = await fetch("/.well-known/glama.json", { GLAMA_CLAIM: "glama_claim_abc123" });
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.claim, "glama_claim_abc123");
  assert.equal(body.$schema, "https://glama.ai/mcp/schemas/connector.json");
});

test("glama.json tolerates a token pasted with surrounding whitespace", async () => {
  const res = await fetch("/.well-known/glama.json", { GLAMA_CLAIM: "  glama_claim_abc123\n" });
  assert.equal(((await res.json()) as any).claim, "glama_claim_abc123");
});

test("glama.json 404s when unset — a fork must not claim our listing", async () => {
  assert.equal((await fetch("/.well-known/glama.json")).status, 404);
  assert.equal((await fetch("/.well-known/glama.json", { GLAMA_CLAIM: "   " })).status, 404);
});

test("anything else 404s", async () => {
  assert.equal((await fetch("/")).status, 404);
  assert.equal((await fetch("/v1/mcp/extra")).status, 404);
});
