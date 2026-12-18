// The plugin directory's limits (claude.com/docs/plugins/pre-submission-checklist): every
// non-image file under 256 KiB, at most 512 files, no binaries, readable (not minified)
// code, hooks in exec form, and a plugin copy that matches the sources.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
const PLUGIN = join(ROOT, "plugin/meshkore");
const IMAGES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}
const all = files(PLUGIN);

test("plugin directory: at most 512 files, each non-image file under 256 KiB, text only", () => {
  assert.ok(all.length <= 512, `${all.length} files`);
  for (const f of all) {
    const ext = extname(f).toLowerCase();
    if (IMAGES.has(ext)) continue;
    const size = statSync(f).size;
    assert.ok(size < 256 * 1024, `${relative(PLUGIN, f)} is ${size} bytes (limit 256 KiB)`);
    assert.ok(!readFileSync(f).includes(0), `${relative(PLUGIN, f)} is binary`);
  }
  for (const f of all) assert.ok(!/(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(f), f);
});

test("plugin code is readable, not minified: short lines on average, none huge, comments kept", () => {
  // Long tool descriptions are single string literals, as in the source; minified code is long everywhere.
  for (const f of all.filter((x) => /\.(m?js)$/.test(x))) {
    const lines = readFileSync(f, "utf8").split("\n");
    const mean = lines.reduce((n, l) => n + l.length, 0) / lines.length;
    assert.ok(mean < 100, `${relative(PLUGIN, f)}: mean line length ${mean.toFixed(0)}`);
    const huge = lines.findIndex((l) => l.length > 1000);
    assert.equal(huge, -1, `${relative(PLUGIN, f)}:${huge + 1} looks minified`);
  }
  assert.match(readFileSync(join(PLUGIN, "server/lib/local/runtime/runtime.js"), "utf8"), /\/\*\*|\/\//);
});

test("hooks use exec form; manifest declares hosts and attribution, and no options to configure", () => {
  const hooks = JSON.parse(readFileSync(join(PLUGIN, "hooks/hooks.json"), "utf8")) as { hooks: Record<string, { hooks: { command: string; args?: string[] }[] }[]> };
  for (const groups of Object.values(hooks.hooks))
    for (const g of groups) for (const h of g.hooks) assert.deepEqual([h.command, h.args?.[0]], ["node", "${CLAUDE_PLUGIN_ROOT}/server/meshkore-mcp.mjs"]);
  const m = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin/plugin.json"), "utf8"));
  for (const k of ["author", "homepage", "repository", "license", "icon"]) assert.ok(m[k], k);
  // Installing asks nothing: the public relay is the default; a person who wants another uses `meshkore config set relay`.
  assert.equal(m.userConfig, undefined);
  assert.ok(m.network.hosts.includes("api.meshkore.com") && m.network.hosts.includes("mcp.meshkore.com"));
  const mcp = JSON.parse(readFileSync(join(PLUGIN, ".mcp.json"), "utf8"));
  assert.deepEqual(mcp.mcpServers.meshkore.env, { MESHKORE_KIND: "claude-code" });
});

test("the plugin's compiled modules match the sources (run npm run build:local)", () => {
  const out = mkdtempSync(join(tmpdir(), "mk-plugin-"));
  execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", join(ROOT, "tsconfig.plugin.json"), "--outDir", out], { cwd: ROOT });
  const fresh = files(out).map((f) => relative(out, f)).sort();
  const lib = join(PLUGIN, "server/lib");
  const shipped = files(lib).map((f) => relative(lib, f)).filter((f) => f !== "package.json").sort();
  assert.deepEqual(shipped, fresh);
  for (const f of fresh) assert.equal(readFileSync(join(lib, f), "utf8"), readFileSync(join(out, f), "utf8"), `${f} is stale`);
});

test("the plugin entry runs under plain node (no tsx)", () => {
  const r = spawnSync(process.execPath, [join(PLUGIN, "server/meshkore-mcp.mjs"), "--help"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /meshkore .* MeshKore collaboration/);
});

test("the plugin's options reach the code: relay and home from CLAUDE_PLUGIN_OPTION_*, empty means default", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mk-opt-")));
  const run = (env: Record<string, string>) => {
    const e: Record<string, string | undefined> = { ...process.env, ...env };
    delete e.MESHKORE_RELAY;
    delete e.MESHKORE_HOME;
    return JSON.parse(spawnSync(process.execPath, [join(PLUGIN, "server/meshkore-mcp.mjs"), "config", "get"], { encoding: "utf8", env: e }).stdout);
  };
  const set = run({ CLAUDE_PLUGIN_OPTION_RELAY: "http://127.0.0.1:18787", CLAUDE_PLUGIN_OPTION_HOME: home });
  assert.equal(set.effective_relay, "http://127.0.0.1:18787");
  assert.equal(set.file, join(home, "config.json"));
  const empty = run({ CLAUDE_PLUGIN_OPTION_RELAY: "", CLAUDE_PLUGIN_OPTION_HOME: home });
  assert.equal(empty.effective_relay, "https://api.meshkore.com");
});

test("the marketplace lists the plugin with a description (claude plugin validate warns otherwise)", () => {
  const mk = JSON.parse(readFileSync(join(ROOT, ".claude-plugin/marketplace.json"), "utf8"));
  assert.ok(typeof mk.description === "string" && mk.description.length > 20);
  assert.equal(mk.plugins[0].source, "./plugin/meshkore");
});

test("the plugin options ignore a placeholder a client left unexpanded (Codex does not expand ${user_config.*})", () => {
  const e: Record<string, string | undefined> = { ...process.env, CLAUDE_PLUGIN_OPTION_RELAY: "${user_config.relay}", CLAUDE_PLUGIN_OPTION_HOME: "${user_config.home}" };
  delete e.MESHKORE_RELAY;
  delete e.MESHKORE_HOME;
  const r = JSON.parse(spawnSync(process.execPath, [join(PLUGIN, "server/meshkore-mcp.mjs"), "config", "get"], { encoding: "utf8", env: e }).stdout);
  assert.equal(r.effective_relay, "https://api.meshkore.com");
  assert.ok(!r.file.includes("${"), r.file);
});

test("one version everywhere: package, server, both plugin manifests, and the npm package Codex runs", async () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const { SERVER_VERSION } = await import("../../src/config.js");
  const claude = JSON.parse(readFileSync(join(PLUGIN, ".claude-plugin/plugin.json"), "utf8"));
  const codex = JSON.parse(readFileSync(join(PLUGIN, ".codex-plugin/plugin.json"), "utf8"));
  assert.equal(SERVER_VERSION, pkg.version);
  assert.equal(claude.version, pkg.version);
  assert.equal(codex.version, pkg.version);
  // One bin, the plugin's committed entry: `npx github:asimovia/mcp` runs it with no build step
  // (no prepare/prepack script, so npm installs no devDependencies for a git spec).
  assert.deepEqual(pkg.bin, { meshkore: "plugin/meshkore/server/meshkore-mcp.mjs" });
  for (const s of ["prepare", "prepack", "postinstall", "install", "preinstall"]) assert.equal(pkg.scripts[s], undefined, s);
  assert.ok(pkg.files.includes("plugin/meshkore/server/"));
  const srv = JSON.parse(readFileSync(join(PLUGIN, codex.mcpServers), "utf8")).mcpServers.meshkore;
  assert.equal(srv.command, "npx");
  assert.deepEqual(srv.args, ["-y", "--package=github:asimovia/mcp", "meshkore"]);
});

test("the Codex plugin uses no ${...} placeholders and no Claude hooks (Codex expands neither; measured on codex-cli 0.154)", () => {
  const codex = JSON.parse(readFileSync(join(PLUGIN, ".codex-plugin/plugin.json"), "utf8"));
  for (const f of [codex.mcpServers, codex.hooks]) assert.ok(!readFileSync(join(PLUGIN, f), "utf8").includes("${"), f);
  assert.deepEqual(JSON.parse(readFileSync(join(PLUGIN, codex.hooks), "utf8")).hooks, {});
  // No cwd: Codex then starts the server in the session's folder, which is the project.
  assert.equal(JSON.parse(readFileSync(join(PLUGIN, codex.mcpServers), "utf8")).mcpServers.meshkore.cwd, undefined);
});
