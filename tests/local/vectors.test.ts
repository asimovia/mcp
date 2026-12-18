import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildVectors, INPUTS } from "./vectors-lib.js";
import { dmKey, grpKey, open, verifyEnvelopeSig, verifyMeta, type Sealed } from "../../src/local/crypto/seal.js";
import { identityFromSecret } from "../../src/local/crypto/keys.js";
import { canonical } from "../../src/local/util/enc.js";
import { parseInvite } from "../../src/local/protocol/invite.js";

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
  assert.deepEqual(parseInvite(file.invite), { cluster: INPUTS.cluster_id, token: INPUTS.join_token, secret: INPUTS.cluster_secret });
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
