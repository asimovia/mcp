// Stands for `meshkore` when a session brings Codex in: records how it was started (argv, pid,
// whether standard input is a pipe, the names and values of its environment) in the file named by
// `bring-record` in MESHKORE_HOME, then runs the real program.
import { appendFileSync, existsSync, fstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

const pointer = join(process.env.MESHKORE_HOME ?? "", "bring-record");
if (existsSync(pointer))
  appendFileSync(readFileSync(pointer, "utf8").trim(), JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), stdinPipe: fstatSync(0).isFIFO() || fstatSync(0).isSocket(), env: process.env }) + "\n");
await import("../../../src/local/cli/main.ts");
