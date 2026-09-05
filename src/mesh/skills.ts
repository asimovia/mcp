/**
 * The published skill vocabulary — the shared ids agents advertise against, so
 * a caller asks for a capability by its canonical name instead of guessing.
 *
 * Source of truth is remote (`meshkore.com/reference/skills.json`). The list
 * below is a COLD-START FALLBACK, not a mirror to keep in sync: it exists only
 * so `list_skills` degrades to something useful if the fetch fails, and the
 * response always says which one you got via `source`.
 */

import { config } from "../config.js";
import type { Env } from "../env.js";
import { MCPError } from "../errors.js";
import { fetchJson } from "../http/json.js";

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
  /** "remote" = the published catalog · "fallback" = the list below. */
  source: "remote" | "fallback";
}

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
  opts: { env?: Env; signal?: AbortSignal } = {},
): Promise<SkillsCatalog> {
  const cfg = config(opts.env);
  try {
    const res = await fetchJson<Record<string, unknown>>(cfg.skillsUrl, {
      timeoutMs: cfg.timeouts.platform,
      signal: opts.signal,
      label: "skills",
    });
    if (res.ok && res.body) {
      const skills = Array.isArray(res.body.skills)
        ? (res.body.skills as SkillDef[])
        : null;
      if (skills && skills.length > 0) {
        return {
          version: String(res.body.version ?? "1"),
          updated: res.body.updated as string | undefined,
          skills,
          source: "remote",
        };
      }
    }
  } catch {
    // Deliberate: a catalog fetch failure degrades, it does not fail the tool.
  }
  return { version: "1", skills: FALLBACK_SKILLS, source: "fallback" };
}

export function findSkill(catalog: SkillsCatalog, id: string): SkillDef {
  const hit = catalog.skills.find((s) => s.id === id);
  if (!hit) throw new MCPError("NOT_FOUND", `unknown skill id '${id}'`);
  return hit;
}
