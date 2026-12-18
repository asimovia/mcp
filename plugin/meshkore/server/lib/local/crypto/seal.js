/**
 * `collab.v1` presence metadata and sealing — collaboration.md §3.1 and §4.
 *
 * The meeting point routes these frames and can read none of them: the
 * `meta` MAC and both sealing keys depend on the cluster secret, which is
 * never sent to it.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual, } from "node:crypto";
import { b64u, canonical, unb64u, utf8 } from "../util/enc.js";
import { sharedSecret, signEd25519, verifyEd25519 } from "./keys.js";
export const PROTO = "collab.v1";
export const META_MAX_BYTES = 512;
export function metaMac(secret, cluster, agent, did, pk, kind) {
    const input = JSON.stringify([PROTO, cluster, agent, did, pk, kind]);
    return b64u(createHmac("sha256", secret).update(input).digest());
}
export function encodeMeta(secret, cluster, agent, did, pk, kind, ed) {
    const mac = metaMac(secret, cluster, agent, did, pk, kind);
    const sig = signEd25519(ed, utf8("collab.v1 meta|" + mac));
    const meta = { v: 1, proto: [PROTO], kind, pk, mac, sig };
    const out = b64u(utf8(JSON.stringify(meta)));
    if (unb64u(out).length > META_MAX_BYTES)
        throw new Error("meta exceeds 512 bytes");
    return out;
}
/** A peer's verified capability, or null — in which case it is a plain member. */
export function verifyMeta(secret, cluster, agent, did, metaB64) {
    if (typeof metaB64 !== "string" || !metaB64)
        return null;
    let meta;
    try {
        const raw = unb64u(metaB64);
        if (raw.length > META_MAX_BYTES)
            return null;
        meta = JSON.parse(raw.toString("utf8"));
    }
    catch {
        return null;
    }
    if (!meta || meta.v !== 1 || !Array.isArray(meta.proto) || !meta.proto.includes(PROTO))
        return null;
    if (typeof meta.pk !== "string" || typeof meta.mac !== "string")
        return null;
    if (unb64u(meta.pk).length !== 32)
        return null;
    if (!did || typeof meta.sig !== "string" || typeof meta.kind !== "string" || !/^[a-z0-9_.-]{1,40}$/.test(meta.kind))
        return null;
    const want = unb64u(metaMac(secret, cluster, agent, did, meta.pk, meta.kind));
    const got = unb64u(meta.mac);
    if (got.length !== want.length || !timingSafeEqual(got, want))
        return null;
    if (!verifyEd25519(did, utf8("collab.v1 meta|" + meta.mac), meta.sig))
        return null;
    return { kind: meta.kind, pk: meta.pk };
}
const hkdf = (ikm, salt, info) => Buffer.from(hkdfSync("sha256", ikm, salt, utf8(info), 32));
export function dmKey(myX, peerPk, secret, cluster) {
    return hkdf(sharedSecret(myX, peerPk), secret, "collab.v1 dm|" + cluster);
}
export function grpKey(secret, clusterId) {
    return hkdf(secret, utf8(clusterId), "collab.v1 grp");
}
const aad = (k, s, to) => utf8(`collab.v1|${k}|${s}|${to}`);
/** `to` is the recipient handle for a `dm` and `*` for a `grp`. */
export function seal(key, k, s, to, plaintext, nonce = randomBytes(12)) {
    if (k === "dm" && !to)
        throw new Error("a dm frame needs a recipient");
    const c = createCipheriv("aes-256-gcm", key, nonce);
    c.setAAD(aad(k, s, to));
    const body = Buffer.concat([c.update(utf8(plaintext)), c.final(), c.getAuthTag()]);
    return { mk: PROTO, k, s, n: b64u(nonce), c: b64u(body) };
}
export function isSealed(p) {
    if (!p || typeof p !== "object")
        return false;
    const o = p;
    return (o.mk === PROTO &&
        (o.k === "dm" || o.k === "grp") &&
        typeof o.s === "string" &&
        typeof o.n === "string" &&
        typeof o.c === "string");
}
/** The plaintext, or null when the frame does not open. Never throws. */
export function open(key, p, to) {
    try {
        const nonce = unb64u(p.n);
        const body = unb64u(p.c);
        if (nonce.length !== 12 || body.length < 16)
            return null;
        const d = createDecipheriv("aes-256-gcm", key, nonce);
        d.setAAD(aad(p.k, p.s, to));
        d.setAuthTag(body.subarray(body.length - 16));
        return Buffer.concat([d.update(body.subarray(0, body.length - 16)), d.final()]).toString("utf8");
    }
    catch {
        return null;
    }
}
/** Group frames carry the sender's signature over the canonical envelope. */
export function signEnvelope(edSeed, envelope) {
    const { sig: _drop, ...rest } = envelope;
    return signEd25519(edSeed, utf8(canonical(rest)));
}
export function verifyEnvelopeSig(did, envelope) {
    const { sig, ...rest } = envelope;
    return typeof sig === "string" && verifyEd25519(did, utf8(canonical(rest)), sig);
}
