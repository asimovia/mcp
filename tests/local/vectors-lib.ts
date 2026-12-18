/** Builds the collab.v1 test vectors from fixed inputs. Shared by the generator and the test. */

import { identityFromSecret, sharedSecret } from "../../src/local/crypto/keys.js";
import { dmKey, encodeMeta, grpKey, metaMac, seal, signEnvelope } from "../../src/local/crypto/seal.js";
import { formatInvite } from "../../src/local/protocol/invite.js";
import { b64u, canonical } from "../../src/local/util/enc.js";
import { proofInput } from "../../src/local/net/link.js";
import { signEd25519 } from "../../src/local/crypto/keys.js";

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

/** Join proof inputs (kept out of `inputs`, as in the companion's file). */
const PROOF = { ts: 1797500000, n: b64u(Buffer.from(Array.from({ length: 16 }, (_, i) => 0xc0 + i))) };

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
    invites: (() => {
      const inv = (transport: "relay" | "daemon" | "direct") => formatInvite({ cluster: I.cluster_id, token: I.join_token, secret: I.cluster_secret, transport });
      const base = inv("relay");
      return {
        description:
          "Invite of each connection mode (collaboration.md §2). The fifth part is the transport marker: absent = cloud relay (mode 1), " +
          "l = the machine's daemon (mode 2), d = local direct (mode 3). cluster_id, join_token and cluster_secret are those of inputs. " +
          "A runtime parses each accept entry to the given transport and refuses every must_fail entry.",
        accept: [
          { invite: base, transport: "relay", mode: 1 },
          { invite: inv("daemon"), transport: "daemon", mode: 2 },
          { invite: inv("direct"), transport: "direct", mode: 3 },
        ],
        must_fail: [
          { case: "unknown transport marker", invite: base + ".x" },
          { case: "empty transport marker", invite: base + "." },
          { case: "marker in upper case", invite: base + ".L" },
          { case: "six parts", invite: base + ".l.d" },
          { case: "wrong version prefix", invite: "mk2" + base.slice(3) + ".l" },
        ],
      };
    })(),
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
    proof: (() => {
      const msg = proofInput(I.cluster_id, I.a.agent, PROOF.ts, PROOF.n);
      const sig = signEd25519(I.a.ed_seed, msg);
      const json = JSON.stringify({ ts: PROOF.ts, n: PROOF.n, sig });
      return {
        description: "Join proof (collaboration.md \u00a73.1.2), identity a. message is signed as UTF-8 with the Ed25519 key of did; json is the exact proof object (keys ts, n, sig); param is base64url(json), the value of ?proof=. A relay accepts it only while its clock is within 120 s of ts.",
        cluster_id: I.cluster_id,
        agent: I.a.agent,
        did: A.did,
        ts: PROOF.ts,
        n: PROOF.n,
        message: Buffer.from(msg).toString("utf8"),
        sig,
        json,
        param: b64u(Buffer.from(json, "utf8")),
        must_fail: [
          { case: "same proof presented for another agent handle", agent: I.b.agent, error: "proof_invalid" },
          { case: "same proof presented in another cluster", cluster_id: "c_ffffffffffffffffffff", error: "proof_invalid" },
          { case: "same proof presented with identity b's did", did: B.did, error: "proof_invalid" },
          { case: "relay clock 121 s after ts", now: PROOF.ts + 121, error: "proof_expired" },
          { case: "presented a second time within 240 s", error: "proof_replayed" },
          { case: "meta without proof", error: "proof_required" },
        ],
      };
    })(),
  };
}
