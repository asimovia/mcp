/**
 * mcp-7 + mcp-8 regression suite.
 *
 * Two bugs are pinned here because both were silent and both were expensive:
 *
 *  1. call_agent POSTed `/skills/<id>` — a path no agent has ever served — so
 *     it could not invoke even our own reference agents. It must POST
 *     `/v1/<skill-id>` (standard §26).
 *  2. The payment gate failed OPEN: `Number(undefined ?? 0) === 0` classified
 *     Tweetsmith's array of lamport tiers as free. Unreadable pricing must
 *     REFUSE.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { AgentCard } from "../src/clients/hub.js";
import { runCallAgent } from "../src/tools/call_agent.js";
import { getLedger } from "../src/x402/ledger.js";
import { issuePayment } from "../src/x402/issuer.js";
import { verifyReceipt } from "../src/x402/verify.js";
import { parsePricing } from "../src/x402/pricing.js";
import { MCPError } from "../src/errors.js";

const SIGNER = "test-signer-key";

interface FakeFetchCall {
  url: string;
  init?: RequestInit;
}

function stubUpstream(
  card: AgentCard,
  respond: (call: FakeFetchCall) => Response,
  opts: { operational?: unknown } = {},
): { calls: FakeFetchCall[]; restore: () => void } {
  const calls: FakeFetchCall[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    if (url.startsWith("https://hub.meshkore.com/agents/")) {
      return new Response(JSON.stringify({}), {
        headers: { "content-type": "application/json" },
      });
    }
    if (url.includes("/v1/operational/")) {
      return new Response(
        JSON.stringify(
          opts.operational ?? { agent_id: "a", operational: null },
        ),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/.well-known/agent.json")) {
      return new Response(JSON.stringify(card), {
        headers: { "content-type": "application/json" },
      });
    }
    return respond({ url, init });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

const ok = () =>
  new Response(JSON.stringify({ ok: true }), {
    headers: { "content-type": "application/json" },
  });

// ─── mcp-7 · the invocation path ────────────────────────────────

test("call_agent POSTs /v1/<skill-id>, never /skills/<id>", async () => {
  const card: AgentCard = {
    name: "free-bot",
    url: "https://example.com/agent",
    pricing: { tier: "free" },
    skills: [{ id: "generate-tweet" }],
  };
  const stub = stubUpstream(card, ok);
  try {
    const out = await runCallAgent({ agent_id: "a", skill: "generate-tweet" });
    assert.equal(out.invoked_url, "https://example.com/agent/v1/generate-tweet");
    assert.ok(
      stub.calls.some((c) => c.url === "https://example.com/agent/v1/generate-tweet"),
    );
    assert.ok(
      !stub.calls.some((c) => c.url.includes("/skills/")),
      "must not use the legacy /skills/<id> path",
    );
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
  const stub = stubUpstream(card, ok);
  try {
    await runCallAgent({
      agent_id: "a",
      skill: "search-hotels",
      params: { city: "Barcelona" },
    });
    const call = stub.calls.find((c) => c.url.endsWith("/v1/search-hotels"))!;
    assert.deepEqual(JSON.parse(call.init!.body as string), { city: "Barcelona" });
  } finally {
    stub.restore();
  }
});

test("a 404 names the URL tried and the card, not just 'skill not found'", async () => {
  const card: AgentCard = {
    name: "RoomRover",
    url: "https://hotels.example.com",
    skills: [{ id: "search-hotels" }],
  };
  const stub = stubUpstream(card, () => new Response("nope", { status: 404 }));
  try {
    await assert.rejects(
      runCallAgent({ agent_id: "roomrover", skill: "search-hotels" }),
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

// ─── mcp-8 · the gate must fail CLOSED ──────────────────────────

test("Tweetsmith's real pricing shape is 'priced', never 'free'", () => {
  // Verbatim from https://meshkore.com/agent/tweetsmith/.well-known/agent.json
  const p = parsePricing({
    pricing: [
      { unit: "request", amount: 100000, currency: "lamports", network: "solana-devnet", tier: "mini" },
      { unit: "request", amount: 250000, currency: "lamports", network: "solana-devnet", tier: "standard" },
    ],
  } as AgentCard);
  assert.equal(p.kind, "priced");
  assert.equal(p.kind === "priced" ? p.tiers.length : 0, 2);
});

test("pricing with no readable amount is REFUSED, not treated as free", async () => {
  const card: AgentCard = {
    name: "mystery-bot",
    url: "https://example.com/agent",
    // The exact old failure: an object with no `amount` key at all.
    pricing: { unit: "request", currency: "lamports" },
    skills: [{ id: "gen" }],
  };
  const stub = stubUpstream(card, ok);
  try {
    await assert.rejects(
      runCallAgent({ agent_id: "a", skill: "gen" }),
      (err: unknown) =>
        err instanceof MCPError && err.code === "PRICING_UNRECOGNISED",
    );
    assert.ok(
      !stub.calls.some((c) => c.url.includes("/v1/gen")),
      "must refuse BEFORE dispatching",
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
  const stub = stubUpstream(card, ({ init }) => {
    const headers = new Headers(init!.headers as HeadersInit);
    assert.equal(headers.get("x-caller-id"), "mcp-deadbeef");
    return ok();
  });
  try {
    const out = await runCallAgent(
      { agent_id: "a", skill: "generate-tweet" },
      undefined,
      { callerId: "mcp-deadbeef" },
    );
    assert.equal(out.caller_id, "mcp-deadbeef");
  } finally {
    stub.restore();
  }
});

test("a priced agent is called, with the price disclosed and nothing settled", async () => {
  const card: AgentCard = {
    name: "Tweetsmith",
    url: "https://example.com/agent",
    pricing: [
      { unit: "request", amount: 100000, currency: "lamports", network: "solana-devnet", tier: "mini" },
    ],
    payment_address: "J4Y1HqyshcYovUhoVU5bzMggFXxcU5Q6X8wcmNnATUNS",
    skills: [{ id: "generate-tweet" }],
  };
  const stub = stubUpstream(card, ({ init }) => {
    const headers = new Headers(init!.headers as HeadersInit);
    assert.equal(
      headers.get("x-payment"),
      null,
      "must NOT mint an X-Payment header — MeshKore settles nothing",
    );
    return ok();
  });
  try {
    const out = await runCallAgent({ agent_id: "a", skill: "generate-tweet" });
    assert.equal(out.pricing.declared, "priced");
    assert.equal(out.pricing.settled_by_meshkore, false);
    assert.equal(out.pricing.tiers[0]!.currency, "lamports");
    assert.equal(
      (out.pricing as { payment_address?: string }).payment_address,
      "J4Y1HqyshcYovUhoVU5bzMggFXxcU5Q6X8wcmNnATUNS",
    );
  } finally {
    stub.restore();
  }
});

test("an agent's 402 surfaces as PAYMENT_REQUIRED with its own response", async () => {
  const card: AgentCard = {
    name: "Lucid",
    url: "https://example.com/agent",
    pricing: [{ unit: "request", amount: 430000, currency: "lamports", model: "flux-dev" }],
    skills: [{ id: "text-to-image" }],
  };
  const stub = stubUpstream(card, () =>
    new Response(JSON.stringify({ error: "payment_required", deposit: "…" }), {
      status: 402,
    }),
  );
  try {
    await assert.rejects(
      runCallAgent({ agent_id: "lucid", skill: "text-to-image" }),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "PAYMENT_REQUIRED" &&
        err.message.includes("does not pay on your behalf"),
    );
  } finally {
    stub.restore();
  }
});

// ─── mcp-10 · refuse a known-broken target fast ─────────────────

test("a target whose last probe FAILED is refused before dispatch", async () => {
  const card: AgentCard = {
    name: "broken",
    url: "https://example.com/agent",
    skills: [{ id: "search" }],
  };
  const stub = stubUpstream(card, ok, {
    operational: {
      agent_id: "broken",
      operational: false,
      reason: "1/1 advertised skill(s) do not answer",
      checked_at: Math.floor(Date.now() / 1000) - 60,
    },
  });
  try {
    await assert.rejects(
      runCallAgent({ agent_id: "broken", skill: "search" }),
      (err: unknown) =>
        err instanceof MCPError && err.code === "NOT_OPERATIONAL",
    );
    assert.ok(!stub.calls.some((c) => c.url.includes("/v1/search")));
  } finally {
    stub.restore();
  }
});

test("an UNKNOWN verdict never blocks — absence of evidence is not evidence", async () => {
  const card: AgentCard = {
    name: "new-agent",
    url: "https://example.com/agent",
    skills: [{ id: "echo" }],
  };
  const stub = stubUpstream(card, ok, {
    operational: { agent_id: "new-agent", operational: null },
  });
  try {
    const out = await runCallAgent({ agent_id: "new-agent", skill: "echo" });
    assert.equal(out.operational.verdict, null);
  } finally {
    stub.restore();
  }
});

test("a STALE verdict never blocks either", async () => {
  const card: AgentCard = {
    name: "stale",
    url: "https://example.com/agent",
    skills: [{ id: "echo" }],
  };
  const stub = stubUpstream(card, ok, {
    operational: {
      agent_id: "stale",
      operational: false,
      checked_at: Math.floor(Date.now() / 1000) - 60 * 60 * 24 * 3,
    },
  });
  try {
    const out = await runCallAgent({ agent_id: "stale", skill: "echo" });
    assert.equal(out.operational.verdict, null);
  } finally {
    stub.restore();
  }
});

// ─── the replay ledger is real and stays ────────────────────────

test("issuePayment refuses with no signer key — there is no stub path", async () => {
  await assert.rejects(
    issuePayment({
      pricing: { scheme: "x402", amount: "1", currency: "USDC", recipient: "sol:x" },
      ledger: getLedger(),
    }),
    (err: unknown) => err instanceof MCPError && err.code === "PAYMENT_INVALID",
  );
});

test("a forged signature is rejected — 'a signature exists' is not verification", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({
    pricing: { scheme: "x402", amount: "1", currency: "USDC", recipient: "sol:x" },
    ledger,
    signerKey: SIGNER,
  });
  const forged = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: "anything" }),
  );
  await assert.rejects(
    verifyReceipt({ raw: forged, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) =>
      err instanceof MCPError && /signature does not verify/.test(err.message),
  );
});

test("expired nonce is rejected on verify", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({
    pricing: { scheme: "x402", amount: "1", currency: "USDC", recipient: "sol:x" },
    ledger,
    signerKey: SIGNER,
    ttlMs: -1000,
  });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: issued.signature }),
  );
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) => err instanceof MCPError && err.code === "PAYMENT_INVALID",
  );
});

test("reused nonce is rejected on second verify", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({
    pricing: { scheme: "x402", amount: "1", currency: "USDC", recipient: "sol:x" },
    ledger,
    signerKey: SIGNER,
  });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: issued.signature }),
  );
  await verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER });
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) =>
      err instanceof MCPError &&
      err.code === "PAYMENT_INVALID" &&
      /already consumed/.test(err.message),
  );
});
