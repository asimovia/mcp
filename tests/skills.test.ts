/**
 * The skill vocabulary, and the cold-start fallback.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";

import { listSkills } from "../src/tools/list_skills.js";
import { json, stubNetwork } from "./helpers.js";

test("the published catalog is preferred, and says so", async () => {
  const stub = stubNetwork([
    {
      match: "skills.json",
      respond: () =>
        json({ version: "7", skills: [{ id: "only-one", title: "One" }] }),
    },
  ]);
  try {
    const out = await listSkills.run({}, {});
    assert.equal(out.source, "remote");
    assert.equal(out.version, "7");
    assert.equal(out.count, 1);
  } finally {
    stub.restore();
  }
});

test("an unreachable catalog degrades to the fallback rather than failing", async () => {
  const stub = stubNetwork([
    {
      match: "",
      respond: () => {
        throw new TypeError("offline");
      },
    },
  ]);
  try {
    const out = await listSkills.run({}, {});
    assert.equal(out.source, "fallback");
    assert.ok(out.count >= 6);
    assert.ok(out.skills.some((s) => (s as { id: string }).id === "image-gen"));
  } finally {
    stub.restore();
  }
});

test("'query' filters across id, title and description", async () => {
  const stub = stubNetwork([
    { match: "", respond: () => { throw new TypeError("offline"); } },
  ]);
  try {
    const out = await listSkills.run({ query: "image" }, {});
    assert.ok(out.count >= 1);
    assert.ok(
      out.skills.every((s) => {
        const r = s as { id: string; title?: string; description?: string };
        return `${r.id} ${r.title ?? ""} ${r.description ?? ""}`
          .toLowerCase()
          .includes("image");
      }),
    );
  } finally {
    stub.restore();
  }
});
