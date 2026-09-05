/**
 * The operational gate (§27) — and, just as important, when it must NOT block.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { callAgent } from "../src/tools/call_agent.js";
import { MCPError } from "../src/errors.js";
import type { AgentCard } from "../src/mesh/types.js";
import { json, meshRoutes, stubNetwork } from "./helpers.js";

const card: AgentCard = {
  name: "bot",
  url: "https://example.com/agent",
  skills: [{ id: "echo" }],
};
const ok = () => json({ ok: true });
const nowSecs = () => Math.floor(Date.now() / 1000);

test("a target whose last probe FAILED is refused before dispatch", async () => {
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: ok,
      operational: {
        agent_id: "broken",
        operational: false,
        reason: "1/1 advertised skill(s) do not answer",
        checked_at: nowSecs() - 60,
        last_operational_at: nowSecs() - 7200,
      },
    }),
  );
  try {
    await assert.rejects(
      callAgent.run({ agent_id: "broken", skill: "echo" }, {}),
      (err: unknown) =>
        err instanceof MCPError &&
        err.code === "NOT_OPERATIONAL" &&
        // the caller must be told where it WOULD have gone
        JSON.stringify(err.details).includes("/v1/echo"),
    );
    assert.equal(stub.to("/v1/echo").length, 0);
  } finally {
    stub.restore();
  }
});

test("an UNKNOWN verdict never blocks — absence of evidence is not evidence", async () => {
  const stub = stubNetwork(
    meshRoutes({ card, agent: ok, operational: { agent_id: "new", operational: null } }),
  );
  try {
    const out = await callAgent.run({ agent_id: "new", skill: "echo" }, {});
    assert.equal(out.operational.verdict, null);
  } finally {
    stub.restore();
  }
});

test("a STALE verdict is treated as unknown, not as a failure", async () => {
  const stub = stubNetwork(
    meshRoutes({
      card,
      agent: ok,
      operational: {
        agent_id: "stale",
        operational: false,
        checked_at: nowSecs() - 60 * 60 * 24 * 3,
      },
    }),
  );
  try {
    const out = await callAgent.run({ agent_id: "stale", skill: "echo" }, {});
    assert.equal(out.operational.verdict, null);
  } finally {
    stub.restore();
  }
});

test("an Oracle outage never blocks a call", async () => {
  const stub = stubNetwork([
    { match: "hub.meshkore.com/agents/", respond: () => json({}) },
    {
      match: "/v1/operational/",
      respond: () => {
        throw new TypeError("oracle down");
      },
    },
    { match: "/.well-known/agent.json", respond: () => json(card) },
    { match: "", respond: ok },
  ]);
  try {
    const out = await callAgent.run({ agent_id: "a", skill: "echo" }, {});
    assert.equal(out.operational.verdict, null);
  } finally {
    stub.restore();
  }
});
