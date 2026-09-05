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
export { getAgentCard, type ResolvedCard } from "./card.js";
export { invokeAgentSkill, skillUrl, type InvokeOptions } from "./invoke.js";
export { oracleSearch, type OracleAgentHit, type OracleSearchOptions } from "./oracle.js";
export { getOperational, type OperationalVerdict } from "./operational.js";
export { fetchSkillsCatalog, findSkill, type SkillDef, type SkillsCatalog } from "./skills.js";
