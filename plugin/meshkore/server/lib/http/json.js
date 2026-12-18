/**
 * The one place this server performs an outbound request.
 *
 * Why it exists: before this module, five of the six outbound `fetch()` calls
 * passed no abort signal at all — including `invokeAgentSkill`, the call that
 * reaches a THIRD-PARTY agent. An agent that accepted the connection and never
 * answered would stall the Worker until Cloudflare's own wall-clock limit, and
 * the caller saw a hang rather than an error. We probe agents from the Oracle
 * with an 8 s deadline precisely because we do not trust them to respond; there
 * is no defensible reason to call them from here without one.
 *
 * Every request through here has a deadline, maps transport failure onto the
 * MCPError vocabulary, and never leaks an `AbortError` to the caller.
 */
import { MCPError } from "../errors.js";
/**
 * Perform a request with a hard deadline. Resolves for ANY HTTP status —
 * a 402 or a 404 is information, not an exception. Only transport failure
 * and timeout throw.
 */
export async function fetchJson(url, opts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
    // Compose the caller's signal with our deadline: whichever fires first wins.
    const onAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
        const res = await fetch(url, {
            method: opts.method ?? "GET",
            headers: {
                accept: "application/json",
                ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
                ...(opts.headers ?? {}),
            },
            ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
            signal: controller.signal,
        });
        const contentType = res.headers.get("content-type") ?? "";
        const text = await res.text();
        let body = null;
        if (text) {
            try {
                body = JSON.parse(text);
            }
            catch {
                body = null; // non-JSON is legal; `text` still carries it
            }
        }
        const headers = {};
        res.headers.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
        });
        return {
            status: res.status,
            ok: res.ok,
            body: body,
            text,
            headers,
            contentType,
            url,
        };
    }
    catch (err) {
        const aborted = err?.name === "AbortError" || controller.signal.aborted;
        const what = opts.label ? `${opts.label}: ` : "";
        throw new MCPError(opts.transportErrorCode ?? "UPSTREAM_ERROR", aborted
            ? `${what}no response from ${url} within ${opts.timeoutMs}ms`
            : `${what}request to ${url} failed: ${err.message}`, { details: { url, timeout_ms: opts.timeoutMs, timed_out: aborted } });
    }
    finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
    }
}
