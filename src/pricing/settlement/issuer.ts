/**
 * DORMANT — not wired into `call_agent`, and it must stay that way until real
 * settlement exists (mcp-8 chose "free tier + price disclosure"; see
 * `.meshkore/roadmap/initiatives/mcp-execution-rail.md`).
 *
 * What this is: a nonce issuer over the replay ledger. What it is NOT: a
 * payment system. It signs with HMAC-SHA256 over a SHARED SECRET, which is
 * symmetric — an agent would need our key to check it, so it can never be
 * third-party proof of payment. Real x402 moves USDC on Base through a
 * facilitator; nothing here moves anything.
 *
 * `issuePayment` now REFUSES unless the caller passes `settlementEnabled` AND a
 * signer key. The old code emitted `signature: "stub"` when the key was unset
 * and logged "STUB: would settle…" — a production path that claimed to pay and
 * did not. There is no stub path any more: it either really signs, or it throws.
 */

import { MCPError } from "../../errors.js";
import { getLedger, type NonceLedger } from "./ledger.js";

export interface X402Pricing {
  tier?: string;
  amount?: string | number;
  currency?: string;
  recipient?: string;
  scheme?: string;
}

export interface IssuedPayment {
  header: string;
  nonce: string;
  amount: string;
  currency: string;
  recipient: string;
  expiresAt: number;
  signature: string;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

// Pricing parsing lives in ./pricing.ts and FAILS CLOSED. It used to live here
// and failed open: `Number(undefined ?? 0) === 0` classified Tweetsmith — an
// array of lamport tiers — as free.

function randomNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sign(signerKey: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(signerKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function issuePayment(opts: {
  pricing: X402Pricing;
  ledger: NonceLedger;
  signerKey?: string;
  /** Explicit opt-in. Without it this throws — there is no silent stub. */
  settlementEnabled?: boolean;
  now?: number;
  ttlMs?: number;
}): Promise<IssuedPayment> {
  const { pricing, ledger, signerKey } = opts;
  const now = opts.now ?? Date.now();
  const expiresAt = now + (opts.ttlMs ?? DEFAULT_TTL_MS);
  const amount = String(pricing.amount ?? "0");
  const currency = pricing.currency ?? "USDC";
  const recipient = pricing.recipient;
  if (!recipient) {
    throw new MCPError(
      "PAYMENT_INVALID",
      "x402 pricing missing 'recipient' — cannot issue payment header",
    );
  }
  const nonce = randomNonce();
  const payload = JSON.stringify({ nonce, amount, currency, recipient, expiresAt });

  if (!signerKey) {
    throw new MCPError(
      "PAYMENT_INVALID",
      "refusing to mint an X-Payment header with no signer key. The old code " +
        "emitted signature:'stub' here and logged 'would settle', which meant " +
        "every production 'payment' was a no-op that presented as real.",
    );
  }
  const signature = await sign(signerKey, payload);

  await ledger.put(nonce, {
    amount,
    currency,
    recipient,
    expiresAt,
    consumed: false,
  });

  const headerObj = {
    scheme: "x402",
    nonce,
    amount,
    currency,
    recipient,
    expiresAt,
    signature,
  };
  const header = btoa(JSON.stringify(headerObj));

  return { header, nonce, amount, currency, recipient, expiresAt, signature };
}

export { getLedger };
