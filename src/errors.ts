/**
 * Tool-facing error class. The MCP handler converts this into a structured
 * `isError: true` CallToolResult so LLM clients see a stable, machine-readable
 * shape instead of an opaque JSON-RPC exception.
 *
 * `PAYMENT_REQUIRED` (HTTP 402) is emitted by `call_agent` when the target
 * agent demands payment. Wallet/x402 handling arrives in mcp-3.
 */
export type MCPErrorCode =
  | "BAD_INPUT"
  | "NOT_FOUND"
  | "UPSTREAM_ERROR"
  | "AGENT_UNREACHABLE"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_INVALID"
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
