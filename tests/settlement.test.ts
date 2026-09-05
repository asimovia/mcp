/**
 * The DORMANT settlement scaffolding (see src/pricing/settlement/README.md).
 *
 * Nothing in the live path imports this. It is tested because the replay
 * ledger is the one part that was always real, and because the issuer and
 * verifier used to LIE — the verifier checked that a signature existed and
 * never that it was valid; the issuer emitted `signature: "stub"` and logged
 * "would settle". These tests pin both corrections so the folder cannot drift
 * back into looking like a payment system.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { getLedger } from "../src/pricing/settlement/ledger.js";
import { issuePayment } from "../src/pricing/settlement/issuer.js";
import { verifyReceipt } from "../src/pricing/settlement/verify.js";
import { MCPError } from "../src/errors.js";

const SIGNER = "test-signer-key";
const pricing = { scheme: "x402", amount: "1", currency: "USDC", recipient: "sol:x" };

test("issuePayment refuses without a signer key — there is no stub path", async () => {
  await assert.rejects(
    issuePayment({ pricing, ledger: getLedger() }),
    (err: unknown) => err instanceof MCPError && err.code === "PAYMENT_INVALID",
  );
});

test("a forged signature is rejected — 'a signature exists' is not verification", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({ pricing, ledger, signerKey: SIGNER });
  const forged = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: "anything" }),
  );
  await assert.rejects(
    verifyReceipt({ raw: forged, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) =>
      err instanceof MCPError && /signature does not verify/.test(err.message),
  );
});

test("an expired nonce is rejected", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({ pricing, ledger, signerKey: SIGNER, ttlMs: -1000 });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: issued.signature }),
  );
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) => err instanceof MCPError && err.code === "PAYMENT_INVALID",
  );
});

test("a nonce cannot be replayed", async () => {
  const ledger = getLedger();
  const issued = await issuePayment({ pricing, ledger, signerKey: SIGNER });
  const receipt = btoa(
    JSON.stringify({ scheme: "x402", nonce: issued.nonce, signature: issued.signature }),
  );
  await verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER });
  await assert.rejects(
    verifyReceipt({ raw: receipt, ledger, expectedNonce: issued.nonce, signerKey: SIGNER }),
    (err: unknown) =>
      err instanceof MCPError && /already consumed/.test(err.message),
  );
});
