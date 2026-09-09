import type {
  AnalyticsEngineDataset,
  KVNamespace,
} from "@cloudflare/workers-types";

/**
 * Cloudflare bindings and vars. Everything here is OPTIONAL on purpose: the
 * Worker must boot and serve with nothing bound, so a fork or a local `wrangler
 * dev` works out of the box. Each consumer degrades explicitly rather than
 * assuming a binding exists.
 */
export interface Env {
  // ── Endpoint overrides (see config.ts). Unset ⇒ production defaults.
  HUB_BASE?: string;
  AGENT_PAGE_BASE?: string;
  ORACLE_BASE?: string;
  SKILLS_URL?: string;

  // ── Tunables, milliseconds / seconds.
  TIMEOUT_PLATFORM_MS?: string;
  TIMEOUT_CARD_MS?: string;
  TIMEOUT_INVOKE_MS?: string;
  OPERATIONAL_MAX_AGE_SECS?: string;

  /**
   * Install/usage telemetry. Optional: unset → console.log stub + in-memory
   * counter (see telemetry.ts), so the codepath always ships.
   */
  MCP_TELEMETRY?: AnalyticsEngineDataset;

  /**
   * Ownership proof for the Glama connector listing. When set, `/.well-known/
   * glama.json` serves it; when unset that route 404s, which is the correct
   * answer for a fork — a claim token belongs to whoever operates the origin.
   */
  GLAMA_CLAIM?: string;

  /**
   * Replay-nonce ledger for the DORMANT settlement scaffolding
   * (pricing/settlement/). Nothing in the live path reads it.
   */
  X402_NONCES?: KVNamespace;
  X402_SIGNER_KEY?: string;
}
