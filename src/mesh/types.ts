/**
 * The MeshKore wire types, as agents actually publish them.
 *
 * Deliberately permissive: every interface carries an index signature because
 * these come off a THIRD PARTY's A2A card. An agent is free to publish fields
 * we have never seen, and dropping them on the floor — or worse, rejecting the
 * card — would make us the reason a valid agent is uncallable. We read what we
 * understand and pass the rest through.
 */

/** One skill as advertised in a card's `skills[]`. */
export interface AgentSkill {
  /** The id. This is what `POST <card.url>/v1/<skill-id>` is built from. */
  id: string;
  name?: string;
  description?: string;
  examples?: unknown[];
  input_modes?: string[];
  output_modes?: string[];
  [k: string]: unknown;
}

/** An A2A Public Card, served at `<agent>/.well-known/agent.json`. */
export interface AgentCard {
  name?: string;
  description?: string;
  /**
   * The agent's LIVE endpoint. Authoritative: MeshKore routes, it never
   * proxies, so this is the host the caller actually talks to. It must resolve
   * in DNS — standard §26.
   */
  url?: string;
  skills?: AgentSkill[];
  default_input_modes?: string[];
  default_output_modes?: string[];
  /** Object or array of tiers. Parsed — fail-closed — in pricing/parse.ts. */
  pricing?: unknown;
  /** Payment metadata a caller needs to settle DIRECTLY with the agent. */
  payment?: unknown;
  payment_address?: unknown;
  [k: string]: unknown;
}

/** What the hub registry knows about an agent, independent of its card. */
export interface HubAgentInfo {
  agent_id: string;
  online?: boolean;
  endpoint?: string;
  card_url?: string;
  [k: string]: unknown;
}

/** The outcome of invoking a skill. Any HTTP status is a result, not a throw. */
export interface InvokeResult {
  /** The exact URL posted to, so a caller can reproduce the call verbatim. */
  url: string;
  status: number;
  content_type: string;
  body: unknown;
  headers: Record<string, string>;
}
