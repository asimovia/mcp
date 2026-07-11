import { fetchSkillsCatalog } from "../clients/skills.js";

export const listSkillsTool = {
  name: "list_skills",
  description:
    "List the well-known MeshKore skill vocabulary. Each entry is an { id, title, description, input_modes, output_modes } record that agents advertise in their A2A card. Use the returned ids as the skill argument to call_agent.",
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        description:
          "Optional substring filter matched against skill id, title, and description.",
      },
    },
    additionalProperties: false,
  },
} as const;

export async function runListSkills(
  args: Record<string, unknown>,
): Promise<{
  version: string;
  source: string;
  count: number;
  skills: unknown[];
}> {
  const q =
    typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
  const catalog = await fetchSkillsCatalog();
  const filtered = q
    ? catalog.skills.filter((s) =>
        [s.id, s.title ?? "", s.description ?? ""]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
    : catalog.skills;
  return {
    version: catalog.version,
    source: catalog.source,
    count: filtered.length,
    skills: filtered,
  };
}
