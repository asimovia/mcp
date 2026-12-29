#!/usr/bin/env node
// Stands in for the codex binary's `queue` command in tests: records its argv (one JSON line per
// run) in FAKE_CODEX_LOG, then answers as codex does. FAKE_CODEX_EXIT and FAKE_CODEX_SLEEP_MS
// make it fail or hang.
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--help")) {
  console.log(process.env.FAKE_CODEX_RESUME ? "Options:\n  --resume" : "Options:");
  process.exit(0);
}
if (process.env.FAKE_CODEX_LOG) appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(argv) + "\n");
const finish = () => {
  const code = Number(process.env.FAKE_CODEX_EXIT ?? 0);
  if (code) process.stderr.write("error: thread not found\n");
  else process.stdout.write(`Queued message q-1 for thread ${argv[argv.indexOf("--thread") + 1]}.\n`);
  process.exit(code);
};
setTimeout(finish, Number(process.env.FAKE_CODEX_SLEEP_MS ?? 0));
