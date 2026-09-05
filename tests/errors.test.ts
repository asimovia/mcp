import { strict as assert } from "node:assert";
import { test } from "node:test";

import { MCPError } from "../src/errors.js";

test("MCPError serialises to a stable machine-readable shape", () => {
  const e = new MCPError("PAYMENT_REQUIRED", "needs payment", { status: 402 });
  assert.deepEqual(e.toJSON(), {
    error: {
      code: "PAYMENT_REQUIRED",
      message: "needs payment",
      status: 402,
      details: undefined,
    },
  });
});

test("details survive serialisation — they carry the URL that was tried", () => {
  const e = new MCPError("NOT_FOUND", "gone", {
    details: { url_tried: "https://a.example.com/v1/x" },
  });
  assert.match(JSON.stringify(e.toJSON()), /url_tried/);
});
