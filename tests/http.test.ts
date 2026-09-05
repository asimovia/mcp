/**
 * The shared HTTP layer.
 *
 * These tests exist because of a real bug: five of six outbound fetches used
 * to carry no abort signal at all, including the call to a third-party agent.
 * A deadline that is not tested is a deadline nobody will notice losing.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { fetchJson } from "../src/http/json.js";
import { MCPError } from "../src/errors.js";
import { json, stubNetwork } from "./helpers.js";

test("every request carries an abort signal", async () => {
  const stub = stubNetwork([{ match: "", respond: () => json({ ok: true }) }]);
  try {
    await fetchJson("https://x.example.com/a", { timeoutMs: 1000 });
    const init = stub.calls[0]!.init!;
    assert.ok(init.signal, "fetch must receive a signal");
  } finally {
    stub.restore();
  }
});

test("a hanging upstream is aborted and reported as a timeout, not a hang", async () => {
  const stub = stubNetwork([
    {
      match: "",
      respond: (call) =>
        new Promise((_resolve, reject) => {
          // Never resolves — only the deadline can end this.
          call.init!.signal!.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    },
  ]);
  try {
    const started = Date.now();
    await assert.rejects(
      fetchJson("https://slow.example.com/a", { timeoutMs: 50, label: "agent" }),
      (err: unknown) =>
        err instanceof MCPError &&
        /no response from/.test(err.message) &&
        (err.details as { timed_out?: boolean }).timed_out === true,
    );
    assert.ok(Date.now() - started < 2000, "must not wait past the deadline");
  } finally {
    stub.restore();
  }
});

test("a caller's own signal aborts the request too", async () => {
  const controller = new AbortController();
  const stub = stubNetwork([
    {
      match: "",
      respond: (call) =>
        new Promise((_resolve, reject) => {
          call.init!.signal!.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    },
  ]);
  try {
    const p = fetchJson("https://x.example.com/a", {
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(p, (err: unknown) => err instanceof MCPError);
  } finally {
    stub.restore();
  }
});

test("any HTTP status is a result, not a throw — 402 must be readable", async () => {
  const stub = stubNetwork([
    { match: "", respond: () => json({ error: "pay" }, 402) },
  ]);
  try {
    const res = await fetchJson<{ error: string }>("https://x.example.com/a", {
      timeoutMs: 1000,
    });
    assert.equal(res.status, 402);
    assert.equal(res.ok, false);
    assert.equal(res.body.error, "pay");
  } finally {
    stub.restore();
  }
});

test("a non-JSON body does not throw; the text survives", async () => {
  const stub = stubNetwork([
    {
      match: "",
      respond: () =>
        new Response("<html>nope</html>", {
          status: 500,
          headers: { "content-type": "text/html" },
        }),
    },
  ]);
  try {
    const res = await fetchJson("https://x.example.com/a", { timeoutMs: 1000 });
    assert.equal(res.body, null);
    assert.match(res.text, /nope/);
  } finally {
    stub.restore();
  }
});

test("transport failure maps to the caller's chosen error code", async () => {
  const stub = stubNetwork([
    {
      match: "",
      respond: () => {
        throw new TypeError("dns failure");
      },
    },
  ]);
  try {
    await assert.rejects(
      fetchJson("https://gone.example.com/a", {
        timeoutMs: 1000,
        transportErrorCode: "AGENT_UNREACHABLE",
      }),
      (err: unknown) =>
        err instanceof MCPError && err.code === "AGENT_UNREACHABLE",
    );
  } finally {
    stub.restore();
  }
});
