import { fetchSkillsCatalog } from "../mesh/skills.js";
import { defineTool } from "../protocol/tool.js";
export const listSkills = defineTool({
    definition: {
        name: "list_skills",
        description: "List the well-known MeshKore skill vocabulary. Each entry is an { id, title, description, input_modes, output_modes } record that agents advertise in their A2A card. Use the returned ids as the `skill` argument to call_agent.",
        inputSchema: {
            type: "object",
            properties: {
                query: {
                    type: "string",
                    description: "Optional substring filter matched against skill id, title, and description.",
                },
            },
            additionalProperties: false,
        },
    },
    async run(args, ctx) {
        const q = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
        const catalog = await fetchSkillsCatalog({ env: ctx.env });
        const skills = q
            ? catalog.skills.filter((s) => [s.id, s.title ?? "", s.description ?? ""]
                .join(" ")
                .toLowerCase()
                .includes(q))
            : catalog.skills;
        return {
            version: catalog.version,
            // "remote" = the published catalog · "fallback" = the cold-start list.
            source: catalog.source,
            count: skills.length,
            skills,
        };
    },
});
