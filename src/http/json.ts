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

import { MCPError, type MCPErrorCode } from "../errors.js";

export interface JsonResponse<T = unknown> {
  status: number;
  ok: boolean;
  body: T;
  /** Raw text, kept for non-JSON bodies and for error detail. */
  text: string;
  headers: Record<string, string>;
  contentType: string;
  /** Echoed back so a caller can report exactly what was attempted. */
  url: string;
}

export interface RequestOptions {
  method?: "GET" | "POST";
  /** Milliseconds. Required — a request without a deadline is a bug. */
  timeoutMs: number;
  headers?: Record<string, string>;
  /** Serialized as JSON when present. */
  body?: unknown;
  /** Caller-supplied cancellation, composed with the deadline. */
  signal?: AbortSignal;
  /**
   * Error code used when the transport fails (DNS, TLS, refused, timeout).
   * Lets a caller say AGENT_UNREACHABLE vs UPSTREAM_ERROR without re-wrapping.
   */
  transportErrorCode?: MCPErrorCode;
  /** Prefix for the transport-failure message, e.g. "oracle". */
  label?: string;
}

/**
 * Perform a request with a hard deadline. Resolves for ANY HTTP status —
 * a 402 or a 404 is information, not an exception. Only transport failure
 * and timeout throw.
 */
export async function fetchJson<T = unknown>(
  url: string,
  opts: RequestOptions,
): Promise<JsonResponse<T>> {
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
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = null; // non-JSON is legal; `text` still carries it
      }
    }

    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    return {
      status: res.status,
      ok: res.ok,
      body: body as T,
      text,
      headers,
      contentType,
      url,
    };
  } catch (err) {
    const aborted =
      (err as Error)?.name === "AbortError" || controller.signal.aborted;
    const what = opts.label ? `${opts.label}: ` : "";
    throw new MCPError(
      opts.transportErrorCode ?? "UPSTREAM_ERROR",
      aborted
        ? `${what}no response from ${url} within ${opts.timeoutMs}ms`
        : `${what}request to ${url} failed: ${(err as Error).message}`,
      { details: { url, timeout_ms: opts.timeoutMs, timed_out: aborted } },
    );
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}
