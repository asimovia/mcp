import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { COMMANDS } from "../../src/local/cli/args.js";

test("the public CLI has no worker launcher or standalone context runtime", () => {
  for (const cmd of ["codex", "managed-codex", "context"]) {
    assert.equal(COMMANDS[cmd], undefined);
    const r = spawnSync(process.execPath, ["--import","tsx","src/local/cli/main.ts",cmd], {encoding:"utf8",timeout:5000});
    assert.equal(r.status,1);
    assert.doesNotMatch(r.stdout,/meshkore (managed-)?codex /);
  }
});
