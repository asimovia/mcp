/**
 * Writes tests/local/collab-vectors.json: fixed keys, secret and nonces with
 * the expected meta MAC, derived keys, sealed frames and opened envelopes
 * (collaboration.md §10). Run: npx tsx scripts/collab-vectors.ts
 * The test `tests/local/vectors.test.ts` recomputes every value from the inputs.
 */

import { writeFileSync } from "node:fs";
import { buildVectors } from "../tests/local/vectors-lib.js";

const out = new URL("../tests/local/collab-vectors.json", import.meta.url);
writeFileSync(out, JSON.stringify(buildVectors(), null, 2) + "\n");
console.log("wrote", out.pathname);
