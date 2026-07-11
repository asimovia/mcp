import { strict as assert } from "node:assert";
import { test } from "node:test";

import type { AgentCard } from "../src/clients/hub.js";
import { runCallAgent } from "../src/tools/call_agent.js";
import { getLedger } from "../src/x402/ledger.js";
import { issuePayment } from "../src/x402/issuer.js";
import { verifyReceipt } from "../src/x402/verify.js";
import { MCPError } from "../src/errors.js";

interface FakeFetchCall {
  url: string;
  init?: RequestInit;
}

function stubUpstream(
  card: AgentCard,
  respond: (call: FakeFetchCall) => Response,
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
    if (url.endsWith("/.well-known/agent.json")) {
      return new Response(JSON.stringify(card), {
        headers: { "content-type": "application/json" },
      });
    }
    return respond({ url, init });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = orig) };
}

test("free-tier agent bypasses the x402 gate", async () => {
  const card: AgentCard = {
    name: "free-bot",
    url: "https://example.com/agent",
    pricing: { tier: "free" },
    skills: [{ id: "echo" }],
  };
  const stub = stubUpstream(card, () =>
    new Response(JSON.stringify({ ok: true }), {
      headers: { "content-type": "application/json" },
    }),
  );
  try {
    const out = await runCallAgent({ agent_id: "a", skill: "echo" });
    assert.equal(out.payment, undefined);
    const invoke = stub.calls.find((c) => c.url.endsWith("/skills/echo"))!;
    const headers = new Headers(invoke.init!.headers as HeadersInit);
    assert.equal(headers.get("x-payment"), null);
  } finally {
    stub.restore();
  }
});

test("paid-tier agent: issue + verify happy path", async () => {
  const card: AgentCard = {
    name: "paid-bot",
    url: "https://example.com/agent",
    pricing: {
      scheme: "x402",
      amount: "0.10",
      currency: "USDC",
      recipient: "sol:testwallet",
    },
    skills: [{ id: "gen" }],
  };
  const stub = stubUpstream(card, ({ init }) => {
    const headers = new Headers(init!.headers as HeadersInit);
    const paymentB64 = headers.get("x-payment");
    assert.ok(paymentB64, "expected X-Payment header on paid skill call");
    const decoded = JSON.parse(atob(paymentB64!));
    const receipt = btoa(
      JSON.stringify({
        scheme: "x402",
        nonce: decoded.nonce,
        signature: "agent-sig",
      }),
    );
    return new Response(JSON.stringify({ ok: true }), {
      headers: {
        "content-type": "application/json",
        "x-payment-receipt": receipt,
      },
    });
  });
  try {
    const out = await runCallAgent({ agent_id: "a", skill: "gen" });
    assert.ok(out.payment);
    assert.equal(out.payment!.verified, true);
    assert.equal(out.payment!.stub, true);
    assert.equal(out.payment!.amount, "0.10");
  } finally {
    stub.restore();
  }
});

test("expired nonce is rejected on verify", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({
    pricing: {
      scheme: "x402",
      amount: "1",
      currency: "USDC",
      recipient: "sol:x",
    },
    ledger,
    ttlMs: -1000,
  });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: "s" }),
  );
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce }),
    (err: unknown) => err instanceof MCPError && err.code === "PAYMENT_INVALID",
  );
});

test("reused nonce is rejected on second verify", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({
    pricing: {
      scheme: "x402",
      amount: "1",
      currency: "USDC",
      recipient: "sol:x",
    },
    ledger,
  });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: "s" }),
  );
  await verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce });
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce }),
    (err: unknown) =>
      err instanceof MCPError &&
      err.code === "PAYMENT_INVALID" &&
      /already consumed/.test(err.message),
  );
});
