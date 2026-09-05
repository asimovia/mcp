/**
 * Every endpoint this server talks to, and every tunable, in one place.
 *
 * Two reasons this is a module and not six `const`s scattered across five
 * files. A reader should be able to answer "what does this thing reach out
 * to?" by opening one file. And anyone self-hosting — or pointing the server
 * at a staging mesh — should not need a fork to do it.
 *
 * Every value can be overridden by a Worker environment variable of the same
 * name (`wrangler.toml` `[vars]`, or `--var` in dev). Defaults are production.
 */

import type { Env } from "./env.js";

export interface Config {
  /** Hub registry — resolves an agent id to its endpoint + card url. */
  hubBase: string;
  /** Canonical agent URL space. `<base>/<id>/.well-known/agent.json`. */
  agentPageBase: string;
  /** Oracle: natural-language search + the `operational` probe verdict. */
  oracleBase: string;
  /** The published skill vocabulary. */
  skillsUrl: string;

  /** Deadlines, milliseconds. See http/json.ts for why these differ. */
  timeouts: {
    /** Our own infrastructure. Fast, and a failure is ours to fix. */
    platform: number;
    /** A third-party agent's card. Cheap GET, still someone else's server. */
    card: number;
    /** A third-party agent doing real work. The only call that earns patience. */
    invoke: number;
  };

  /** A probe verdict older than this is treated as unknown, not as a verdict. */
  operationalMaxAgeSecs: number;
}

const DEFAULTS: Config = {
  hubBase: "https://hub.meshkore.com",
  agentPageBase: "https://meshkore.com/agent",
  oracleBase: "https://oracle.meshkore.com",
  skillsUrl: "https://meshkore.com/reference/skills.json",
  timeouts: {
    platform: 8_000,
    card: 6_000,
    invoke: 25_000,
  },
  operationalMaxAgeSecs: 6 * 60 * 60,
};

function str(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : fallback;
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Resolve config for a request. `env` is optional so every module stays
 * callable from a test (and from a plain Node script) with no Worker context.
 */
export function config(env?: Env): Config {
  if (!env) return DEFAULTS;
  return {
    hubBase: str(env.HUB_BASE, DEFAULTS.hubBase),
    agentPageBase: str(env.AGENT_PAGE_BASE, DEFAULTS.agentPageBase),
    oracleBase: str(env.ORACLE_BASE, DEFAULTS.oracleBase),
    skillsUrl: str(env.SKILLS_URL, DEFAULTS.skillsUrl),
    timeouts: {
      platform: num(env.TIMEOUT_PLATFORM_MS, DEFAULTS.timeouts.platform),
      card: num(env.TIMEOUT_CARD_MS, DEFAULTS.timeouts.card),
      invoke: num(env.TIMEOUT_INVOKE_MS, DEFAULTS.timeouts.invoke),
    },
    operationalMaxAgeSecs: num(
      env.OPERATIONAL_MAX_AGE_SECS,
      DEFAULTS.operationalMaxAgeSecs,
    ),
  };
}

/** The server's own identity. ONE declaration — see package.json note. */
export const SERVER_NAME = "meshkore-mcp";
export const SERVER_VERSION = "0.2.0";
export const MCP_PROTOCOL_VERSION = "2024-11-05";
