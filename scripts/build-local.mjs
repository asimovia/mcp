// Two outputs from src/local, no runtime dependency in either:
// - dist/meshkore-mcp.mjs: one bundled file, the npm package's bin;
// - plugin/meshkore/server/: the plugin's copy, installed from git (it cannot run a build).
//   The plugin directory holds back minified or packed code and files over 256 KiB, so the
//   plugin gets readable JavaScript compiled by tsc, one file per source module, comments
//   kept, and a one-line entry point. tests/local/plugin-files.test.ts guards the limits.
// Both may be in use while this runs (an installed plugin, a launcher): everything is
// built beside its target and swapped in with rename at the end, so a failed build
// changes nothing and a running copy never sees a half-written tree.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";

const out = "dist/meshkore-mcp.mjs";
const server = "plugin/meshkore/server";
const lib = `${server}/lib`;
const next = `${server}/lib.next`;
const old = `${server}/lib.old`;

await build({
  entryPoints: ["src/local/cli/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: `${out}.next`,
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
  logLevel: "warning",
});
chmodSync(`${out}.next`, 0o755);

rmSync(next, { recursive: true, force: true });
rmSync(old, { recursive: true, force: true });
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.plugin.json", "--outDir", next], { stdio: "inherit" });
writeFileSync(`${next}/package.json`, '{ "type": "module" }\n');
writeFileSync(
  `${server}/meshkore-mcp.mjs.next`,
  "#!/usr/bin/env node\n// The entry point (plugin and package bin): the readable modules compiled from src/local (see scripts/build-local.mjs).\n" +
    "// Node 22 flags node:sqlite as experimental on stderr; that line is noise in a hook or an MCP server's log.\n" +
    "process.removeAllListeners(\"warning\");\n" +
    "process.on(\"warning\", (w) => { if (w.name !== \"ExperimentalWarning\") process.stderr.write(`${w.name}: ${w.message}\\n`); });\n" +
    "await import(\"./lib/local/cli/main.js\");\n",
);

// Everything built: swap in.
renameSync(`${out}.next`, out);
if (existsSync(lib)) renameSync(lib, old);
renameSync(next, lib);
renameSync(`${server}/meshkore-mcp.mjs.next`, `${server}/meshkore-mcp.mjs`);
rmSync(old, { recursive: true, force: true });
console.log("built", out, "and", lib);
