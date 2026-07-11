/**
 * Smoke coverage for mcp-2 tools. Runs with `tsx --test tests/tools.test.ts`
 * (no runner is wired in package.json yet — kept dependency-free on purpose so
 * mcp-3 can pick a runner without conflicts).
 *
 * Only list_skills is exercised offline; search_agents / call_agent depend on
 * live upstream services and are covered by the wrangler-dev smoke described
 * in the task's Done-when.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { runListSkills } from "../src/tools/list_skills.js";
import { MCPError } from "../src/errors.js";

test("list_skills returns the fallback catalog when the network is down", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("offline");
  };
  try {
    const out = await runListSkills({});
    assert.equal(out.source, "fallback");
    assert.ok(out.count >= 6);
    assert.ok(out.skills.some((s) => (s as { id: string }).id === "image-gen"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("list_skills 'query' filters the catalog", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("offline");
  };
  try {
    const out = await runListSkills({ query: "image" });
    assert.ok(out.count >= 1);
    assert.ok(
      out.skills.every((s) => {
        const rec = s as { id: string; title?: string; description?: string };
        return `${rec.id} ${rec.title ?? ""} ${rec.description ?? ""}`
          .toLowerCase()
          .includes("image");
      }),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("MCPError.toJSON exposes code + message", () => {
  const e = new MCPError("PAYMENT_REQUIRED", "needs $$$", { status: 402 });
  assert.deepEqual(e.toJSON(), {
    error: {
      code: "PAYMENT_REQUIRED",
      message: "needs $$$",
      status: 402,
      details: undefined,
    },
  });
});
