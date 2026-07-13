import type {
  AnalyticsEngineDataset,
  KVNamespace,
} from "@cloudflare/workers-types";

export interface Env {
  X402_NONCES?: KVNamespace;
  X402_SIGNER_KEY?: string;
  // Install/usage telemetry (mcp-5). Optional: unset → console.log stub +
  // in-memory Map counter (see src/telemetry.ts).
  MCP_TELEMETRY?: AnalyticsEngineDataset;
}
