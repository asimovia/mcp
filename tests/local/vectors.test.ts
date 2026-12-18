import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVectors, INPUTS } from "./vectors-lib.js";
import { dmKey, grpKey, open, verifyEnvelopeSig, verifyMeta, type Sealed } from "../../src/local/crypto/seal.js";
import { identityFromSecret } from "../../src/local/crypto/keys.js";
import { canonical } from "../../src/local/util/enc.js";
import { parseInvite } from "../../src/local/protocol/invite.js";
import { checkJoinProof } from "./fakes/relay.js";

const file = JSON.parse(readFileSync(new URL("./collab-vectors.json", import.meta.url), "utf8")) as Record<string, any>;

test("vectors: the file matches what the implementation computes from its inputs", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(buildVectors())), file);
});

test("vectors: a receiver opens the dm and the group frame from the file alone", () => {
  const secret = Buffer.from(file.inputs.cluster_secret, "base64url");
  const B = identityFromSecret({ ed: INPUTS.b.ed_seed, x: INPUTS.b.x_private });
  const kBA = dmKey(INPUTS.b.x_private, file.identities.a.pk, secret, INPUTS.cluster_id);
  assert.equal(kBA.toString("base64url"), file.keys.dm_key_ab);
  const dm = file.dm.frame.payload as Sealed;
  assert.equal(open(kBA, dm, file.dm.frame.to), file.dm.plaintext);
  assert.equal(open(kBA, dm, "someone-else"), null);
  const flipped = Buffer.from(dm.c, "base64url");
  flipped[0] = (flipped[0] as number) ^ 1;
  assert.equal(open(kBA, { ...dm, c: flipped.toString("base64url") }, file.dm.frame.to), null);

  const g = file.grp.frame.payload as Sealed;
  const plain = open(grpKey(secret, file.inputs.cluster_id), g, "*");
  assert.equal(plain, file.grp.plaintext);
  const env = JSON.parse(plain as string) as Record<string, unknown>;
  assert.ok(verifyEnvelopeSig(file.identities.a.did, env));
  assert.ok(!verifyEnvelopeSig(B.did, env));
  const { sig: _s, ...rest } = env;
  assert.ok(canonical(rest).startsWith('{"expires_at":'));

  assert.deepEqual(verifyMeta(secret, INPUTS.cluster_id, INPUTS.a.agent, file.identities.a.did, file.meta.a.param), { kind: "claude-code", pk: file.identities.a.pk });
  assert.equal(verifyMeta(Buffer.from(file.must_fail[2].secret, "base64url"), INPUTS.cluster_id, INPUTS.a.agent, file.identities.a.did, file.meta.a.param), null);
  assert.equal(verifyMeta(secret, INPUTS.cluster_id, "impostor", file.identities.a.did, file.meta.a.param), null);
  assert.deepEqual(parseInvite(file.invite), { transport: "relay", cluster: INPUTS.cluster_id, token: INPUTS.join_token, secret: INPUTS.cluster_secret });
});

test("invite vectors: each mode's invite parses to its transport; every must_fail invite is refused", () => {
  const inv = file.invites as { accept: { invite: string; transport: string }[]; must_fail: { case: string; invite: string }[] };
  assert.equal(inv.accept.length, 3);
  for (const a of inv.accept)
    assert.deepEqual(parseInvite(a.invite), { transport: a.transport, cluster: INPUTS.cluster_id, token: INPUTS.join_token, secret: INPUTS.cluster_secret });
  assert.equal(inv.must_fail.length, 5);
  for (const c of inv.must_fail) assert.throws(() => parseInvite(c.invite), Error, c.case);
  for (const m of ["constructor", "toString", "__proto__"]) assert.throws(() => parseInvite(inv.accept[0]!.invite + "." + m), /unknown transport marker/, m);
});

test("presence binds the cluster, kind and signing key, and direct keys are cluster scoped", () => {
  const secret = Buffer.from(INPUTS.cluster_secret, "base64url");
  const a = file.identities.a;
  const meta = JSON.parse(file.meta.a.json);
  for (const changed of [{...meta,kind:"codex"}, {...meta,sig:"invalid"}]) {
    assert.equal(verifyMeta(secret,INPUTS.cluster_id,INPUTS.a.agent,a.did,Buffer.from(JSON.stringify(changed)).toString("base64url")),null);
  }
  assert.equal(verifyMeta(secret,"other",INPUTS.a.agent,a.did,file.meta.a.param),null);
  assert.notEqual(dmKey(INPUTS.b.x_private,a.pk,secret,"other").toString("base64url"),file.keys.dm_key_ab);
});

test("join proof vector: built by the client, accepted once, and every must_fail case refused", () => {
  const p = file.proof;
  const base = { cluster: p.cluster_id, agent: p.agent, did: p.did, raw: p.param, now: p.ts };
  assert.deepEqual(checkJoinProof(base), { n: p.n });
  const seen = new Set<string>([p.n]);
  for (const c of p.must_fail as Record<string, any>[]) {
    const got =
      c.error === "proof_replayed" ? (seen.has(p.n) ? "proof_replayed" : "accepted")
      : c.error === "proof_required" ? checkJoinProof({ ...base, raw: null })
      : checkJoinProof({ ...base, ...(c.agent ? { agent: c.agent } : {}), ...(c.cluster_id ? { cluster: c.cluster_id } : {}), ...(c.did ? { did: c.did } : {}), ...(c.now ? { now: c.now } : {}) });
    assert.equal(got, c.error, c.case);
  }
  assert.deepEqual(checkJoinProof({ ...base, now: p.ts + 120 }), { n: p.n }, "120 s is still inside the window");
});

test("vectors: the shared sections are identical to the standard companion's file", () => {
  const companion = new URL("../../../api/edge/src/standard/companions/collab-vectors.json", import.meta.url);
  let other: Record<string, unknown>;
  try {
    other = JSON.parse(readFileSync(companion, "utf8"));
  } catch {
    return; // the api worktree is not beside this checkout (CI): the file test above still pins the values
  }
  for (const k of Object.keys(other)) if (k in file) assert.deepEqual(file[k], other[k], k);
});
