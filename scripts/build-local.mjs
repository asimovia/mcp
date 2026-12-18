// Two outputs from src/local, no runtime dependency in either:
// - dist/meshkore-mcp.mjs: one bundled file, the npm package's bin;
// - plugin/meshkore/server/: the plugin's copy, installed from git (it cannot run a build).
//   The plugin directory holds back minified or packed code and files over 256 KiB, so the
//   plugin gets readable JavaScript compiled by tsc, one file per source module, comments
//   kept, and a one-line entry point. tests/local/plugin-files.test.ts guards the limits.
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";

const out = "dist/meshkore-mcp.mjs";
await build({
  entryPoints: ["src/local/cli/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: out,
  banner: { js: "#!/usr/bin/env node" },
  legalComments: "none",
  logLevel: "warning",
});
chmodSync(out, 0o755);

const lib = "plugin/meshkore/server/lib";
rmSync(lib, { recursive: true, force: true });
execFileSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "tsconfig.plugin.json"], { stdio: "inherit" });
writeFileSync(`${lib}/package.json`, '{ "type": "module" }\n');
writeFileSync(
  "plugin/meshkore/server/meshkore-mcp.mjs",
  "#!/usr/bin/env node\n// The plugin's entry point: the readable modules compiled from src/local (see scripts/build-local.mjs).\nimport \"./lib/local/cli/main.js\";\n",
);
console.log("built", out, "and", lib);
