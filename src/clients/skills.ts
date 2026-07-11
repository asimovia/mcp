import { MCPError } from "../errors.js";

const SKILLS_URL = "https://meshkore.com/reference/skills.json";

export interface SkillDef {
  id: string;
  title?: string;
  description?: string;
  input_modes?: string[];
  output_modes?: string[];
  [k: string]: unknown;
}

export interface SkillsCatalog {
  version: string;
  updated?: string;
  skills: SkillDef[];
  source: "remote" | "fallback";
}

/**
 * Curated fallback. Mirrors the JSON committed at
 * `webapp/public/reference/skills.json` — served in the same commit as
 * mcp-2 so this fallback becomes a hot-cache, not the primary source, once
 * the webapp deploy propagates. Keep the two in sync until the fetch is
 * proven reliable.
 */
const FALLBACK_SKILLS: SkillDef[] = [
  { id: "image-gen", title: "Image generation", description: "Generate images from a text prompt." },
  { id: "chat", title: "Conversational chat", description: "General-purpose conversational assistant." },
  { id: "code", title: "Code generation & edits", description: "Write, edit, or explain source code." },
  { id: "translate", title: "Translation", description: "Translate text between natural languages." },
  { id: "summarize", title: "Summarization", description: "Condense a longer document into a shorter summary." },
  { id: "transcribe", title: "Audio transcription", description: "Convert speech audio into text." },
  { id: "tts", title: "Text-to-speech", description: "Synthesize speech audio from text." },
  { id: "embed", title: "Text embeddings", description: "Return a dense vector embedding for a text input." },
  { id: "search", title: "Web search", description: "Search the public web and return ranked results." },
  { id: "vision", title: "Image understanding", description: "Answer questions about an image." },
];

export async function fetchSkillsCatalog(
  opts: { signal?: AbortSignal } = {},
): Promise<SkillsCatalog> {
  try {
    const res = await fetch(SKILLS_URL, { signal: opts.signal });
    if (res.ok) {
      const raw = (await res.json()) as Record<string, unknown>;
      const skills = Array.isArray(raw.skills)
        ? (raw.skills as SkillDef[])
        : null;
      if (skills && skills.length > 0) {
        return {
          version: String(raw.version ?? "1"),
          updated: raw.updated as string | undefined,
          skills,
          source: "remote",
        };
      }
    }
  } catch {
    // fall through to fallback
  }
  return {
    version: "1",
    updated: undefined,
    skills: FALLBACK_SKILLS,
    source: "fallback",
  };
}

export function findSkill(catalog: SkillsCatalog, id: string): SkillDef {
  const hit = catalog.skills.find((s) => s.id === id);
  if (!hit) {
    throw new MCPError("NOT_FOUND", `unknown skill id '${id}'`);
  }
  return hit;
}
