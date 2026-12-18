/**
 * Identity keys. One identity = one Ed25519 key (who signs, the `did:key`)
 * and one X25519 key (who can be sealed to). Both are kept as 32-byte seeds
 * so the secret store holds two short strings and the test vectors can pin
 * them.
 */
import { createPrivateKey, createPublicKey, diffieHellman, randomBytes, sign, verify, } from "node:crypto";
import { b64u, base58decode, base58encode, unb64u } from "../util/enc.js";
const PKCS8_ED = Buffer.from("302e020100300506032b657004220420", "hex");
const PKCS8_X = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_ED = Buffer.from("302a300506032b6570032100", "hex");
const SPKI_X = Buffer.from("302a300506032b656e032100", "hex");
function priv(prefix, seed) {
    if (seed.length !== 32)
        throw new Error("key seed must be 32 bytes");
    return createPrivateKey({ key: Buffer.concat([prefix, seed]), format: "der", type: "pkcs8" });
}
function pub(prefix, raw) {
    if (raw.length !== 32)
        throw new Error("public key must be 32 bytes");
    return createPublicKey({ key: Buffer.concat([prefix, raw]), format: "der", type: "spki" });
}
function rawPublic(k) {
    const der = createPublicKey(k).export({ format: "der", type: "spki" });
    return Buffer.from(der.subarray(der.length - 32));
}
export function didFromEd25519(rawPub) {
    return "did:key:z" + base58encode(Buffer.concat([Buffer.from([0xed, 0x01]), rawPub]));
}
/** The Ed25519 public key inside a `did:key`, or null when it is another kind. */
export function ed25519FromDid(did) {
    if (!did.startsWith("did:key:z"))
        return null;
    try {
        const b = base58decode(did.slice(9));
        if (b.length !== 34 || b[0] !== 0xed || b[1] !== 0x01)
            return null;
        return b.subarray(2);
    }
    catch {
        return null;
    }
}
export function identityFromSecret(secret) {
    const ed = priv(PKCS8_ED, unb64u(secret.ed));
    const x = priv(PKCS8_X, unb64u(secret.x));
    return { secret, did: didFromEd25519(rawPublic(ed)), pk: b64u(rawPublic(x)) };
}
export function generateIdentity() {
    return identityFromSecret({ ed: b64u(randomBytes(32)), x: b64u(randomBytes(32)) });
}
/** X25519(my private, peer public) — 32 bytes. */
export function sharedSecret(myX, peerPk) {
    return diffieHellman({ privateKey: priv(PKCS8_X, unb64u(myX)), publicKey: pub(SPKI_X, unb64u(peerPk)) });
}
export function signEd25519(edSeed, data) {
    return b64u(sign(null, data, priv(PKCS8_ED, unb64u(edSeed))));
}
export function verifyEd25519(did, data, sig) {
    const raw = ed25519FromDid(did);
    if (!raw)
        return false;
    try {
        return verify(null, data, pub(SPKI_ED, raw), unb64u(sig));
    }
    catch {
        return false;
    }
}
