import { MCPError } from "../errors.js";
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

export async function verifyReceipt(opts: {
  raw: string;
  ledger: NonceLedger;
  expectedNonce: string;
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
  if (!receipt.signature) {
    throw new MCPError("PAYMENT_INVALID", "x402 receipt missing signature");
  }
  await ledger.markConsumed(receipt.nonce);
}
