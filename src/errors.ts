/**
 * Tool-facing error class. The MCP handler converts this into a structured
 * `isError: true` CallToolResult so LLM clients see a stable, machine-readable
 * shape instead of an opaque JSON-RPC exception.
 *
 * `PAYMENT_REQUIRED` (HTTP 402) is emitted by `call_agent` when the target
 * agent demands payment. MeshKore does not settle it — see mcp-8: this server
 * discloses the declared price and refuses unreadable pricing, and pays nothing
 * on the caller's behalf.
 */
export type MCPErrorCode =
  | "BAD_INPUT"
  | "NOT_FOUND"
  | "UPSTREAM_ERROR"
  | "AGENT_UNREACHABLE"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_INVALID"
  /** call_agent refused because the card declares a price this server cannot
   *  parse. Fail CLOSED: an unreadable price is never treated as free. */
  | "PRICING_UNRECOGNISED"
  /** call_agent refused because the Oracle's last skill probe found the target
   *  not serving its advertised skills (mcp-10). Not dispatched. */
  | "NOT_OPERATIONAL"
  /** The agent answered 401/403: it meters access on a proven caller identity
   *  and MeshKore calls anonymously. Its own response carries the remedy. */
  | "AUTH_REQUIRED"
  | "INTERNAL";

export class MCPError extends Error {
  readonly code: MCPErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    code: MCPErrorCode,
    message: string,
    opts: { status?: number; details?: unknown } = {},
  ) {
    super(message);
    this.name = "MCPError";
    this.code = code;
    this.status = opts.status;
    this.details = opts.details;
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        status: this.status,
        details: this.details,
      },
    };
  }
}
