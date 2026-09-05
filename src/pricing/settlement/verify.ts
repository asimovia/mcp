/**
 * Receipt verification for the DORMANT x402 scaffolding.
 *
 * The nonce/TTL/replay checks below are real and are the reason this file
 * survives. The signature check was not: it used to be `if (!receipt.signature)`
 * — i.e. it confirmed a signature EXISTED and never confirmed it was valid, so
 * any non-empty string passed. It now recomputes the HMAC.
 *
 * Read the limit honestly even so: the key is symmetric, so a valid signature
 * proves only that whoever produced it holds OUR secret. That is integrity on
 * our own tokens, NOT third-party proof of payment, and nothing user-facing may
 * describe it as the latter.
 */

import { MCPError } from "../../errors.js";
import type { NonceLedger } from "./ledger.js";

export interface Receipt {
  nonce?: string;
  scheme?: string;
  signature?: string;
  [k: string]: unknown;
}

function decodeReceipt(raw: string): Receipt {
  try {
    return JSON.parse(atob(raw)) as Receipt;
  } catch {
    try {
      return JSON.parse(raw) as Receipt;
    } catch {
      throw new MCPError("PAYMENT_INVALID", "x402 receipt not decodable");
    }
  }
}

async function hmacHex(signerKey: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(signerKey), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Length-independent comparison so a wrong signature leaks no timing signal. */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyReceipt(opts: {
  raw: string;
  ledger: NonceLedger;
  expectedNonce: string;
  /** The key the matching header was signed with. Required: without it there
   *  is nothing to verify against, and "there is nothing to check" must not
   *  read as "it checked out". */
  signerKey: string;
  now?: number;
}): Promise<void> {
  const { raw, ledger, expectedNonce } = opts;
  const now = opts.now ?? Date.now();
  const receipt = decodeReceipt(raw);
  if (!receipt.nonce || receipt.nonce !== expectedNonce) {
    throw new MCPError("PAYMENT_INVALID", "x402 receipt nonce mismatch");
  }
  if (receipt.scheme && receipt.scheme !== "x402") {
    throw new MCPError("PAYMENT_INVALID", `unknown scheme '${receipt.scheme}'`);
  }
  const rec = await ledger.get(receipt.nonce);
  if (!rec) {
    throw new MCPError("PAYMENT_INVALID", "x402 nonce unknown or expired");
  }
  if (rec.consumed) {
    throw new MCPError("PAYMENT_INVALID", "x402 nonce already consumed");
  }
  if (rec.expiresAt < now) {
    throw new MCPError("PAYMENT_INVALID", "x402 nonce expired");
  }
  if (!receipt.signature || typeof receipt.signature !== "string") {
    throw new MCPError("PAYMENT_INVALID", "x402 receipt missing signature");
  }
  if (!opts.signerKey) {
    throw new MCPError(
      "PAYMENT_INVALID",
      "cannot verify an x402 receipt without a signer key — refusing to pass a receipt as verified",
    );
  }
  const payload = JSON.stringify({
    nonce: receipt.nonce,
    amount: rec.amount,
    currency: rec.currency,
    recipient: rec.recipient,
    expiresAt: rec.expiresAt,
  });
  const expected = await hmacHex(opts.signerKey, payload);
  if (!timingSafeEqual(expected, receipt.signature)) {
    throw new MCPError("PAYMENT_INVALID", "x402 receipt signature does not verify");
  }
  await ledger.markConsumed(receipt.nonce);
}
