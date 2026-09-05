# `pricing/settlement/` — dormant

**Nothing in the live request path imports this folder.** It is kept, labelled,
and tested so the seam for real settlement stays open — not because it settles
anything today.

The decision (initiative `mcp-execution-rail`, task mcp-8, 2026-08-27) was
**price disclosure, not settlement**: `call_agent` reports what an agent's card
declares, mints no payment header, claims no receipt verification, and lets the
caller settle directly with the agent. Real x402 needs a funded wallet, a
facilitator and private-key custody inside a Worker — a money-moving system with
its own threat model, not a bug fix.

| file | what it is |
|---|---|
| `ledger.ts` | Replay-nonce ledger with TTL and a `consumed` flag. **This part was always real** and is why the folder survives. |
| `issuer.ts` | Mints a signed `X-Payment` header. Refuses without a signer key — there is deliberately no stub path, because the previous version emitted `signature: "stub"`, logged "would settle", and looked like a payment. |
| `verify.ts` | Checks a receipt. Recomputes the HMAC in constant time. |

**Read the limit honestly.** The signature is HMAC over a *shared secret*, i.e.
symmetric. A valid signature proves only that whoever produced it holds our key.
That is integrity on our own tokens — it is **not** third-party proof of
payment, and nothing user-facing may describe it as such. Real x402 moves USDC
on Base through a facilitator; this moves nothing.

If you are wiring real settlement: start at `parse.ts` (which already
normalises every pricing shape agents publish, and fails closed on the ones it
cannot read), keep the ledger, and replace the issuer/verifier with a
facilitator client.
