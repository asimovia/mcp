// Bundles the local stdio mode into one file with no runtime dependency:
// dist/meshkore-mcp.mjs (the package bin) and a copy inside the Claude Code
// plugin, which is installed from git and cannot run a build.
import { build } from "esbuild";
import { chmodSync, copyFileSync, mkdirSync } from "node:fs";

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
mkdirSync("plugin/meshkore/server", { recursive: true });
copyFileSync(out, "plugin/meshkore/server/meshkore-mcp.mjs");
console.log("built", out);
