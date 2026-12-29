/** A session opened before an update: the server hands over to the newest version installed beside it. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const { isNewer, newerInstalled } = await import("../../src/local/cli/newest.js");

/** A plugin manager's cache: plugins/cache/<marketplace>/<plugin>/<version>, each version with its manifest. */
function cache(...versions: string[]): string {
  // Linux /tmp is world-writable. The real handover checks every ancestor.
  const fixture = realpathSync(mkdtempSync(join(homedir(), "mk-newest-")));
  after(() => rmSync(fixture, { recursive: true, force: true }));
  const root = join(fixture, "plugins", "cache", "meshkore", "meshkore");
  mkdirSync(root, { recursive: true });
  for (const v of versions) {
    mkdirSync(join(root, v, "server", "lib"), { recursive: true });
    mkdirSync(join(root, v, ".claude-plugin"));
    writeFileSync(join(root, v, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "meshkore", version: v }));
    writeFileSync(join(root, v, "server", "lib", "x.js"), "");
    writeFileSync(join(root, v, "server", "meshkore-mcp.mjs"), `process.stdout.write("ran ${v} " + process.argv.slice(2).join(","));\n`);
  }
  return root;
}
const entry = (root: string, v: string): string => join(root, v, "server", "meshkore-mcp.mjs");

test("versions compare by number, and anything that is not a version is not newer", () => {
  assert.equal(isNewer("0.5.10", "0.5.9"), true);
  assert.equal(isNewer("0.6.0", "0.5.99"), true);
  assert.equal(isNewer("0.5.1", "0.5.1"), false);
  assert.equal(isNewer("0.5.0", "0.5.1"), false);
  for (const odd of ["latest", "0.5", "0.5.1-beta", "../0.9.9", ""]) assert.equal(isNewer(odd, "0.1.0"), false, odd);
});

test("the newest version installed beside the running one is found; none when it is the newest or not in a version folder", () => {
  const root = cache("0.5.0", "0.5.1", "0.5.10", "notes");
  assert.deepEqual(newerInstalled(entry(root, "0.5.0"), "0.5.0"), { version: "0.5.10", entry: entry(root, "0.5.10") });
  assert.equal(newerInstalled(entry(root, "0.5.10"), "0.5.10"), null);
  // A checkout or a package manager's folder has no versions beside it.
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "mk-plain-")));
  mkdirSync(join(plain, "server"));
  writeFileSync(join(plain, "server", "meshkore-mcp.mjs"), "");
  assert.equal(newerInstalled(join(plain, "server", "meshkore-mcp.mjs"), "0.5.0"), null);
  assert.equal(newerInstalled(join(root, "missing", "server", "meshkore-mcp.mjs"), "0.5.0"), null);
  assert.equal(newerInstalled(undefined, "0.5.0"), null);
});

test("only what the plugin manager installed for this user is run", { skip: process.platform === "win32" ? "no owners and modes: no hand-over there" : false }, () => {
  const from = (root: string): string | undefined => newerInstalled(entry(root, "0.5.0"), "0.5.0")?.version;
  // Writable by others: the entry, a file it loads, its folder, or the versions folder itself.
  let root = cache("0.5.0", "0.5.1", "0.5.2");
  chmodSync(entry(root, "0.5.2"), 0o666);
  assert.equal(from(root), "0.5.1");
  chmodSync(join(root, "0.5.1", "server", "lib", "x.js"), 0o666);
  assert.equal(from(root), undefined);
  root = cache("0.5.0", "0.5.1");
  chmodSync(root, 0o777);
  assert.equal(from(root), undefined);
  // A folder above the cache that others can write: the whole tree could be swapped.
  root = cache("0.5.0", "0.5.1");
  chmodSync(join(root, "..", "..", ".."), 0o777);
  assert.equal(from(root), undefined);
  // A link in place of a version, of its server folder or of its entry.
  root = cache("0.5.0", "0.5.1");
  symlinkSync(join(root, "0.5.1"), join(root, "0.5.2"));
  assert.equal(from(root), "0.5.1");
  mkdirSync(join(root, "0.5.3", ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, "0.5.3", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "meshkore", version: "0.5.3" }));
  symlinkSync(join(root, "0.5.1", "server"), join(root, "0.5.3", "server"));
  assert.equal(from(root), "0.5.1");
  // A folder with a version for a name but no manifest of this plugin and that version.
  root = cache("0.5.0", "0.5.4", "0.5.5", "0.5.6");
  writeFileSync(join(root, "0.5.6", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "meshkore", version: "0.5.5" }));
  writeFileSync(join(root, "0.5.5", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "other", version: "0.5.5" }));
  assert.equal(from(root), "0.5.4");
  // Version folders that are not in a plugin manager's cache.
  const loose = realpathSync(mkdtempSync(join(tmpdir(), "mk-loose-")));
  for (const v of ["0.5.0", "0.5.1"]) {
    mkdirSync(join(loose, v, "server"), { recursive: true });
    writeFileSync(join(loose, v, "server", "meshkore-mcp.mjs"), "");
  }
  assert.equal(newerInstalled(join(loose, "0.5.0", "server", "meshkore-mcp.mjs"), "0.5.0"), null);
});

test("on start the server hands over, once, with the same arguments", () => {
  const root = cache("0.0.1", "99.0.0");
  // The real entry, placed as the old version: it must run the newest one instead of serving.
  const shim = `import { handOver } from ${JSON.stringify(new URL("../../src/local/cli/newest.ts", import.meta.url).href)};\nconst h = handOver(process.argv.slice(2));\nif (h) process.exit(await h); else process.stdout.write("served old");\n`;
  writeFileSync(entry(root, "0.0.1"), shim);
  const run = (env: Record<string, string>) => spawnSync(process.execPath, ["--import", "tsx", entry(root, "0.0.1"), "serve", "--channel"], { encoding: "utf8", env: { ...process.env, ...env }, cwd: process.cwd() });
  const r = run({ MESHKORE_HANDED_OVER: "" });
  assert.equal(r.stdout, "ran 99.0.0 serve,--channel", r.stderr);
  // The one handed over to does not look again.
  assert.equal(run({ MESHKORE_HANDED_OVER: "1" }).stdout, "served old");
});

test("the same installed update is announced only once", async () => {
  const root = cache("0.0.1", "99.0.0");
  const path = entry(root, "0.0.1");
  const mod = new URL("../../src/local/cli/newest.ts", import.meta.url).href;
  writeFileSync(path, `import { staleNotice } from ${JSON.stringify(mod)};
    const now = Date.now();
    const first = staleNotice(), second = staleNotice();
    Date.now = () => now + 65000;
    console.log(JSON.stringify([first, second, staleNotice()]));`);
  const result = spawnSync(process.execPath, ["--import", "tsx", path], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const [first, second, later] = JSON.parse(result.stdout);
  assert.match(first, /99\.0\.0/);
  assert.equal(second, "");
  assert.equal(later, "");
});
