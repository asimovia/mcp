// A second process for the mode 3 failover test: creates a direct cluster (so it
// serves the hub), prints the invite as one JSON line, and stays until killed.
import { mkdirSync } from "node:fs";
const { Runtime } = await import("../../../src/local/runtime/runtime.js");
const project = process.argv[2] as string;
mkdirSync(project, { recursive: true });
const rt = new Runtime({ project, kind: "claude-code", transport: "direct" });
rt.start();
const { invite } = await rt.createCluster("failover", "claude-child");
process.stdout.write(JSON.stringify({ invite }) + "\n");
setInterval(() => undefined, 1 << 30);
