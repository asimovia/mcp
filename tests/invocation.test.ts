/**
 * The invocation rail — standard §26.
 *
 * Pinned here because this is the bug that made the whole server useless for a
 * month: `call_agent` POSTed `/skills/<id>`, a path no agent has ever served.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { callAgent } from "../src/tools/call_agent.js";
import { skillUrl } from "../src/mesh/invoke.js";
import { MCPError } from "../src/errors.js";
import type { AgentCard } from "../src/mesh/types.js";
import { json, meshRoutes, stubNetwork } from "./helpers.js";

const ok = () => json({ ok: true });

test("skillUrl builds POST <card.url>/v1/<skill-id> and tolerates a trailing slash", () => {
  assert.equal(
    skillUrl("https://a.example.com", "search-hotels"),
    "https://a.example.com/v1/search-hotels",
  );
  assert.equal(
    skillUrl("https://a.example.com///", "search-hotels"),
    "https://a.example.com/v1/search-hotels",
  );
});

test("call_agent POSTs /v1/<skill-id>, never the legacy /skills/<id>", async () => {
  const card: AgentCard = {
    name: "free-bot",
    url: "https://example.com/agent",
    pricing: { tier: "free" },
    skills: [{ id: "generate-tweet" }],
  };
  const stub = stubNetwork(meshRoutes({ card, agent: ok }));
  try {
    const out = await callAgent.run(
      { agent_id: "a", skill: "generate-tweet" },
      {},
    );
    assert.equal(out.invoked_url, "https://example.com/agent/v1/generate-tweet");
    assert.equal(stub.to("/v1/generate-tweet").length, 1);
    assert.equal(stub.to("/skills/").length, 0);
  } finally {
    stub.restore();
  }
});

test("params are the JSON body, not wrapped in an envelope", async () => {
  const card: AgentCard = {
    name: "bot",
    url: "https://example.com/agent",
    skills: [{ id: "search-hotels" }],
  };
  const stub = stubNetwork(meshRoutes({ card, agent: ok }));
  try {
    await callAgent.run(
      { agent_id: "a", skill: "search-hotels", params: { city: "Barcelona" } },
      {},
    );
    const call = stub.to("/v1/search-hotels")[0]!;
    assert.deepEqual(JSON.parse(call.init!.body as string), {
      city: "Barcelona",
    });
  } finally {
    stub.restore();
  }
});

test("a 404 names the URL tried and the card — not 'skill not found on agent'", async () => {
  const card: AgentCard = {
    name: "RoomRover",
    url: "https://hotels.example.com",
    skills: [{ id: "search-hotels" }],
  };
  const stub = stubNetwork(
    meshRoutes({ card, agent: () => new Response("nope", { status: 404 }) }),
  );
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "roomrover", skill: "search-hotels" }, {}),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "NOT_FOUND" &&
        err.message.includes("https://hotels.example.com/v1/search-hotels") &&
        err.message.includes("RoomRover"),
    );
  } finally {
    stub.restore();
  }
});

test("a card with no live url refuses before any network call", async () => {
  const card: AgentCard = { name: "no-url", skills: [{ id: "x" }] };
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: () => {
        throw new Error("must not dispatch");
      },
    }),
  );
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "a", skill: "x" }, {}),
      (err: unknown) =>
        err instanceof MCPError && err.code === "AGENT_UNREACHABLE",
    );
  } finally {
    stub.restore();
  }
});

test("a skill the card does not advertise is refused, and lists what it does", async () => {
  const card: AgentCard = {
    name: "bot",
    url: "https://example.com/agent",
    skills: [{ id: "search-hotels" }],
  };
  const stub = stubNetwork(meshRoutes({ card, agent: ok }));
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "a", skill: "book-hotel" }, {}),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "NOT_FOUND" &&
        JSON.stringify(err.details).includes("search-hotels"),
    );
  } finally {
    stub.restore();
  }
});

test("the caller id is forwarded so per-caller free tiers apply", async () => {
  const card: AgentCard = {
    name: "Tweetsmith",
    url: "https://example.com/agent",
    skills: [{ id: "generate-tweet" }],
  };
  const stub = stubNetwork(meshRoutes({ card, agent: ok }));
  try {
    const out = await callAgent.run(
      { agent_id: "a", skill: "generate-tweet" },
      { callerId: "mcp-deadbeef" },
    );
    const headers = new Headers(
      stub.to("/v1/generate-tweet")[0]!.init!.headers as HeadersInit,
    );
    assert.equal(headers.get("x-caller-id"), "mcp-deadbeef");
    assert.equal(out.caller_id, "mcp-deadbeef");
  } finally {
    stub.restore();
  }
});

test("an agent 402 surfaces as PAYMENT_REQUIRED with the agent's own body", async () => {
  const card: AgentCard = {
    name: "Lucid",
    url: "https://example.com/agent",
    pricing: [{ unit: "request", amount: 430000, currency: "lamports" }],
    skills: [{ id: "text-to-image" }],
  };
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: () => json({ error: "payment_required", address: "sol:abc" }, 402),
    }),
  );
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "lucid", skill: "text-to-image" }, {}),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "PAYMENT_REQUIRED" &&
        err.message.includes("does not pay on your behalf") &&
        JSON.stringify(err.details).includes("sol:abc"),
    );
  } finally {
    stub.restore();
  }
});

test("an agent 401 surfaces as AUTH_REQUIRED with the remedy intact", async () => {
  const card: AgentCard = {
    name: "FoodLens",
    url: "https://example.com/agent",
    skills: [{ id: "analyze-food" }],
  };
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: () =>
        json({ error: "missing_api_key", detail: "top up via /v1/topup" }, 401),
    }),
  );
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "foodlens", skill: "analyze-food" }, {}),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "AUTH_REQUIRED" &&
        JSON.stringify(err.details).includes("/v1/topup"),
    );
  } finally {
    stub.restore();
  }
});
