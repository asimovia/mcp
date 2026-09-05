/**
 * What a tool IS.
 *
 * One object carries the MCP-facing definition and the implementation, so a
 * tool is defined once, in one file, and the registry is the only list. The
 * previous shape spread each tool across an import, a `TOOLS` array and a
 * separate `RUNNERS` map — four edits to add one tool, and forgetting the
 * third failed silently: the tool listed but would not dispatch.
 */

import type { Env } from "../env.js";

/** Per-request context the transport resolves and hands to every tool. */
export interface ToolContext {
  /**
   * Stable pseudonymous id for the calling MCP client, forwarded to agents as
   * `X-Caller-Id` so their per-caller free tiers apply per client rather than
   * collapsing onto this Worker's egress IP. See caller.ts.
   */
  callerId?: string;
  env?: Env;
}

/** The MCP tool definition, exactly as `tools/list` publishes it. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface Tool<TResult = unknown> {
  readonly definition: ToolDefinition;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<TResult>;
}

/** Narrow a tool's declaration site without widening its return type. */
export function defineTool<TResult>(tool: Tool<TResult>): Tool<TResult> {
  return tool;
}
