export {};
// One process of the store contention test: waits for a common start instant, then opens
// the store and writes one row (what every MCP server, hook and launcher does at start).
const { Store } = await import("../../../src/local/store/db.js");
const go = Number(process.argv[2]);
while (Date.now() < go) {
  /* spin to the shared instant */
}
try {
  const s = new Store();
  s.run("INSERT OR REPLACE INTO trust VALUES(?,?,?)", "c", String(process.pid), "communicate");
  s.close();
  process.stdout.write("ok\n");
} catch (e) {
  process.stdout.write("ERR " + (e as Error).message + "\n");
}
