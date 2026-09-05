/**
 * The tool registry — the ONE list.
 *
 * Adding a tool is: write the file, add it here. Nothing else. The previous
 * shape spread each tool across an import, a `TOOLS` array and a separate
 * `RUNNERS` map in a different file; forgetting the map failed silently — the
 * tool appeared in `tools/list` and then refused to dispatch.
 */

import type { Tool } from "../protocol/tool.js";
import { callAgent } from "./call_agent.js";
import { listSkills } from "./list_skills.js";
import { searchAgents } from "./search_agents.js";

/** Order is the order clients see in `tools/list`. Discovery, then execution. */
export const TOOLS: readonly Tool<unknown>[] = [
  searchAgents,
  callAgent,
  listSkills,
];

const BY_NAME = new Map(TOOLS.map((t) => [t.definition.name, t]));

export function getTool(name: string): Tool<unknown> | undefined {
  return BY_NAME.get(name);
}

export function listToolDefinitions() {
  return TOOLS.map((t) => ({
    name: t.definition.name,
    description: t.definition.description,
    inputSchema: t.definition.inputSchema,
  }));
}
