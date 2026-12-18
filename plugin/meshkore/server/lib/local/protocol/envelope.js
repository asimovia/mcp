/** The `collab.v1` envelope — collaboration.md §5 and §6.2. */
import { nowSecs, uuidv7 } from "../util/enc.js";
export const CONVERSATION_TYPES = ["message", "question", "request", "response", "notification"];
export const WORK_TYPES = ["task", "review_request", "review_result", "progress", "completed", "blocked", "error"];
export const COORDINATION_TYPES = ["reservation", "state"];
export const ALL_TYPES = [...CONVERSATION_TYPES, ...WORK_TYPES, ...COORDINATION_TYPES, "receipt"];
export const TEXT_MAX = 32_000;
export const HOUR = 3600;
export const DAY = 86_400;
export const STATUSES = ["ready", "busy", "waiting", "blocked", "degraded", "authentication_required"];
export function defaultExpiry(type, ts) {
    return ts + (type === "request" || type === "question" ? HOUR : DAY);
}
export function newEnvelope(m, ts = nowSecs()) {
    const type = m.type ?? "message";
    if (m.thread && !UUID.test(m.thread))
        throw new Error("invalid thread id");
    if (!ALL_TYPES.includes(type))
        throw new Error(`unknown message type '${type}'`);
    if (m.text !== undefined && m.text.length > TEXT_MAX)
        throw new Error(`text exceeds ${TEXT_MAX} characters; send larger material by reference`);
    const id = uuidv7();
    const e = {
        id,
        thread: m.thread || id,
        reply_to: m.reply_to ?? null,
        type,
        priority: m.priority ?? "normal",
        from: m.from,
        ts,
        expires_at: m.expires_in ? ts + m.expires_in : defaultExpiry(type, ts),
        hop: m.hop ?? 1,
    };
    if (m.project)
        e.project = m.project;
    if (m.text !== undefined)
        e.text = m.text;
    if (m.requires_response !== undefined)
        e.requires_response = m.requires_response;
    if (m.references?.length)
        e.references = m.references;
    if (m.task_id)
        e.task_id = m.task_id;
    if (m.decision)
        e.decision = m.decision;
    return e;
}
export function receiptEnvelope(from, replyTo, thread, stage, reason, ts = nowSecs()) {
    const e = newEnvelope({ from, type: "receipt", reply_to: replyTo, thread }, ts);
    e.stage = stage;
    if (reason)
        e.reason = reason;
    return e;
}
export function stateEnvelope(from, state, ts = nowSecs()) {
    const e = newEnvelope({ from, type: "state", priority: "low" }, ts);
    e.state = state;
    return e;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** Structural validation of a decrypted envelope. Returns null when it is not one. */
export function parseEnvelope(json) {
    let o;
    try {
        o = JSON.parse(json);
    }
    catch {
        return null;
    }
    if (!o || typeof o !== "object")
        return null;
    if (typeof o.id !== "string" || !UUID.test(o.id))
        return null;
    if (typeof o.thread !== "string" || !UUID.test(o.thread))
        return null;
    if (typeof o.type !== "string" || !ALL_TYPES.includes(o.type))
        return null;
    if (typeof o.from !== "string" || !o.from)
        return null;
    if (typeof o.ts !== "number" || !Number.isFinite(o.ts))
        return null;
    if (o.reply_to != null && (typeof o.reply_to !== "string" || !UUID.test(o.reply_to)))
        return null;
    if (!Number.isSafeInteger(o.ts) || !Number.isSafeInteger(o.hop) || Number(o.hop) < 1)
        return null;
    if (o.expires_at != null && !Number.isSafeInteger(o.expires_at))
        return null;
    if (!["low", "normal", "high"].includes(String(o.priority)))
        return null;
    if (o.text != null && (typeof o.text !== "string" || o.text.length > TEXT_MAX))
        return null;
    const ts = o.ts;
    const e = o;
    e.reply_to = o.reply_to ?? null;
    e.priority = o.priority === "low" || o.priority === "high" ? o.priority : "normal";
    e.hop = typeof o.hop === "number" && o.hop >= 1 ? Math.floor(o.hop) : 1;
    e.expires_at = typeof o.expires_at === "number" && Number.isFinite(o.expires_at) ? o.expires_at : defaultExpiry(e.type, ts);
    if (!Array.isArray(o.references))
        delete e.references;
    return e;
}
