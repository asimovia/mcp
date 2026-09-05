/**
 * Pricing must FAIL CLOSED.
 *
 * The bug this pins: `readPricing` assumed `{amount, currency, recipient}`, so
 * Tweetsmith's ARRAY of lamport tiers made `Number(undefined ?? 0) === 0` and a
 * paid agent was silently called for free. A payment gate that fails open is
 * worse than no gate, because callers trust it.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { describePricing, parsePricing } from "../src/pricing/parse.js";
import { callAgent } from "../src/tools/call_agent.js";
import { MCPError } from "../src/errors.js";
import type { AgentCard } from "../src/mesh/types.js";
import { json, meshRoutes, stubNetwork } from "./helpers.js";

test("Tweetsmith's real card shape parses as priced, never free", () => {
  // Verbatim from https://meshkore.com/agent/tweetsmith/.well-known/agent.json
  const p = parsePricing({
    pricing: [
      { unit: "request", amount: 100000, currency: "lamports", network: "solana-devnet", tier: "mini" },
      { unit: "request", amount: 250000, currency: "lamports", network: "solana-devnet", tier: "standard" },
    ],
  } as AgentCard);
  assert.equal(p.kind, "priced");
  assert.equal(p.kind === "priced" ? p.tiers.length : 0, 2);
  assert.match(describePricing(p), /100000 lamports/);
});

test("no pricing key at all is 'undeclared' — absence is not an unreadable price", () => {
  assert.equal(parsePricing({} as AgentCard).kind, "undeclared");
});

test("amount 0 or currency 'free' is free", () => {
  assert.equal(parsePricing({ pricing: { unit: "request", amount: 0, currency: "free" } } as AgentCard).kind, "free");
  assert.equal(parsePricing({ pricing: { tier: "free" } } as AgentCard).kind, "free");
});

test("a missing amount is UNRECOGNISED, not zero", () => {
  const p = parsePricing({
    pricing: { unit: "request", currency: "lamports" },
  } as AgentCard);
  assert.equal(p.kind, "unrecognised");
});

test("a pricing shape we cannot read at all is unrecognised", () => {
  assert.equal(parsePricing({ pricing: "ask me" } as unknown as AgentCard).kind, "unrecognised");
  assert.equal(parsePricing({ pricing: [] } as unknown as AgentCard).kind, "unrecognised");
});

test("call_agent REFUSES unreadable pricing before dispatching", async () => {
  const card: AgentCard = {
    name: "mystery-bot",
    url: "https://example.com/agent",
    pricing: { unit: "request", currency: "lamports" },
    skills: [{ id: "gen" }],
  };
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
      callAgent.run({ agent_id: "a", skill: "gen" }, {}),
      (err: unknown) =>
        err instanceof MCPError && err.code === "PRICING_UNRECOGNISED",
    );
    assert.equal(stub.to("/v1/gen").length, 0);
  } finally {
    stub.restore();
  }
});

test("a priced agent is called, price disclosed, nothing settled", async () => {
  const card: AgentCard = {
    name: "Tweetsmith",
    url: "https://example.com/agent",
    pricing: [{ unit: "request", amount: 100000, currency: "lamports", tier: "mini" }],
    payment_address: "J4Y1HqyshcYovUhoVU5bzMggFXxcU5Q6X8wcmNnATUNS",
    skills: [{ id: "generate-tweet" }],
  };
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: ({ init }) => {
        const headers = new Headers(init!.headers as HeadersInit);
        assert.equal(
          headers.get("x-payment"),
          null,
          "must NOT mint an X-Payment header — MeshKore settles nothing",
        );
        return json({ ok: true });
      },
    }),
  );
  try {
    const out = await callAgent.run(
      { agent_id: "a", skill: "generate-tweet" },
      {},
    );
    assert.equal(out.pricing.declared, "priced");
    assert.equal(out.pricing.settled_by_meshkore, false);
    assert.equal(
      (out.pricing as { payment_address?: string }).payment_address,
      "J4Y1HqyshcYovUhoVU5bzMggFXxcU5Q6X8wcmNnATUNS",
    );
  } finally {
    stub.restore();
  }
});
