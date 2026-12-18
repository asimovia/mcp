#!/usr/bin/env node
// The entry point (plugin and package bin): the readable modules compiled from src/local (see scripts/build-local.mjs).
// Node 22 flags node:sqlite as experimental on stderr; that line is noise in a hook or an MCP server's log.
process.removeAllListeners("warning");
process.on("warning", (w) => { if (w.name !== "ExperimentalWarning") process.stderr.write(`${w.name}: ${w.message}\n`); });
await import("./lib/local/cli/main.js");
