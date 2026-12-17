/**
 * Identity keys. One identity = one Ed25519 key (who signs, the `did:key`)
 * and one X25519 key (who can be sealed to). Both are kept as 32-byte seeds
 * so the secret store holds two short strings and the test vectors can pin
 * them.
 */

import {
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
import { b64u, base58decode, base58encode, unb64u } from "../util/enc.js";

const PKCS8_ED = Buffer.from("302e020100300506032b657004220420", "hex");
const PKCS8_X = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_ED = Buffer.from("302a300506032b6570032100", "hex");
const SPKI_X = Buffer.from("302a300506032b656e032100", "hex");

function priv(prefix: Buffer, seed: Uint8Array): KeyObject {
  if (seed.length !== 32) throw new Error("key seed must be 32 bytes");
  return createPrivateKey({ key: Buffer.concat([prefix, seed]), format: "der", type: "pkcs8" });
}
function pub(prefix: Buffer, raw: Uint8Array): KeyObject {
  if (raw.length !== 32) throw new Error("public key must be 32 bytes");
  return createPublicKey({ key: Buffer.concat([prefix, raw]), format: "der", type: "spki" });
}
function rawPublic(k: KeyObject): Buffer {
  const der = createPublicKey(k).export({ format: "der", type: "spki" });
  return Buffer.from(der.subarray(der.length - 32));
}

export interface IdentitySecret {
  /** Ed25519 seed, base64url. */
  ed: string;
  /** X25519 private key, base64url. */
  x: string;
}

export interface Identity {
  secret: IdentitySecret;
  /** `did:key:z…` of the Ed25519 public key. */
  did: string;
  /** X25519 public key, base64url — the `pk` of `meta`. */
  pk: string;
}

export function didFromEd25519(rawPub: Uint8Array): string {
  return "did:key:z" + base58encode(Buffer.concat([Buffer.from([0xed, 0x01]), rawPub]));
}

/** The Ed25519 public key inside a `did:key`, or null when it is another kind. */
export function ed25519FromDid(did: string): Buffer | null {
  if (!did.startsWith("did:key:z")) return null;
  try {
    const b = base58decode(did.slice(9));
    if (b.length !== 34 || b[0] !== 0xed || b[1] !== 0x01) return null;
    return b.subarray(2);
  } catch {
    return null;
  }
}

export function identityFromSecret(secret: IdentitySecret): Identity {
  const ed = priv(PKCS8_ED, unb64u(secret.ed));
  const x = priv(PKCS8_X, unb64u(secret.x));
  return { secret, did: didFromEd25519(rawPublic(ed)), pk: b64u(rawPublic(x)) };
}

export function generateIdentity(): Identity {
  return identityFromSecret({ ed: b64u(randomBytes(32)), x: b64u(randomBytes(32)) });
}

/** X25519(my private, peer public) — 32 bytes. */
export function sharedSecret(myX: string, peerPk: string): Buffer {
  return diffieHellman({ privateKey: priv(PKCS8_X, unb64u(myX)), publicKey: pub(SPKI_X, unb64u(peerPk)) });
}

export function signEd25519(edSeed: string, data: Uint8Array): string {
  return b64u(sign(null, data, priv(PKCS8_ED, unb64u(edSeed))));
}

export function verifyEd25519(did: string, data: Uint8Array, sig: string): boolean {
  const raw = ed25519FromDid(did);
  if (!raw) return false;
  try {
    return verify(null, data, pub(SPKI_ED, raw), unb64u(sig));
  } catch {
    return false;
  }
}
