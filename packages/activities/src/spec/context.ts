import type { AgentSpec } from "@megabrain/contracts";
import { BlobNotFoundError, type BlobStore } from "../blob/store.js";

/** Failed to load instructions from the reference: the run does not start, and the error names the reference. */
export class InstructionsUnavailableError extends Error {
  constructor(readonly ref: string) {
    super(`agent instructions are unavailable: ${ref}`);
    this.name = "InstructionsUnavailableError";
  }
}

export interface SkillIndexEntry {
  readonly name: string;
  readonly description: string;
}

export interface AgentContext {
  /** System prompt: agent instructions and skill index (without skill bodies). */
  readonly system: string;
  readonly skills: readonly SkillIndexEntry[];
}

/** Name of the system tool for loading a skill. */
export const LOAD_SKILL_TOOL = "skill.load";

/**
 * Builds the agent context (spec `agent-spec`, "Instructions and skills outside the spec"): instructions are loaded
 * in full by reference, while skills enter the context only as an index — name and description.
 */
export async function buildAgentContext(spec: AgentSpec, blobs: BlobStore): Promise<AgentContext> {
  let instructions: string;
  try {
    instructions = await blobs.getText(spec.instructions);
  } catch (e) {
    if (e instanceof BlobNotFoundError) throw new InstructionsUnavailableError(spec.instructions);
    throw new InstructionsUnavailableError(spec.instructions);
  }
  const skills = spec.skills.map((s) => ({ name: s.name, description: s.description }));
  const index = skills.length
    ? `\n\n## Скиллы\nПолный текст скилла загружается инструментом \`${LOAD_SKILL_TOOL}\` по имени.\n` +
      skills.map((s) => `- ${s.name}: ${s.description}`).join("\n")
    : "";
  return { system: instructions + index, skills };
}

/** Skill body on model request; `undefined` if no such skill exists in the spec. */
export async function loadSkill(spec: AgentSpec, name: string, blobs: BlobStore): Promise<string | undefined> {
  const skill = spec.skills.find((s) => s.name === name);
  if (!skill) return undefined;
  return blobs.getText(skill.ref);
}
