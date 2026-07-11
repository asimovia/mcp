import type { AgentCard } from "../clients/hub.js";
import { MCPError } from "../errors.js";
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
  stub: boolean;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

export function readPricing(card: AgentCard): X402Pricing | null {
  const raw = card.pricing;
  if (!raw || typeof raw !== "object") return null;
  return raw as X402Pricing;
}

export function isFreeTier(pricing: X402Pricing | null): boolean {
  if (!pricing) return true;
  if (pricing.tier === "free") return true;
  const amount = Number(pricing.amount ?? 0);
  return Number.isFinite(amount) && amount === 0;
}

export function isX402(pricing: X402Pricing | null): boolean {
  if (!pricing) return false;
  if (pricing.scheme && pricing.scheme !== "x402") return false;
  return typeof pricing.amount !== "undefined" && !!pricing.recipient;
}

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

  let signature: string;
  let stub = false;
  if (signerKey) {
    signature = await sign(signerKey, payload);
  } else {
    signature = "stub";
    stub = true;
    console.log(
      `STUB: would settle x402 payment ${amount} ${currency} to ${recipient} (nonce=${nonce})`,
    );
  }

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
    stub,
  };
  const header = btoa(JSON.stringify(headerObj));

  return { header, nonce, amount, currency, recipient, expiresAt, stub };
}

export { getLedger };
