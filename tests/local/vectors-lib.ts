/** Builds the collab.v1 test vectors from fixed inputs. Shared by the generator and the test. */

import { identityFromSecret, sharedSecret } from "../../src/local/crypto/keys.js";
import { dmKey, encodeMeta, grpKey, metaMac, seal, signEnvelope } from "../../src/local/crypto/seal.js";
import { formatInvite } from "../../src/local/protocol/invite.js";
import { b64u, canonical } from "../../src/local/util/enc.js";

const bytes = (start: number): Buffer => Buffer.from(Array.from({ length: 32 }, (_, i) => (start + i) & 0xff));
const nonce = (start: number): Buffer => Buffer.from(Array.from({ length: 12 }, (_, i) => (start + i) & 0xff));

export const INPUTS = {
  cluster_id: "c_0123456789abcdef0123",
  join_token: "ck_" + "ab".repeat(32),
  cluster_secret: b64u(bytes(0x00)),
  a: { agent: "claude-backend", kind: "claude-code", ed_seed: b64u(bytes(0x20)), x_private: b64u(bytes(0x40)) },
  b: { agent: "codex-frontend", kind: "codex", ed_seed: b64u(bytes(0x60)), x_private: b64u(bytes(0x80)) },
  dm_nonce: b64u(nonce(0xa0)),
  grp_nonce: b64u(nonce(0xb0)),
};

export function buildVectors(): Record<string, unknown> {
  const I = INPUTS;
  const secret = Buffer.from(I.cluster_secret, "base64url");
  const A = identityFromSecret({ ed: I.a.ed_seed, x: I.a.x_private });
  const B = identityFromSecret({ ed: I.b.ed_seed, x: I.b.x_private });
  const metaA = encodeMeta(secret, I.cluster_id, I.a.agent, A.did, A.pk, I.a.kind, I.a.ed_seed);
  const kAB = dmKey(I.a.x_private, B.pk, secret, I.cluster_id);
  const kG = grpKey(secret, I.cluster_id);

  const dmEnvelope = {
    id: "0195f3c2-7a00-7000-8000-000000000001",
    thread: "0195f3c2-7a00-7000-8000-000000000001",
    reply_to: null,
    type: "request",
    priority: "normal",
    from: I.a.agent,
    ts: 1797500000,
    project: "shop",
    text: "The API contract changed. Please update the client.",
    requires_response: true,
    expires_at: 1797503600,
    references: [{ kind: "file", path: "api/openapi.yaml" }],
    hop: 1,
  };
  const dmPlain = JSON.stringify(dmEnvelope);
  const dmPayload = seal(kAB, "dm", A.did, I.b.agent, dmPlain, Buffer.from(I.dm_nonce, "base64url"));

  const grpBase: Record<string, unknown> = {
    id: "0195f3c2-7a00-7000-8000-000000000002",
    thread: "0195f3c2-7a00-7000-8000-000000000002",
    reply_to: null,
    type: "notification",
    priority: "normal",
    from: I.a.agent,
    ts: 1797500010,
    text: "Breaking change merged on main.",
    expires_at: 1797586410,
    hop: 1,
  };
  const grpEnvelope = { ...grpBase, sig: signEnvelope(I.a.ed_seed, grpBase) };
  const grpPlain = JSON.stringify(grpEnvelope);
  const grpPayload = seal(kG, "grp", A.did, "*", grpPlain, Buffer.from(I.grp_nonce, "base64url"));

  return {
    description:
      "collab.v1 test vectors (collaboration.md §10). All binary values are base64url without padding. " +
      "Keys: ed_seed is the 32-byte Ed25519 private seed, x_private the 32-byte X25519 private key. " +
      "did is did:key with multicodec 0xed01 and base58btc. canonical_envelope for a group signature is " +
      "JSON with keys sorted and no whitespace, over every field except sig.",
    inputs: I,
    invite: formatInvite({ cluster: I.cluster_id, token: I.join_token, secret: I.cluster_secret }),
    identities: {
      a: { did: A.did, pk: A.pk },
      b: { did: B.did, pk: B.pk },
    },
    meta: {
      a: {
        mac_input: JSON.stringify(["collab.v1", I.cluster_id, I.a.agent, A.did, A.pk, I.a.kind]),
        mac: metaMac(secret, I.cluster_id, I.a.agent, A.did, A.pk, I.a.kind),
        json: Buffer.from(metaA, "base64url").toString("utf8"),
        param: metaA,
      },
    },
    keys: {
      x25519_shared_ab: b64u(sharedSecret(I.a.x_private, B.pk)),
      dm_key_ab: b64u(kAB),
      dm_key_ba: b64u(dmKey(I.b.x_private, A.pk, secret, I.cluster_id)),
      grp_key: b64u(kG),
    },
    dm: {
      aad: `collab.v1|dm|${A.did}|${I.b.agent}`,
      plaintext: dmPlain,
      frame: { to: I.b.agent, payload: dmPayload },
    },
    grp: {
      aad: `collab.v1|grp|${A.did}|*`,
      canonical_envelope: canonical(grpBase),
      signature: grpEnvelope.sig,
      plaintext: grpPlain,
      frame: { payload: grpPayload },
    },
    must_fail: [
      { case: "dm opened with the wrong recipient in the additional data", to: "someone-else" },
      { case: "dm with one ciphertext byte flipped", flip_byte: 0 },
      { case: "meta MAC computed with another cluster secret", secret: b64u(bytes(0x01)) },
    ],
  };
}
