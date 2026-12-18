// Takes this user's grants lock and keeps it until killed (a change that takes long, or a process
// that was suspended). Writes the file named in argv[2] once the lock is held.
import { writeFileSync } from "node:fs";
const { lockedLinks } = await import("../../../src/local/runtime/links.ts");
lockedLinks(() => {
  writeFileSync(process.argv[2], "held");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
});
