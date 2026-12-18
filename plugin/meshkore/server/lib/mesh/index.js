/**
 * The MeshKore network layer.
 *
 * Everything here is about the MESH, not about MCP: resolving an agent,
 * reading its card, calling a skill, asking the Oracle who can do X, and
 * checking whether an agent actually answers. Nothing in this folder imports
 * from `protocol/` or `tools/`, which is what makes it reusable — this is the
 * half of the repo another MeshKore client would lift wholesale.
 */
export * from "./types.js";
export { getHubAgent } from "./registry.js";
export { getAgentCard } from "./card.js";
export { invokeAgentSkill, skillUrl } from "./invoke.js";
export { oracleSearch } from "./oracle.js";
export { getOperational } from "./operational.js";
export { fetchSkillsCatalog, findSkill } from "./skills.js";
